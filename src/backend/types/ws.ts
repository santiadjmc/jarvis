import type { WebSocket } from "ws";

export type ClientRole = "user" | "admin" | "service";

export interface AuthenticatedClient {
    id: string;
    ws: WebSocket;
    apiKeyId: string;
    role: ClientRole;
    connectedAt: number;
    lastActivityAt: number;
    isAlive: boolean;
    metadata: Record<string, unknown>;
}

export type ClientMessage =
    | ChatMessage
    | VoiceMessage
    | ToolResponseMessage
    | DeviceHelloMessage
    | ToolExecuteResultMessage
    | SpeakMessage
    | CancelMessage
    | SubagentCancelMessage
    | SubagentListMessage
    | ModelsProvidersMessage
    | ModelsListMessage
    | ModelsRolesMessage
    | ModelSelectMessage
    | ModelsSetRoleMessage
    | PingMessage
    | ConfigMessage;

export interface ChatMessage {
    type: "chat";
    id: string;
    content: string;
    sessionId?: string;
    model?: string;
    systemPrompt?: string;
    stream?: boolean;
    voice?: boolean;
    timestamp: number;
}

export interface SpeakMessage {
    type: "speak";
    id: string;
    text: string;
    timestamp?: number;
}

export interface VoiceMessage {
    type: "voice";
    id: string;
    sessionId?: string;
    model?: string;
    timestamp: number;
}

export interface ToolResponseMessage {
    type: "tool_response";
    id: string;
    requestId: string;
    callId: string;
    action: "approve" | "deny";
    data?: unknown;
}

export interface DeviceHelloMessage {
    type: "device_hello";
    id: string;
    deviceId: string;
    deviceName?: string;
    deviceType?: string;
    capabilities?: string[];
}

export interface ToolExecuteResultMessage {
    type: "tool_execute_result";
    id: string;
    requestId: string;
    callId: string;
    success: boolean;
    data?: unknown;
    error?: string;
    executionTimeMs?: number;
}

export interface CancelMessage {
    type: "cancel";
    id: string;
    requestId: string;
}

/** Cancel a subagent run (queued or running) and any runs it spawned. */
export interface SubagentCancelMessage {
    type: "subagent_cancel";
    id: string;
    runId: string;
}

/** Ask for recent subagent runs; answered with `subagent_list_response`. */
export interface SubagentListMessage {
    type: "subagent_list";
    id: string;
    status?: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timeout";
    limit?: number;
}

export interface PingMessage {
    type: "ping";
    id: string;
    timestamp: number;
}

export interface ConfigMessage {
    type: "config";
    id: string;
    action: "get" | "set";
    key: string;
    value?: unknown;
}

export type ServerMessage =
    | TokenMessage
    | StreamEndMessage
    | StatusMessage
    | ToolCallMessage
    | ToolResultMessage
    | VoiceResponseMessage
    | ErrorMessage
    | PongMessage
    | ConfigResponseMessage
    | GoogleAccountStatusMessage
    | SessionCreatedMessage
    | SubagentEventMessage
    | SubagentListResponseMessage
    | ModelsProvidersResponseMessage
    | ModelsListResponseMessage
    | ModelsRolesResponseMessage
    | ModelSelectResponseMessage
    | ModelsSetRoleResponseMessage;

/**
 * Subagent progress (protocol v1). Optional and additive: clients that don't know `subagent_event` ignore it.
 * See docs/subagents.md.
 */
export interface SubagentEventMessage {
    type: "subagent_event";
    id: string;
    v: number;
    event: "queued" | "started" | "progress" | "tool_call" | "tool_result" | "completed" | "failed" | "cancelled" | "timeout";
    runId: string;
    parentRunId?: string;
    agent: string;
    mode: "sync" | "background";
    depth: number;
    status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "timeout";
    model?: string;
    delta?: string;
    tool?: string;
    success?: boolean;
    step?: number;
    error?: string;
    result?: string;
    usage?: { promptTokens: number; completionTokens: number };
    durationMs?: number;
    tainted?: boolean;
    timestamp: number;
}

export interface SubagentRunSummary {
    runId: string;
    parentRunId?: string;
    agent: string;
    status: SubagentEventMessage["status"];
    mode: "sync" | "background";
    model?: string;
    task: string;
    result?: string;
    error?: string;
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
    usage: { promptTokens: number; completionTokens: number };
}

/** Reply to a client `subagent_list` request. */
export interface SubagentListResponseMessage {
    type: "subagent_list_response";
    id: string;
    requestId: string;
    runs: SubagentRunSummary[];
}

export interface TokenMessage {
    type: "token";
    id: string;
    content: string;
    requestId: string;
    kind?: "assistant" | "thinking";
    proactive?: boolean;
    subagent?: boolean;
    /** Set (with `subagent`) on messages that belong to a persisted subagent run. */
    subagentRunId?: string;
}

