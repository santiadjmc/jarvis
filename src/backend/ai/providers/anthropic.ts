import type { ImagePart, OllamaChatOptions, OllamaMessage, OllamaTool, ThinkingBlock } from "../../types/ai";
import { providerSupportsEmbeddings, type ProviderConfig } from "../../config/schema";
import { createDispatcher, defaultFetch, finalizeToolCalls, jsonRequest, readSse, trimTrailingSlash, type PendingToolCall } from "./http";
import {
    UnsupportedOperationError,
    type ChatStreamChunk, ConnectionTestResult, DiscoveredModel, FetchLike, ProviderAdapter,
} from "./types";
import type { AdapterDeps } from "./openaiCompatible";

export const ANTHROPIC_BASE_URL = "https://api.anthropic.com";
export const ANTHROPIC_VERSION = "2023-06-01";
export const JARVIS_USER_AGENT = "Jarvis";

/** Strip anything that looks like an Anthropic credential (and the configured secret) from text. */
export function redactSecrets(text: string, secret?: string): string {
    let out = text.replace(/sk-ant-[A-Za-z0-9_-]+/g, "sk-ant-***");
    if (secret && secret.length >= 8) out = out.split(secret).join("***");
    return out;
}
const DEFAULT_MAX_TOKENS = 8192;
const MIN_THINKING_BUDGET = 1024;
const EPHEMERAL = { type: "ephemeral" } as const;
const THINKING_MODEL = /^claude-(3-7|(opus|sonnet|haiku)-[4-9]|[4-9])/;

type CacheControl = typeof EPHEMERAL;
type Block =
    | { type: "text"; text: string; cache_control?: CacheControl }
    | { type: "image"; source: { type: "base64"; media_type: string; data: string }; cache_control?: CacheControl }
    | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; cache_control?: CacheControl }
    | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean; cache_control?: CacheControl }
    | ThinkingBlock;
export interface AnthropicMessage { role: "user" | "assistant"; content: Block[] }

export function supportsExtendedThinking(model: string): boolean {
    return THINKING_MODEL.test(model);
}

const CONTEXT_WINDOWS: Array<[RegExp, number]> = [
    [/^claude-(instant|2\.0)/, 100000],
    [/^claude-/, 200000],
];

export function knownContextWindow(model: string): number | undefined {
    return CONTEXT_WINDOWS.find(([pattern]) => pattern.test(model))?.[1];
}

function imageBlock(img: ImagePart): Block {
    return { type: "image", source: { type: "base64", media_type: img.mime, data: img.data } };
}

/** Map Jarvis' (OpenAI-shaped) messages to Anthropic's: system hoisted, tool results as user blocks, same-role turns merged. */
export function toAnthropicMessages(messages: OllamaMessage[]): { system: string; messages: AnthropicMessage[] } {
    const system: string[] = [];
    const out: AnthropicMessage[] = [];
    const push = (role: "user" | "assistant", blocks: Block[]) => {
        if (blocks.length === 0) return;
        const last = out[out.length - 1];
        if (last && last.role === role) last.content.push(...blocks);
        else out.push({ role, content: blocks });
    };
    // tool_result blocks must come first in the user turn that answers a tool_use.
    const pushToolResult = (block: Block) => {
        const last = out[out.length - 1];
        if (last && last.role === "user") {
            const idx = last.content.findIndex(b => b.type !== "tool_result");
            if (idx === -1) last.content.push(block); else last.content.splice(idx, 0, block);
        } else out.push({ role: "user", content: [block] });
    };

    for (const msg of messages) {
        if (msg.role === "system") {
            if (msg.content) system.push(msg.content);
        } else if (msg.role === "user") {
            const blocks: Block[] = [];
            for (const img of msg.images || []) blocks.push(imageBlock(img));
            if (msg.content) blocks.push({ type: "text", text: msg.content });
            push("user", blocks);
        } else if (msg.role === "assistant") {
            const blocks: Block[] = [...(msg.thinking_blocks || [])];
            if (msg.content) blocks.push({ type: "text", text: msg.content });
            (msg.tool_calls || []).forEach((call, i) => {
                blocks.push({ type: "tool_use", id: call.id || `call_${i}`, name: call.function.name, input: call.function.arguments ?? {} });
            });
            push("assistant", blocks);
        } else if (msg.role === "tool") {
            const result: Block = { type: "tool_result", tool_use_id: msg.tool_call_id || msg.tool_name || "unknown", content: msg.content ?? "" };
            if (msg.is_error) result.is_error = true;
            pushToolResult(result);
        }
    }
    if (out.length === 0 || out[0].role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: "(start)" }] });
    return { system: system.join("\n\n"), messages: out };
}

export function toAnthropicTools(tools: OllamaTool[]): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
    return tools.map(t => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: (t.function.parameters && Object.keys(t.function.parameters).length ? t.function.parameters : { type: "object", properties: {} }),
    }));
}

