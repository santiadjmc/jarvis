import type { OllamaChatOptions, OllamaToolCall, ThinkingBlock } from "../../types/ai";
import type { ProviderType } from "../../config/schema";

export interface ChatUsage {
    promptTokens: number;
    completionTokens: number;
}

export interface ChatStreamChunk {
    content: string;
    thinking: string;
    done: boolean;
    toolCalls?: OllamaToolCall[];
    thinkingBlocks?: ThinkingBlock[];
    /** Present on the final chunk when the provider reports it. */
    usage?: ChatUsage;
    /** Normalised: "stop" | "length" | "tool_calls" | "other". */
    stopReason?: string;
}

export interface DiscoveredModel {
    id: string;
    displayName?: string;
    kind: "chat" | "embedding" | "other";
    contextWindow?: number;
    capabilities?: Array<"chat" | "tools" | "vision" | "reasoning" | "embedding">;
}

export interface ConnectionTestResult {
    ok: boolean;
    latencyMs: number;
    modelCount?: number;
    error?: string;
    detail?: string;
}

export type ProviderErrorKind = "usage_limit" | "rate_limit" | "not_logged_in" | "binary_missing" | "session_lost" | "timeout" | "failed";

export class ProviderError extends Error {
    constructor(message: string, public readonly kind: ProviderErrorKind, public readonly resetAt?: number) {
        super(message);
        this.name = "ProviderError";
    }

    get limitReached(): boolean {
        return this.kind === "usage_limit" || this.kind === "rate_limit";
    }
}

export class UnsupportedOperationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "UnsupportedOperationError";
    }
}

/** Minimal fetch surface the adapters need; undici's fetch and the global fetch both satisfy it. */
export interface FetchResponseLike {
    ok: boolean;
    status: number;
    statusText: string;
    body: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null;
    json(): Promise<unknown>;
    text(): Promise<string>;
}
export type FetchLike = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    dispatcher?: unknown;
}) => Promise<FetchResponseLike>;

/**
 * One backend (Anthropic, OpenAI, an OpenAI-compatible server...). All methods take the
 * provider-local model id ("llama3.2"), never the "<provider>/<model>" ref; the registry
 * does the resolution.
 */
export interface ProviderAdapter {
    readonly id: string;
    readonly type: ProviderType;
    readonly supportsEmbeddings: boolean;
    readonly harness?: boolean;
    dropSession?(conversationId: string): void;
    chat(options: OllamaChatOptions): Promise<string>;
    chatStream(options: OllamaChatOptions): AsyncGenerator<ChatStreamChunk>;
    embed(texts: string[], model: string): Promise<number[][]>;
    listModels(): Promise<DiscoveredModel[]>;
    testConnection(): Promise<ConnectionTestResult>;
    /** True only for real Ollama servers (keep_alive, /api/* calls, warm-up). */
    isOllamaNative(): Promise<boolean>;
    getLoadedModels(): Promise<string[]>;
    warmup(model: string): Promise<number>;
    warmupEmbedding(model: string): Promise<number>;
    isAvailable(): Promise<boolean>;
}