export interface StreamEndMessage {
    type: "stream_end";
    id: string;
    requestId: string;
    fullResponse: string;
    usage?: TokenUsage;
    model: string;
    proactive?: boolean;
    subagent?: boolean;
    /** Set (with `subagent`) on messages that belong to a persisted subagent run. */
    subagentRunId?: string;
}

export interface StatusMessage {
    type: "status";
    id: string;
    status: "thinking" | "tool_calling" | "searching" | "generating" | "reasoning" | "idle";
    detail?: string;
    requestId?: string;
}

export interface ToolCallMessage {
    type: "tool_call";
    id: string;
    requestId: string;
    tool: string;
    callId: string;
    params: Record<string, unknown>;
    approvalRequired: boolean;
    executor?: "server" | "device";
}

export interface ToolResultMessage {
    type: "tool_result";
    id: string;
    requestId: string;
    tool: string;
    callId: string;
    success: boolean;
    data?: unknown;
    error?: string;
}

export interface VoiceResponseMessage {
    type: "voice";
    id: string;
    requestId: string;
    seq: number;
    final: boolean;
    audio?: string;
    format?: "pcm" | "opus" | "wav";
    sampleRate?: number;
}

export interface ErrorMessage {
    type: "error";
    id: string;
    code: string;
    message: string;
    requestId?: string;
}

export interface PongMessage {
    type: "pong";
    id: string;
    timestamp: number;
    serverTime: number;
}

export interface ConfigResponseMessage {
    type: "config_response";
    id: string;
    key: string;
    value: unknown;
}

export interface GoogleAccountStatusMessage {
    type: "google_account_status";
    connected: boolean;
}

export interface SessionCreatedMessage {
    type: "session_created";
    id: string;
    sessionId: string;
}

export interface TokenUsage {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
}

export interface ActiveStream {
    requestId: string;
    clientId: string;
    sessionId: string;
    model: string;
    startedAt: number;
    lastActivityAt: number;
    abortController: AbortController;
    fullResponse: string;
}

// ── Models & providers (optional, additive; see docs/app-models.md). Responses never contain secrets. ──

export type ModelRole = "fast" | "deep" | "embedding" | "subagent";

export interface ModelsProvidersMessage { type: "models_providers"; id: string; refresh?: boolean }
export interface ModelsListMessage { type: "models_list"; id: string; provider?: string; refresh?: boolean }
export interface ModelsRolesMessage { type: "models_roles"; id: string }
export interface ModelSelectMessage { type: "model_select"; id: string; sessionId?: string; model?: string }
export interface ModelsSetRoleMessage { type: "models_set_role"; id: string; role: ModelRole; model: string | null }

export type ProviderHealthState = "ok" | "down" | "disabled" | "unknown";

export interface ProviderInfo {
    id: string;
    type: "anthropic" | "openai" | "openai-compatible";
    enabled: boolean;
    isDefault: boolean;
    /** Whether the API key env var is set (never the key itself). */
    keyConfigured: boolean;
    /** Scheme + host of the endpoint only (no path, credentials or query). */
    endpoint?: string;
    health: { state: ProviderHealthState; latencyMs?: number; modelCount?: number; error?: string; checkedAt?: number };
}

export interface ModelInfo {
    /** Fully qualified `<provider>/<model>`. */
    ref: string;
    provider: string;
    model: string;
    displayName: string;
    alias?: string;
    contextWindow?: number;
    capabilities?: string[];
    kind: "chat" | "embedding" | "other";
    /** `configured` = in the Jarvis config / role, `discovered` = reported by the provider. */
    source: "configured" | "discovered";
}

export interface RoleAssignments { fast: string; deep: string; embedding?: string; subagent?: string }

export interface ModelsProvidersResponseMessage { type: "models_providers_response"; id: string; requestId: string; providers: ProviderInfo[] }
export interface ModelsListResponseMessage {
    type: "models_list_response"; id: string; requestId: string;
    models: ModelInfo[]; refreshed: boolean;
    /** Providers whose discovery failed (message is redacted). */
    errors?: Array<{ provider: string; error: string }>;
}
export interface ModelsRolesResponseMessage {
    type: "models_roles_response"; id: string; requestId: string;
    roles: RoleAssignments;
    /** True when this API key may change roles (config:write + models:switch). */
    canEdit: boolean;
}
export interface ModelSelectResponseMessage {
    type: "model_select_response"; id: string; requestId: string;
    ok: boolean; sessionId?: string;
    /** Canonical ref that will be used (absent = server default routing). */
    model?: string; error?: string;
}
export interface ModelsSetRoleResponseMessage {
    type: "models_set_role_response"; id: string; requestId: string;
    ok: boolean; roles?: RoleAssignments;
    /** False: applied in-process, no restart needed. */
    restartRequired: boolean; error?: string; code?: string;
}
