import type {
    OllamaChatOptions,
    OllamaEmbeddingResponse,
    OllamaMessage,
} from "../../types/ai";
import Log from "../../Log";
import type { ProviderConfig } from "../../config/schema";
import {
    createDispatcher, defaultFetch, finalizeToolCalls, jsonRequest, readSse, trimTrailingSlash,
    type PendingToolCall,
} from "./http";
import type {
    ChatStreamChunk, ConnectionTestResult, DiscoveredModel, FetchLike, FetchResponseLike, ProviderAdapter,
} from "./types";

export interface AdapterDeps {
    /** Resolved secret (from process.env[apiKeyEnv]); never read from the config file. */
    apiKey?: string;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
}

export function toWireMessage(msg: OllamaMessage): Record<string, unknown> {
    const wire: Record<string, unknown> = { role: msg.role };

    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        wire.content = msg.content || null;
        wire.tool_calls = msg.tool_calls.map((call, i) => ({
            id: call.id || `call_${i}`,
            type: "function",
            function: {
                name: call.function.name,
                arguments: JSON.stringify(call.function.arguments ?? {}),
            },
        }));
        return wire;
    }

    if (msg.role === "user" && msg.images && msg.images.length > 0) {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content) parts.push({ type: "text", text: msg.content });
        for (const img of msg.images) parts.push({ type: "image_url", image_url: { url: `data:${img.mime};base64,${img.data}` } });
        wire.content = parts;
        return wire;
    }

    wire.content = msg.content ?? "";
    if (msg.role === "tool") {
        wire.tool_call_id = msg.tool_call_id || msg.tool_name || "unknown";
        if (msg.tool_name) wire.name = msg.tool_name;
    }
    return wire;
}

/** Any OpenAI-style /chat/completions server: Ollama, LM Studio, vLLM, llama.cpp, NIM, relays... */
export class OpenAICompatibleAdapter implements ProviderAdapter {
    readonly id: string;
    readonly type: "openai" | "openai-compatible" = "openai-compatible";
    readonly supportsEmbeddings = true;
    protected baseUrl: string;
    protected nativeBaseUrl: string;
    protected apiKey: string;
    protected fetchImpl: FetchLike;
    protected dispatcher: unknown;
    private ollamaNative: boolean | null = null;
    private detecting: Promise<boolean> | null = null;

    constructor(cfg: Pick<ProviderConfig, "id" | "baseUrl" | "flavor" | "nativeBaseUrl" | "timeoutMs">, deps: AdapterDeps = {}) {
        this.id = cfg.id;
        this.baseUrl = trimTrailingSlash(cfg.baseUrl || "");
        this.nativeBaseUrl = cfg.nativeBaseUrl ? trimTrailingSlash(cfg.nativeBaseUrl) : this.baseUrl.replace(/\/v1\/?$/, "");
        this.apiKey = deps.apiKey || "";
        this.fetchImpl = deps.fetchImpl || defaultFetch;
        const timeout = deps.timeoutMs ?? cfg.timeoutMs;
        const t = timeout && Number.isFinite(timeout) && timeout > 0 ? timeout : 120000;
        this.dispatcher = deps.fetchImpl ? undefined : createDispatcher(t);
        if (cfg.flavor === "ollama") this.ollamaNative = true;
        else if (cfg.flavor === "generic" || this.type === "openai") this.ollamaNative = false;
    }

    protected authHeaders(): Record<string, string> {
        return this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
    }

    protected req(url: string, body?: unknown, method: "GET" | "POST" = "POST", signal?: AbortSignal, authenticated = true): Promise<FetchResponseLike> {
        return jsonRequest(
            { fetchImpl: this.fetchImpl, dispatcher: this.dispatcher, headers: authenticated ? this.authHeaders() : {} },
            url, body, method, signal,
        );
    }

    private nativeReq(endpoint: string, body?: unknown, method: "GET" | "POST" = "POST"): Promise<FetchResponseLike> {
        return this.req(`${this.nativeBaseUrl}${endpoint}`, body, method, undefined, false);
    }