export function normalizeStopReason(r: string | null | undefined): string {
    if (r === "end_turn" || r === "stop_sequence") return "stop";
    if (r === "max_tokens") return "length";
    if (r === "tool_use") return "tool_calls";
    return "other";
}

export class AnthropicAdapter implements ProviderAdapter {
    readonly id: string;
    readonly type = "anthropic" as const;
    readonly supportsEmbeddings = providerSupportsEmbeddings("anthropic");
    private baseUrl: string;
    private apiKey: string;
    private fetchImpl: FetchLike;
    private dispatcher: unknown;

    constructor(cfg: Pick<ProviderConfig, "id" | "baseUrl" | "timeoutMs">, deps: AdapterDeps = {}) {
        this.id = cfg.id;
        this.baseUrl = trimTrailingSlash(cfg.baseUrl || ANTHROPIC_BASE_URL).replace(/\/v1$/, "");
        this.apiKey = deps.apiKey || "";
        this.fetchImpl = deps.fetchImpl || defaultFetch;
        const timeout = deps.timeoutMs ?? cfg.timeoutMs;
        this.dispatcher = deps.fetchImpl ? undefined : createDispatcher(timeout && timeout > 0 ? timeout : 120000);
    }

    /** The exact auth/version headers sent (exposed for tests). */
    headers(): Record<string, string> {
        const h: Record<string, string> = { "anthropic-version": ANTHROPIC_VERSION, "User-Agent": JARVIS_USER_AGENT };
        if (this.apiKey) h["x-api-key"] = this.apiKey;
        return h;
    }

    private async req(path: string, body: unknown, method: "GET" | "POST", signal?: AbortSignal) {
        try {
            return await jsonRequest({ fetchImpl: this.fetchImpl, dispatcher: this.dispatcher, headers: this.headers() }, `${this.baseUrl}${path}`, body, method, signal);
        } catch (err: any) {
            throw this.toSafeError(err);
        }
    }

    /** Redact credentials from upstream errors. */
    private toSafeError(err: any): Error {
        const raw = redactSecrets(String(err?.message ?? err), this.apiKey);
        if (err?.name === "AbortError") return err;
        return new Error(raw);
    }

    private thinkingBudget(options: OllamaChatOptions, messages: AnthropicMessage[]): number | null {
        const request = options.thinking;
        if (!request || !(request.force || supportsExtendedThinking(options.model))) return null;
        const lastAssistant = [...messages].reverse().find(m => m.role === "assistant");
        if (lastAssistant?.content.some(b => b.type === "tool_use") && !(lastAssistant.content[0]?.type === "thinking" || lastAssistant.content[0]?.type === "redacted_thinking")) return null;
        return Math.max(MIN_THINKING_BUDGET, Math.floor(request.budgetTokens));
    }

    buildBody(options: OllamaChatOptions, stream: boolean): Record<string, unknown> {
        const { system, messages } = toAnthropicMessages(options.messages);
        const budget = this.thinkingBudget(options, messages);
        let maxTokens = options.options?.num_predict && options.options.num_predict > 0 ? options.options.num_predict : DEFAULT_MAX_TOKENS;
        if (budget !== null) maxTokens = Math.max(maxTokens, budget + DEFAULT_MAX_TOKENS);

        const last = messages[messages.length - 1];
        const tail = last?.content[last.content.length - 1];
        if (tail && tail.type !== "thinking" && tail.type !== "redacted_thinking") tail.cache_control = EPHEMERAL;

        const body: Record<string, unknown> = {
            model: options.model,
            max_tokens: maxTokens,
            messages,
            stream,
        };
        if (system) body.system = [{ type: "text", text: system, cache_control: EPHEMERAL }];
        if (options.tools && options.tools.length > 0) {
            const tools: Array<Record<string, unknown>> = toAnthropicTools(options.tools);
            tools[tools.length - 1].cache_control = EPHEMERAL;
            body.tools = tools;
        }
        if (budget !== null) {
            body.thinking = { type: "enabled", budget_tokens: budget };
        } else {
            if (options.options?.temperature !== undefined) body.temperature = options.options.temperature;
            else if (options.options?.top_p !== undefined) body.top_p = options.options.top_p;
            if (options.options?.top_k !== undefined) body.top_k = options.options.top_k;
        }
        if (options.options?.stop?.length) body.stop_sequences = options.options.stop;
        return body;
    }

    async chat(options: OllamaChatOptions): Promise<string> {
        const res = await this.req("/v1/messages", this.buildBody(options, false), "POST", options.signal);
        const data = await res.json() as { content?: Array<{ type: string; text?: string }> };
        return (data.content || []).filter(b => b.type === "text").map(b => b.text || "").join("");
    }

