import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import Log from "../Log";
import { buildChildEnv } from "../ai/providers/claudeCli/env";
import { isLocalMcpUrl, type McpServerConfig } from "../config/schema";
import toolRegistry from "../tools/registry";
import type { ToolParamJsonSchema, ToolResult, ToolSpec } from "../tools/types";
import { setDynamicTaintSources } from "../utils/provenance";

const CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const OWNER = "mcp";
const MAX_TOOL_NAME = 64;

export interface McpServerStatus {
    id: string;
    transport: "stdio" | "http";
    state: "connected" | "failed" | "disabled" | "connecting";
    tools: string[];
    error?: string;
}

interface RemoteTool {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
}

interface Live {
    config: McpServerConfig;
    client?: Client;
    state: McpServerStatus["state"];
    tools: RemoteTool[];
    error?: string;
    connecting?: Promise<void>;
}

export function safeToolName(serverId: string, tool: string): string {
    const base = `${serverId}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_");
    return base.slice(0, MAX_TOOL_NAME);
}

function normaliseSchema(schema: Record<string, unknown> | undefined): ToolParamJsonSchema {
    const props = schema && typeof schema.properties === "object" && schema.properties ? schema.properties as ToolParamJsonSchema["properties"] : {};
    const required = schema && Array.isArray(schema.required) ? (schema.required as unknown[]).filter((r): r is string => typeof r === "string") : undefined;
    return { type: "object", properties: props, ...(required?.length ? { required } : {}) };
}

function flatten(result: { content?: unknown; structuredContent?: unknown; isError?: unknown }): { text: string; isError: boolean } {
    const parts: string[] = [];
    const content = Array.isArray(result.content) ? result.content as Array<Record<string, unknown>> : [];
    for (const c of content) {
        if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
        else if (c.type === "image" || c.type === "audio") parts.push(`[${String(c.type)} content: ${String(c.mimeType ?? "unknown type")}, not shown]`);
        else if (c.type === "resource" && c.resource && typeof c.resource === "object") {
            const r = c.resource as Record<string, unknown>;
            parts.push(typeof r.text === "string" ? r.text : `[resource ${String(r.uri ?? "")}]`);
        } else if (c.type === "resource_link") parts.push(`[resource ${String(c.uri ?? "")}]`);
    }
    if (!parts.length && result.structuredContent !== undefined) parts.push(JSON.stringify(result.structuredContent));
    return { text: parts.join("\n"), isError: result.isError === true };
}

export class LocalMcpManager {
    private servers = new Map<string, Live>();
    private names = new Map<string, { serverId: string; tool: string }>();

    configure(configs: McpServerConfig[]): void {
        for (const live of this.servers.values()) void live.client?.close().catch(() => undefined);
        this.servers.clear();
        for (const config of configs) {
            this.servers.set(config.id, { config, state: config.enabled ? "connecting" : "disabled", tools: [] });
        }
        this.publish();
    }

    async start(): Promise<void> {
        await Promise.all([...this.servers.values()].filter(s => s.config.enabled).map(s => this.connect(s)));
    }

    status(): McpServerStatus[] {
        return [...this.servers.values()].map(s => ({
            id: s.config.id,
            transport: s.config.url ? "http" : "stdio",
            state: s.state,
            tools: s.tools.map(t => safeToolName(s.config.id, t.name)),
            ...(s.error ? { error: s.error } : {}),
        }));
    }

    async close(): Promise<void> {
        const all = [...this.servers.values()];
        this.servers.clear();
        this.publish();
        await Promise.all(all.map(s => s.client?.close().catch(() => undefined)));
    }

    private connect(live: Live): Promise<void> {
        if (live.connecting) return live.connecting;
        live.state = "connecting";
        const attempt = this.open(live).then(
            () => { live.state = "connected"; live.error = undefined; },
            err => {
                live.state = "failed";
                live.error = String(err?.message ?? err);
                live.tools = [];
                Log.warn("Local MCP server could not be started", { server: live.config.id, error: live.error });
            },
        ).finally(() => {
            live.connecting = undefined;
            this.publish();
        });
        live.connecting = attempt;
        return attempt;
    }

    private async open(live: Live): Promise<void> {
        const { config } = live;
        const client = new Client({ name: "jarvis", version: "1.0.0" }, { capabilities: {} });
        const transport = config.url
            ? new StreamableHTTPClientTransport(new URL(config.url), {
                fetch: (input, init) => {
                    const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
                    if (!isLocalMcpUrl(target)) throw new Error("Refusing to contact a non-local MCP address");
                    return fetch(input, { ...init, redirect: "error" });
                },
            })
            : new StdioClientTransport({
                command: config.command!,
                args: config.args ?? [],
                cwd: config.cwd,
                env: buildChildEnv(process.env, config.passEnv ?? [], config.env ?? {}) as Record<string, string>,
                stderr: "ignore",
            });
        client.onclose = () => {
            if (live.client === client) {
                live.client = undefined;
                if (live.state === "connected") { live.state = "failed"; live.error = "connection closed"; this.publish(); }
            }
        };
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
            try { live.tools = await this.fetchTools(client); this.publish(); } catch { return; }
        });
        const timeout = new Promise<never>((_, reject) => { setTimeout(() => reject(new Error(`timed out after ${CONNECT_TIMEOUT_MS / 1000}s`)), CONNECT_TIMEOUT_MS).unref(); });
        try {
            await Promise.race([client.connect(transport), timeout]);
            live.tools = await Promise.race([this.fetchTools(client), timeout]);
        } catch (err) {
            await client.close().catch(() => undefined);
            throw err;
        }
        live.client = client;
    }

    private async fetchTools(client: Client): Promise<RemoteTool[]> {
        const out: RemoteTool[] = [];
        let cursor: string | undefined;
        do {
            const page = await client.listTools(cursor ? { cursor } : undefined);
            for (const t of page.tools) out.push({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> });
            cursor = page.nextCursor;
        } while (cursor && out.length < 1000);
        return out;
    }

    async test(id: string): Promise<McpServerStatus> {
        const live = this.servers.get(id);
        if (!live) throw new Error(`Unknown MCP server "${id}"`);
        if (live.client) { await live.client.close().catch(() => undefined); live.client = undefined; }
        live.connecting = undefined;
        await this.connect(live);
        return this.status().find(s => s.id === id)!;
    }

    private async call(serverId: string, tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
        const live = this.servers.get(serverId);
        if (!live) throw new Error(`MCP server "${serverId}" is not configured`);
        if (!live.client) await this.connect(live);
        if (!live.client) throw new Error(`MCP server "${serverId}" is not running${live.error ? `: ${live.error}` : ""}`);
        const result = await live.client.callTool({ name: tool, arguments: args }, undefined, { timeout: live.config.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS });
        return flatten(result as Record<string, unknown>);
    }

    private publish(): void {
        const specs: ToolSpec[] = [];
        this.names.clear();
        for (const live of this.servers.values()) {
            if (live.state !== "connected") continue;
            for (const tool of live.tools) {
                let name = safeToolName(live.config.id, tool.name);
                for (let n = 2; this.names.has(name); n++) name = `${safeToolName(live.config.id, tool.name).slice(0, MAX_TOOL_NAME - 3)}_${n}`;
                this.names.set(name, { serverId: live.config.id, tool: tool.name });
                const serverId = live.config.id;
                const remote = tool.name;
                specs.push({
                    name,
                    description: `[MCP server ${serverId}] ${tool.description ?? remote}`.slice(0, 1000),
                    category: "mcp",
                    requiresApproval: !live.config.autoApprove,
                    timeoutMs: (live.config.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS) + 5000,
                    parameters: normaliseSchema(tool.inputSchema),
                    runtime: "server",
                    execute: async (params): Promise<ToolResult> => {
                        try {
                            const out = await this.call(serverId, remote, params);
                            return { success: !out.isError, data: out.text, ...(out.isError ? { error: out.text || "The MCP tool reported an error." } : {}) };
                        } catch (err: any) {
                            return { success: false, data: null, error: String(err?.message ?? err) };
                        }
                    },
                });
            }
        }
        toolRegistry.replaceDynamic(OWNER, specs);
        setDynamicTaintSources(OWNER, specs.map(s => s.name));
    }
}

const localMcp = new LocalMcpManager();
export default localMcp;