    buildChatBody(options: OllamaChatOptions, stream: boolean): Record<string, unknown> {
        const body: Record<string, unknown> = {
            model: options.model,
            messages: options.messages.map(toWireMessage),
            stream,
        };
        if (options.tools && options.tools.length > 0) body.tools = options.tools;
        if (options.options?.temperature !== undefined) body.temperature = options.options.temperature;
        if (options.options?.top_p !== undefined) body.top_p = options.options.top_p;
        if (options.options?.num_predict !== undefined) body.max_tokens = options.options.num_predict;
        if (options.options?.stop !== undefined) body.stop = options.options.stop;
        if (options.options?.seed !== undefined) body.seed = options.options.seed;
        if (options.keepAlive !== undefined && this.ollamaNative === true) body.keep_alive = options.keepAlive;
        return body;
    }

    async chat(options: OllamaChatOptions): Promise<string> {
        await this.isOllamaNative();
        const response = await this.req(`${this.baseUrl}/chat/completions`, this.buildChatBody(options, false), "POST", options.signal);
        const data = await response.json() as any;
        return data.choices?.[0]?.message?.content || "";
    }

    async *chatStream(options: OllamaChatOptions): AsyncGenerator<ChatStreamChunk> {
        await this.isOllamaNative();
        const response = await this.req(`${this.baseUrl}/chat/completions`, this.buildChatBody(options, true), "POST", options.signal);

        const pendingCalls = new Map<number, PendingToolCall>();
        let emittedToolCalls = false;

        for await (const ev of readSse(response, options.signal)) {
            const payload = ev.data.trim();
            if (!payload || payload === "[DONE]") continue;

            let chunk: any;
            try {
                chunk = JSON.parse(payload);
            } catch {
                continue;
            }

            const choice = chunk.choices?.[0];
            const delta = choice?.delta || {};
            const content: string = delta.content || "";
            const thinking: string = delta.reasoning_content || delta.reasoning || "";

            if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                    const idx = typeof tc.index === "number" ? tc.index : 0;
                    const existing = pendingCalls.get(idx) || { name: "", args: "" };
                    if (tc.id) existing.id = tc.id;
                    if (tc.function?.name) existing.name = tc.function.name;
                    if (tc.function?.arguments) existing.args += tc.function.arguments;
                    pendingCalls.set(idx, existing);
                }
            }

            const finished = choice?.finish_reason != null;
            const result: ChatStreamChunk = { content, thinking, done: false };
            if (finished && pendingCalls.size > 0) {
                result.toolCalls = finalizeToolCalls(pendingCalls);
                emittedToolCalls = true;
            }
            if (chunk.usage && typeof chunk.usage.prompt_tokens === "number") {
                result.usage = { promptTokens: chunk.usage.prompt_tokens, completionTokens: chunk.usage.completion_tokens ?? 0 };
            }
            if (finished) {
                const fr = choice.finish_reason;
                result.stopReason = fr === "stop" ? "stop" : fr === "length" ? "length" : fr === "tool_calls" ? "tool_calls" : "other";
            }