    async *chatStream(options: OllamaChatOptions): AsyncGenerator<ChatStreamChunk> {
        const res = await this.req("/v1/messages", this.buildBody(options, true), "POST", options.signal);
        const pending = new Map<number, PendingToolCall>();
        const thinkingBlocks = new Map<number, { thinking: string; signature: string; redacted?: string }>();
        let promptTokens = 0;
        let completionTokens = 0;
        let stopReason: string | undefined;
        let finished = false;

        for await (const ev of readSse(res, options.signal)) {
            let data: any;
            try { data = JSON.parse(ev.data); } catch { continue; }
            const type: string = data.type || ev.event || "";

            if (type === "message_start") {
                promptTokens = data.message?.usage?.input_tokens ?? 0;
                completionTokens = data.message?.usage?.output_tokens ?? 0;
            } else if (type === "content_block_start") {
                const cb = data.content_block;
                if (cb?.type === "tool_use") pending.set(data.index, { id: cb.id, name: cb.name, args: "" });
                else if (cb?.type === "thinking") thinkingBlocks.set(data.index, { thinking: cb.thinking || "", signature: cb.signature || "" });
                else if (cb?.type === "redacted_thinking") thinkingBlocks.set(data.index, { thinking: "", signature: "", redacted: cb.data || "" });
            } else if (type === "content_block_delta") {
                const d = data.delta || {};
                if (d.type === "text_delta" && d.text) yield { content: d.text, thinking: "", done: false };
                else if (d.type === "thinking_delta" && d.thinking) {
                    const block = thinkingBlocks.get(data.index);
                    if (block) block.thinking += d.thinking;
                    yield { content: "", thinking: d.thinking, done: false };
                } else if (d.type === "signature_delta" && d.signature) {
                    const block = thinkingBlocks.get(data.index);
                    if (block) block.signature = d.signature;
                }
                else if (d.type === "input_json_delta") {
                    const p = pending.get(data.index);
                    if (p) p.args += d.partial_json || "";
                }
            } else if (type === "message_delta") {
                stopReason = data.delta?.stop_reason ?? stopReason;
                if (typeof data.usage?.output_tokens === "number") completionTokens = data.usage.output_tokens;
                if (typeof data.usage?.input_tokens === "number") promptTokens = data.usage.input_tokens;
            } else if (type === "message_stop") {
                finished = true;
            } else if (type === "error") {
                throw new Error(redactSecrets(`Anthropic stream error (${data.error?.type || "unknown"}): ${data.error?.message || ""}`, this.apiKey));
            }
            if (finished) break;
        }

        if (options.signal?.aborted) return;
        const final: ChatStreamChunk = {
            content: "", thinking: "", done: true,
            usage: { promptTokens, completionTokens },
            stopReason: normalizeStopReason(stopReason),
        };
        if (pending.size > 0) final.toolCalls = finalizeToolCalls(pending);
        const completed: ThinkingBlock[] = [];
        for (const [, block] of [...thinkingBlocks.entries()].sort((a, b) => a[0] - b[0])) {
            if (block.redacted !== undefined) completed.push({ type: "redacted_thinking", data: block.redacted });
            else if (block.signature) completed.push({ type: "thinking", thinking: block.thinking, signature: block.signature });
        }
        if (completed.length > 0) final.thinkingBlocks = completed;
        yield final;
    }

    async embed(): Promise<number[][]> {
        throw new UnsupportedOperationError("Anthropic has no embeddings API; assign the embedding role to an openai or openai-compatible provider");
    }

    async listModels(): Promise<DiscoveredModel[]> {
        const out: DiscoveredModel[] = [];
        let after: string | undefined;
        for (let page = 0; page < 10; page++) {
            const res = await this.req(`/v1/models?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ""}`, undefined, "GET");
            const json = await res.json() as { data?: Array<{ id?: string; display_name?: string; max_input_tokens?: number }>; has_more?: boolean; last_id?: string };
            for (const m of json.data || []) {
                if (typeof m.id !== "string") continue;
                const reported = typeof m.max_input_tokens === "number" && m.max_input_tokens > 0 ? m.max_input_tokens : undefined;
                out.push({ id: m.id, displayName: m.display_name, kind: "chat", contextWindow: reported ?? knownContextWindow(m.id) });
            }
            if (!json.has_more || !json.last_id) break;
            after = json.last_id;
        }
        return out;
    }

    async testConnection(): Promise<ConnectionTestResult> {
        const started = Date.now();
        try {
            const models = await this.listModels();
            return { ok: true, latencyMs: Date.now() - started, modelCount: models.length };
        } catch (err: any) {
            return { ok: false, latencyMs: Date.now() - started, error: err?.message || String(err) };
        }
    }

    async isOllamaNative(): Promise<boolean> { return false; }
    async getLoadedModels(): Promise<string[]> { return []; }
    async warmup(): Promise<number> { return -1; }
    async warmupEmbedding(): Promise<number> { return -1; }
    async isAvailable(): Promise<boolean> { return (await this.testConnection()).ok; }
}
