import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { HarnessOptions, OllamaTool } from "../../../types/ai";

export const BRIDGE_SERVER_NAME = "jarvis";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const PROTOCOL_VERSION = "2025-06-18";

interface ActiveRun {
    tools: OllamaTool[];
    runTool: HarnessOptions["runTool"];
    signal?: AbortSignal;
    names: Map<string, string>;
    chain: Promise<unknown>;
    onCall?: () => void;
}

export interface BridgeRegistration {
    config: string;
    dispose(): void;
}

export function mcpToolName(name: string): string {
    return name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

function rpcResult(id: unknown, result: unknown) {
    return { jsonrpc: "2.0", id, result };
}

function rpcError(id: unknown, code: number, message: string) {
    return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

export class McpBridge {
    private server?: Server;
    private starting?: Promise<number>;
    private runs = new Map<string, ActiveRun>();

    private ensure(): Promise<number> {
        if (this.starting) return this.starting;
        const starting = new Promise<number>((resolve, reject) => {
            const server = createServer((req, res) => { void this.handle(req, res); });
            server.on("error", reject);
            server.listen(0, "127.0.0.1", () => {
                this.server = server;
                server.unref();
                resolve((server.address() as AddressInfo).port);
            });
        });
        starting.catch(() => { this.starting = undefined; });
        this.starting = starting;
        return starting;
    }

    async register(run: { tools: OllamaTool[]; runTool: HarnessOptions["runTool"]; signal?: AbortSignal; onCall?: () => void }): Promise<BridgeRegistration> {
        const port = await this.ensure();
        const token = randomBytes(32).toString("hex");
        const names = new Map<string, string>();
        for (const tool of run.tools) names.set(mcpToolName(tool.function.name), tool.function.name);
        this.runs.set(token, { ...run, names, chain: Promise.resolve() });
        const config = JSON.stringify({
            mcpServers: {
                [BRIDGE_SERVER_NAME]: {
                    type: "http",
                    url: `http://127.0.0.1:${port}/mcp`,
                    headers: { Authorization: `Bearer ${token}` },
                },
            },
        });
        return { config, dispose: () => { this.runs.delete(token); } };
    }

    activeRuns(): number {
        return this.runs.size;
    }

    async close(): Promise<void> {
        this.runs.clear();
        const server = this.server;
        this.server = undefined;
        this.starting = undefined;
        if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    }

    private reply(res: ServerResponse, status: number, body?: unknown): void {
        if (body === undefined) {
            res.writeHead(status).end();
            return;
        }
        const payload = JSON.stringify(body);
        res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }).end(payload);
    }

    private authorize(req: IncomingMessage): ActiveRun | undefined {
        const addr = req.socket.remoteAddress ?? "";
        if (addr !== "127.0.0.1" && addr !== "::ffff:127.0.0.1" && addr !== "::1") return undefined;
        const m = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? "");
        return m ? this.runs.get(m[1]) : undefined;
    }

    private readBody(req: IncomingMessage): Promise<string | undefined> {
        return new Promise(resolve => {
            const chunks: Buffer[] = [];
            let size = 0;
            req.on("data", (c: Buffer) => {
                size += c.length;
                if (size > MAX_BODY_BYTES) { resolve(undefined); req.destroy(); return; }
                chunks.push(c);
            });
            req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
            req.on("error", () => resolve(undefined));
        });
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const run = this.authorize(req);
        if (!run) return this.reply(res, 401, rpcError(null, -32001, "unauthorized"));
        if (req.url?.split("?")[0] !== "/mcp") return this.reply(res, 404);
        if (req.method === "DELETE") return this.reply(res, 200);
        if (req.method !== "POST") return this.reply(res, 405);
        const raw = await this.readBody(req);
        if (raw === undefined) return this.reply(res, 413, rpcError(null, -32600, "request too large"));
        let msg: any;
        try { msg = JSON.parse(raw); } catch { return this.reply(res, 400, rpcError(null, -32700, "parse error")); }
        if (Array.isArray(msg)) {
            const out = (await Promise.all(msg.map(m => this.dispatch(run, m)))).filter(x => x !== undefined);
            return out.length ? this.reply(res, 200, out) : this.reply(res, 202);
        }
        const out = await this.dispatch(run, msg);
        return out === undefined ? this.reply(res, 202) : this.reply(res, 200, out);
    }

    private async dispatch(run: ActiveRun, msg: any): Promise<unknown> {
        if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return rpcError(msg?.id, -32600, "invalid request");
        const isNotification = msg.id === undefined || msg.id === null;
        switch (msg.method) {
            case "initialize":
                return rpcResult(msg.id, {
                    protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : PROTOCOL_VERSION,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: BRIDGE_SERVER_NAME, version: "1.0.0" },
                });
            case "ping":
                return rpcResult(msg.id, {});
            case "tools/list":
                return rpcResult(msg.id, {
                    tools: run.tools.map(t => ({
                        name: mcpToolName(t.function.name),
                        description: t.function.description,
                        inputSchema: t.function.parameters && Object.keys(t.function.parameters).length ? t.function.parameters : { type: "object", properties: {} },
                    })),
                });
            case "tools/call":
                return this.callTool(run, msg);
            default:
                return isNotification ? undefined : rpcError(msg.id, -32601, `method not found: ${msg.method}`);
        }
    }

    private callTool(run: ActiveRun, msg: any): Promise<unknown> {
        const exposed = String(msg.params?.name ?? "");
        const name = run.names.get(exposed);
        const args = msg.params?.arguments && typeof msg.params.arguments === "object" ? msg.params.arguments as Record<string, unknown> : {};
        const fail = (text: string) => rpcResult(msg.id, { content: [{ type: "text", text }], isError: true });
        const execute = async () => {
            if (!name) return fail(`Unknown tool "${exposed}".`);
            if (run.signal?.aborted) return fail("cancelled");
            run.onCall?.();
            try {
                const out = await run.runTool({ id: `call_${randomBytes(8).toString("hex")}`, name, arguments: args });
                const content: unknown[] = [{ type: "text", text: out.text }];
                for (const image of out.images ?? []) content.push({ type: "image", data: image.data, mimeType: image.mime });
                return rpcResult(msg.id, { content, isError: out.isError });
            } catch (err: any) {
                return fail(String(err?.message ?? err));
            }
        };
        const next = run.chain.then(execute, execute);
        run.chain = next.catch(() => undefined);
        return next;
    }
}