            if (content || thinking || result.toolCalls || result.usage) {
                yield result;
            }
        }
        // Some servers end with [DONE] and never send a finish_reason.
        if (!emittedToolCalls && pendingCalls.size > 0 && !options.signal?.aborted) {
            yield { content: "", thinking: "", done: false, toolCalls: finalizeToolCalls(pendingCalls) };
        }
    }

    async embed(texts: string[], model: string): Promise<number[][]> {
        if (!(await this.isOllamaNative())) {
            const res = await this.req(`${this.baseUrl}/embeddings`, { model, input: texts });
            const json = await res.json() as { data?: Array<{ embedding: number[]; index?: number }> };
            return (json.data || []).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(d => d.embedding);
        }
        const response = await this.nativeReq("/api/embed", { model, input: texts, keep_alive: 300 });
        const data = await response.json() as OllamaEmbeddingResponse;
        return data.embeddings;
    }

    async listModels(): Promise<DiscoveredModel[]> {
        if (await this.isOllamaNative()) {
            try {
                const response = await this.nativeReq("/api/tags", undefined, "GET");
                const data = await response.json() as any;
                return (data.models || []).map((m: any) => {
                    const id = String(m.name ?? m.model);
                    return { id, kind: classifyModelId(id) } as DiscoveredModel;
                });
            } catch (err: any) {
                Log.debug("Ollama /api/tags failed, falling back to /v1/models", { provider: this.id, error: err?.message });
            }
        }
        const res = await this.req(`${this.baseUrl}/models`, undefined, "GET");
        return parseOpenAIModels(await res.json());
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

    async getLoadedModels(): Promise<string[]> {
        if (this.ollamaNative !== true) return [];
        try {
            const response = await this.nativeReq("/api/ps", undefined, "GET");
            const data = await response.json() as any;
            return (data.models || []).map((m: { name: string }) => m.name);
        } catch {
            return [];
        }
    }

    async warmup(model: string): Promise<number> {
        if (this.ollamaNative !== true) return -1;
        const startedAt = Date.now();
        try {
            await this.nativeReq("/api/generate", { model, prompt: "", stream: false, keep_alive: -1, options: { num_predict: 0 } });
            return Date.now() - startedAt;
        } catch (err: any) {
            Log.warn(`Failed to warm up model ${model}`, { error: err.message, model, provider: this.id });
            return -1;
        }
    }

    async warmupEmbedding(model: string): Promise<number> {
        if (this.ollamaNative !== true) return -1;
        const startedAt = Date.now();
        try {
            await this.nativeReq("/api/embed", { model, input: ["warmup"], keep_alive: 300 });
            return Date.now() - startedAt;
        } catch (err: any) {
            Log.warn(`Failed to warm up embedding model ${model}`, { error: err.message, model, provider: this.id });
            return -1;
        }
    }

    async isAvailable(): Promise<boolean> {
        try {
            const response = await this.req(`${this.baseUrl}/models`, undefined, "GET");
            return response.ok;
        } catch {
            if (this.ollamaNative === false) return false;
            try {
                const response = await this.nativeReq("/api/tags", undefined, "GET");
                return response.ok;
            } catch {
                return false;
            }
        }
    }

    /**
     * Whether the endpoint is a real Ollama server. Honors the provider's flavor; in "auto" mode probes
     * GET <native>/api/version once (Ollama answers {"version": "..."}, others 404) and caches a
     * definitive answer. Network failures fall back to generic without caching.
     */
    async isOllamaNative(): Promise<boolean> {
        if (this.ollamaNative !== null) return this.ollamaNative;
        if (!this.detecting) {
            this.detecting = this.detectProvider().finally(() => { this.detecting = null; });
        }
        return this.detecting;
    }

    private async detectProvider(): Promise<boolean> {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 3000);
        try {
            const response = await this.fetchImpl(`${this.nativeBaseUrl}/api/version`, { method: "GET", headers: {}, signal: ctl.signal, dispatcher: this.dispatcher });
            let isOllama = false;
            if (response.ok) {
                const data = await response.json().catch(() => null) as any;
                isOllama = typeof data?.version === "string";
            }
            this.ollamaNative = isOllama;
            Log.info(`AI provider auto-detected: ${isOllama ? "ollama" : "openai"}`, { provider: isOllama ? "ollama" : "openai", providerId: this.id, baseUrl: this.baseUrl });
            return isOllama;
        } catch (err: any) {
            Log.info("AI provider auto-detection failed; treating endpoint as generic OpenAI-compatible", { error: err?.message, providerId: this.id });
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Test hook / runtime override. */
    setProvider(provider: "ollama" | "openai"): void {
        this.ollamaNative = provider === "ollama";
    }

    getBaseUrl(): string {
        return this.baseUrl;
    }
}

export function classifyModelId(id: string): DiscoveredModel["kind"] {
    if (/embed|bge-|e5-|gte-|minilm|rerank/i.test(id)) return "embedding";
    return "chat";
}

export function parseOpenAIModels(json: unknown): DiscoveredModel[] {
    const data = (json as { data?: Array<{ id?: unknown; context_length?: unknown; context_window?: unknown }> } | null)?.data;
    if (!Array.isArray(data)) return [];
    const out: DiscoveredModel[] = [];
    for (const m of data) {
        if (typeof m?.id !== "string" || !m.id) continue;
        const ctx = typeof m.context_length === "number" ? m.context_length : typeof m.context_window === "number" ? m.context_window : undefined;
        out.push({ id: m.id, kind: classifyModelId(m.id), ...(ctx ? { contextWindow: ctx } : {}) });
    }
    return out;
}
