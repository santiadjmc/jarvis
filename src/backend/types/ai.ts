import type { ProvenanceState } from "../utils/provenance";
export interface OllamaGenerateOptions {
    model: string;
    prompt: string;
    system?: string;
    context?: number[];
    stream?: boolean;
    options?: OllamaModelOptions;
    signal?: AbortSignal;
}

export interface ImagePart {
    mime: string;
    data: string;
}

export interface ImageRef {
    ref: string;
    name: string;
    mime: string;
}

export type ThinkingBlock =
    | { type: "thinking"; thinking: string; signature: string }
    | { type: "redacted_thinking"; data: string };

export interface ThinkingRequest {
    budgetTokens: number;
    force?: boolean;
}

export interface HarnessToolCall {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
}

export interface HarnessToolResult {
    text: string;
    isError: boolean;
    images?: ImagePart[];
}

export interface HarnessVoiceContext {
    key: string;
    recall: string;
}

export interface HarnessOptions {
    sessionKey: string;
    voiceContext?: HarnessVoiceContext;
    runTool(call: HarnessToolCall): Promise<HarnessToolResult>;
}

export interface OllamaChatOptions {
    model: string;
    messages: OllamaMessage[];
    stream?: boolean;
    options?: OllamaModelOptions;
    tools?: OllamaTool[];
    signal?: AbortSignal;
    keepAlive?: number;
    thinking?: ThinkingRequest;
    harness?: HarnessOptions;
    voice?: boolean;
}

export interface OllamaModelOptions {
    num_ctx?: number;
    temperature?: number;
    top_p?: number;
    top_k?: number;
    repeat_penalty?: number;
    seed?: number;
    num_predict?: number;
    stop?: string[];
}

export interface OllamaMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string;
    images?: ImagePart[];
    thinking_blocks?: ThinkingBlock[];
    is_error?: boolean;
    tool_calls?: OllamaToolCall[];
    tool_name?: string;
    tool_call_id?: string;
}

export interface OllamaTool {
    type: "function";
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
}

export interface OllamaToolCall {
    id?: string;
    type: "function";
    function: {
        name: string;
        arguments: Record<string, unknown>;
    };
}

export interface OllamaStreamChunk {
    model?: string;
    created_at?: string;
    message?: {
        role: string;
        content: string;
        thinking?: string;
        tool_calls?: OllamaToolCall[];
    };
    response?: string;
    context?: number[];
    done: boolean;
    total_duration?: number;
    load_duration?: number;
    prompt_eval_count?: number;
    prompt_eval_duration?: number;
    eval_count?: number;
    eval_duration?: number;
}

export interface OllamaLoadedModel {
    name: string;
    model: string;
    size: number;
    digits: string;
    processor: string;
    context: number;
    expires_at: string;
}

export interface OllamaEmbeddingResponse {
    embeddings: number[][];
}

export interface OllamaModelInfo {
    name: string;
    model: string;
    modified_at: string;
    size: number;
    digest: string;
    details: {
        format: string;
        family: string;
        families: string[];
        parameter_size: string;
        quantization_level: string;
    };
}

export interface ConversationMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string;
    timestamp: number;
    model?: string;
    toolCalls?: OllamaToolCall[];
    toolResults?: unknown[];
    tool_name?: string;
    tool_call_id?: string;
    images?: ImageRef[];
    thinkingBlocks?: ThinkingBlock[];
    usage?: {
        promptTokens: number;
        completionTokens: number;
    };
}

export interface Conversation {
    id: string;
    sessionId: string;
    clientId: string;
    messages: ConversationMessage[];
    systemPrompt: string;
    model: string;
    modelOverride?: string;
    createdAt: number;
    updatedAt: number;
    title?: string;
    /** Taint state for prompt-injection guardrails; see utils/provenance. */
    provenance?: ProvenanceState;
}

export interface EmbeddingEntry {
    id: string;
    content: string;
    embedding: number[];
    metadata: Record<string, unknown>;
    createdAt: number;
}
