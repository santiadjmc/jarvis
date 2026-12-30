import { z } from "zod";
import { SttEncodingSchema, SubagentStatusSchema, TtsFormatSchema } from "./client.schemas";

export const TokenUsageSchema = z.object({
    promptTokens: z.number(),
    completionTokens: z.number(),
    totalTokens: z.number(),
});

export const ConnectedMessageSchema = z.object({
    type: z.literal("connected"),
    clientId: z.string(),
    deviceId: z.string().nullable(),
    serverTime: z.number(),
    features: z.array(z.string()),
    autonomy: z.enum(["ask", "on", "full"]).optional(),
    admin: z.boolean().optional(),
});

export const TokenMessageSchema = z.object({
    type: z.literal("token"),
    id: z.string(),
    content: z.string(),
    requestId: z.string(),
    kind: z.enum(["assistant", "thinking"]).optional(),
    proactive: z.boolean().optional(),
    subagent: z.boolean().optional(),
    subagentRunId: z.string().optional(),
});

export const StreamEndMessageSchema = z.object({
    type: z.literal("stream_end"),
    id: z.string(),
    requestId: z.string(),
    fullResponse: z.string(),
    usage: TokenUsageSchema.optional(),
    model: z.string(),
    expectsReply: z.boolean().optional(),
    proactive: z.boolean().optional(),
    subagent: z.boolean().optional(),
    subagentRunId: z.string().optional(),
});

export const StatusMessageSchema = z.object({
    type: z.literal("status"),
    id: z.string(),
    status: z.enum(["thinking", "tool_calling", "searching", "generating", "reasoning", "idle"]),
    detail: z.string().optional(),
    requestId: z.string().optional(),
    tier: z.enum(["fast", "deep"]).optional(),
    model: z.string().optional(),
});

export const ToolCallMessageSchema = z.object({
    type: z.literal("tool_call"),
    id: z.string(),
    requestId: z.string(),
    tool: z.string(),
    callId: z.string(),
    params: z.record(z.string(), z.unknown()),
    approvalRequired: z.boolean(),
    executor: z.enum(["server", "device"]).optional(),
    sessionId: z.string().optional(),
    risk: z.enum(["R0", "R1", "R2", "R3"]).optional(),
});

export const ToolResultMessageSchema = z.object({
    type: z.literal("tool_result"),
    id: z.string(),
    requestId: z.string(),
    tool: z.string(),
    callId: z.string(),
    success: z.boolean(),
    data: z.unknown().optional(),
    error: z.string().optional(),
});

export const VoiceResponseMessageSchema = z.object({
    type: z.literal("voice"),
    id: z.string(),
    requestId: z.string(),
    seq: z.number(),
    final: z.boolean(),
    audio: z.string().optional(),
    format: z.enum(["pcm", "opus", "wav"]).optional(),
    sampleRate: z.number().optional(),
});

export const SttPartialMessageSchema = z.object({
    type: z.literal("stt_partial"),
    id: z.string(),
    requestId: z.string(),
    text: z.string(),
});

export const SttFinalMessageSchema = z.object({
    type: z.literal("stt_final"),
    id: z.string(),
    requestId: z.string(),
    text: z.string(),
    durationMs: z.number().nonnegative(),
    engine: z.string().optional(),
    sent: z.boolean().optional(),
});

export const TtsStartMessageSchema = z.object({
    type: z.literal("tts_start"),
    id: z.string(),
    requestId: z.string(),
    format: TtsFormatSchema,
    sampleRate: z.number(),
    engine: z.string(),
    voice: z.string().optional(),
});

export const TtsEndMessageSchema = z.object({
    type: z.literal("tts_end"),
    id: z.string(),
    requestId: z.string(),
    cancelled: z.boolean().optional(),
    error: z.string().optional(),
    spokenText: z.string().optional(),
});

const VoiceEngineBaseShape = {
    id: z.string(),
    label: z.string(),
    kind: z.enum(["local", "cloud"]),
    streaming: z.boolean(),
    available: z.boolean(),
    reason: z.string(),
    default: z.boolean(),
    languages: z.array(z.string()),
};

export const SttModelInfoSchema = z.object({
    id: z.string(),
    languages: z.array(z.string()),
    streaming: z.boolean(),
    partials: z.boolean(),
    default: z.boolean(),
});

export const SttEngineInfoSchema = z.object({
    ...VoiceEngineBaseShape,
    encodings: z.array(SttEncodingSchema),
    models: z.array(SttModelInfoSchema).optional(),
});

export const TtsVoiceInfoSchema = z.object({
    id: z.string(),
    name: z.string(),
    language: z.string().optional(),
});

export const TtsEngineInfoSchema = z.object({
    ...VoiceEngineBaseShape,
    formats: z.array(TtsFormatSchema),
    voices: z.array(TtsVoiceInfoSchema),
});

export const VoiceLimitsSchema = z.object({
    maxUtteranceSeconds: z.number(),
    maxBytesPerSecond: z.number(),
    idleTimeoutMs: z.number(),
    maxTtsChars: z.number(),
    audioFrameVersion: z.number(),
    audioHeaderBytes: z.number(),
});

export const VoiceCapabilitiesResponseMessageSchema = z.object({
    type: z.literal("voice_capabilities_response"),
    id: z.string(),
    requestId: z.string(),
    stt: z.object({ enabled: z.boolean(), default: z.string().nullable(), engines: z.array(SttEngineInfoSchema) }).optional(),
    tts: z.object({ enabled: z.boolean(), default: z.string().nullable(), engines: z.array(TtsEngineInfoSchema) }).optional(),
    limits: VoiceLimitsSchema,
});

export const ErrorMessageSchema = z.object({
    type: z.literal("error"),
    id: z.string(),
    code: z.string(),
    message: z.string(),
    requestId: z.string().optional(),
    retryAfterMs: z.number().optional(),
});

export const PongMessageSchema = z.object({
    type: z.literal("pong"),
    id: z.string(),
    timestamp: z.number(),
    serverTime: z.number(),
});

export const ConfigResponseMessageSchema = z.object({
    type: z.literal("config_response"),
    id: z.string(),
    key: z.string(),
    value: z.unknown(),
});

export const GoogleAccountStatusMessageSchema = z.object({
    type: z.literal("google_account_status"),
    connected: z.boolean(),
});

export const SubagentEventMessageSchema = z.object({
    type: z.literal("subagent_event"),
    id: z.string(),
    v: z.number(),
    event: z.enum(["queued", "started", "progress", "tool_call", "tool_result", "completed", "failed", "cancelled", "timeout"]),
    runId: z.string(),
    parentRunId: z.string().optional(),
    agent: z.string(),
    mode: z.enum(["sync", "background"]),
    depth: z.number(),
    status: SubagentStatusSchema,
    model: z.string().optional(),
    delta: z.string().optional(),
    tool: z.string().optional(),
    success: z.boolean().optional(),
    step: z.number().optional(),
    error: z.string().optional(),
    result: z.string().optional(),
    usage: z.object({ promptTokens: z.number(), completionTokens: z.number() }).optional(),
    durationMs: z.number().optional(),
    tainted: z.boolean().optional(),
    timestamp: z.number(),
});

export const SubagentRunSummarySchema = z.object({
    runId: z.string(),
    parentRunId: z.string().optional(),
    agent: z.string(),
    status: SubagentStatusSchema,
    mode: z.enum(["sync", "background"]),
    model: z.string().optional(),
    task: z.string(),
    result: z.string().optional(),
    error: z.string().optional(),
    createdAt: z.number(),
    startedAt: z.number().optional(),
    finishedAt: z.number().optional(),
    usage: z.object({ promptTokens: z.number(), completionTokens: z.number() }),
});

export const SubagentListResponseMessageSchema = z.object({
    type: z.literal("subagent_list_response"),
    id: z.string(),
    requestId: z.string(),
    runs: z.array(SubagentRunSummarySchema),
});

export const ProviderHealthStateSchema = z.enum(["ok", "down", "disabled", "unknown"]);

export const ProviderInfoSchema = z.object({
    id: z.string(),
    type: z.enum(["anthropic", "openai", "openai-compatible", "claude-cli"]),
    enabled: z.boolean(),
    isDefault: z.boolean(),
    keyConfigured: z.boolean(),
    endpoint: z.string().optional(),
    health: z.object({
        state: ProviderHealthStateSchema,
        latencyMs: z.number().optional(),
        modelCount: z.number().optional(),
        error: z.string().optional(),
        detail: z.string().optional(),
        checkedAt: z.number().optional(),
    }),
});

export const ModelInfoSchema = z.object({
    ref: z.string(),
    provider: z.string(),
    model: z.string(),
    displayName: z.string(),
    alias: z.string().optional(),
    contextWindow: z.number().optional(),
    capabilities: z.array(z.string()).optional(),
    kind: z.enum(["chat", "embedding", "other"]),
    source: z.enum(["configured", "discovered"]),
});

export const RoleAssignmentsSchema = z.object({
    fast: z.string(),
    deep: z.string(),
    embedding: z.string().optional(),
    subagent: z.string().optional(),
});

export const ModelsProvidersResponseMessageSchema = z.object({
    type: z.literal("models_providers_response"),
    id: z.string(),
    requestId: z.string(),
    providers: z.array(ProviderInfoSchema),
});

export const ModelsListResponseMessageSchema = z.object({
    type: z.literal("models_list_response"),
    id: z.string(),
    requestId: z.string(),
    models: z.array(ModelInfoSchema),
    refreshed: z.boolean(),
    errors: z.array(z.object({ provider: z.string(), error: z.string() })).optional(),
});

export const ModelsRolesResponseMessageSchema = z.object({
    type: z.literal("models_roles_response"),
    id: z.string(),
    requestId: z.string(),
    roles: RoleAssignmentsSchema,
    canEdit: z.boolean(),
});

export const ModelSelectResponseMessageSchema = z.object({
    type: z.literal("model_select_response"),
    id: z.string(),
    requestId: z.string(),
    ok: z.boolean(),
    sessionId: z.string().optional(),
    model: z.string().optional(),
    error: z.string().optional(),
});

export const ModelsSetRoleResponseMessageSchema = z.object({
    type: z.literal("models_set_role_response"),
    id: z.string(),
    requestId: z.string(),
    ok: z.boolean(),
    roles: RoleAssignmentsSchema.optional(),
    restartRequired: z.boolean(),
    error: z.string().optional(),
    code: z.string().optional(),
});

export const SessionSummarySchema = z.object({
    sessionId: z.string(),
    title: z.string(),
    createdAt: z.number(),
    updatedAt: z.number(),
    messageCount: z.number(),
    preview: z.string(),
    model: z.string().optional(),
});

export const HistoryToolCallSchema = z.object({
    id: z.string().optional(),
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()),
});

export const HistoryImageSchema = z.object({
    ref: z.string(),
    name: z.string(),
    mime: z.string(),
});

export const HistoryMessageSchema = z.object({
    seq: z.number(),
    role: z.enum(["user", "assistant", "tool"]),
    content: z.string(),
    createdAt: z.number(),
    model: z.string().optional(),
    toolName: z.string().optional(),
    toolCallId: z.string().optional(),
    toolCalls: z.array(HistoryToolCallSchema).optional(),
    imageRef: z.string().optional(),
    images: z.array(HistoryImageSchema).optional(),
});

export const SessionsListResultMessageSchema = z.object({
    type: z.literal("sessions_list_result"),
    id: z.string(),
    requestId: z.string(),
    sessions: z.array(SessionSummarySchema),
    nextCursor: z.string().optional(),
});

export const HistoryResultMessageSchema = z.object({
    type: z.literal("history_result"),
    id: z.string(),
    requestId: z.string(),
    sessionId: z.string(),
    messages: z.array(HistoryMessageSchema),
    nextCursor: z.string().optional(),
    model: z.string().optional(),
});

export const SessionRenameResultMessageSchema = z.object({
    type: z.literal("session_rename_result"),
    id: z.string(),
    requestId: z.string(),
    sessionId: z.string(),
    title: z.string(),
});

export const SessionDeleteResultMessageSchema = z.object({
    type: z.literal("session_delete_result"),
    id: z.string(),
    requestId: z.string(),
    sessionId: z.string(),
    deleted: z.literal(true),
});

export const DataStatsSchema = z.object({
    dbSizeBytes: z.number().nullable(),
    memories: z.object({
        total: z.number(),
        trusted: z.number(),
        untrusted: z.number(),
        pinned: z.number(),
        embedded: z.number(),
    }),
    conversations: z.object({ conversations: z.number(), messages: z.number(), compactions: z.number() }),
    tasks: z.number(),
    events: z.number(),
    subagentRuns: z.number(),
});

export const DataStatsResponseMessageSchema = z.object({
    type: z.literal("data_stats_response"),
    id: z.string(),
    requestId: z.string(),
    stats: DataStatsSchema,
});

export const MemoryItemSchema = z.object({
    id: z.string(),
    content: z.string(),
    type: z.enum(["fact", "note"]),
    source: z.string().nullable(),
    untrusted: z.boolean(),
    pinned: z.boolean(),
    tags: z.array(z.string()),
    createdAt: z.number(),
    updatedAt: z.number(),
});

export const MemoriesListResponseMessageSchema = z.object({
    type: z.literal("memories_list_response"),
    id: z.string(),
    requestId: z.string(),
    memories: z.array(MemoryItemSchema),
    hasMore: z.boolean(),
});

export const MemoryDeleteResponseMessageSchema = z.object({
    type: z.literal("memory_delete_response"),
    id: z.string(),
    requestId: z.string(),
    memoryId: z.string(),
    deleted: z.boolean(),
});

export const AgendaTaskSchema = z.object({
    id: z.string(),
    instructions: z.string(),
    dueAt: z.number(),
    recurringEveryMs: z.number().nullable(),
    status: z.enum(["pending", "failed"]),
    lastError: z.string().nullable(),
});

export const AgendaEventSchema = z.object({
    id: z.string(),
    title: z.string(),
    location: z.string().nullable(),
    startAt: z.number(),
    endAt: z.number().nullable(),
});

export const AgendaResponseMessageSchema = z.object({
    type: z.literal("agenda_response"),
    id: z.string(),
    requestId: z.string(),
    tasks: z.array(AgendaTaskSchema),
    events: z.array(AgendaEventSchema),
});

export const WeatherResponseMessageSchema = z.object({
    type: z.literal("weather_response"),
    id: z.string(),
    requestId: z.string(),
    location: z.string(),
    tempC: z.number(),
    feelsLikeC: z.number(),
    humidityPercent: z.number(),
    windKmph: z.number(),
    description: z.string(),
});

export const SessionUpdatedMessageSchema = z.object({
    type: z.literal("session_updated"),
    id: z.string(),
    sessionId: z.string(),
    title: z.string(),
    updatedAt: z.number(),
    messageCount: z.number(),
});

export const SessionDeletedMessageSchema = z.object({
    type: z.literal("session_deleted"),
    id: z.string(),
    sessionId: z.string(),
});

export const ProactiveEntrySchema = z.object({
    id: z.string(),
    taskId: z.string().optional(),
    title: z.string(),
    firedAt: z.number(),
    status: z.enum(["ok", "failed"]),
    content: z.string(),
});

export const ProactivePendingMessageSchema = z.object({
    type: z.literal("proactive_pending"),
    id: z.string(),
    messages: z.array(ProactiveEntrySchema),
});

export const ProactiveMessageSchema = z.object({
    type: z.literal("proactive_message"),
    id: z.string(),
    requestId: z.string().optional(),
    message: ProactiveEntrySchema,
});

export const VoiceLatencyMessageSchema = z.object({
    type: z.literal("latency"),
    id: z.string(),
    requestId: z.string(),
    sttFinalMs: z.number().nonnegative().optional(),
    chatStartMs: z.number().nonnegative().optional(),
    firstTokenMs: z.number().nonnegative().optional(),
    firstChunkMs: z.number().nonnegative().optional(),
    firstAudioMs: z.number().nonnegative().optional(),
    contentAudioMs: z.number().nonnegative().optional(),
    totalMs: z.number().nonnegative().optional(),
    model: z.string().optional(),
    engine: z.string().optional(),
    filler: z.boolean().optional(),
});

export const AlertStateSchema = z.enum(["pending", "delivered", "acked", "snoozed", "expired", "expired_unacked", "suppressed", "resolved"]);

export const AlertActionSchema = z.enum(["ack", "snooze", "open"]);

export const AlertRouteSchema = z.object({
    speak: z.boolean(),
    overlay: z.boolean(),
    fullScreen: z.boolean(),
});

export const AlertPayloadSchema = z.object({
    id: z.string(),
    alertKey: z.string(),
    urgency: z.number().int().min(0).max(3),
    title: z.string(),
    body: z.string(),
    spoken: z.string().optional(),
    watcherId: z.string().optional(),
    eventCount: z.number().int().min(1),
    createdAt: z.number(),
    updatedAt: z.number().optional(),
    expiresAt: z.number().optional(),
    state: AlertStateSchema,
    critical: z.boolean().optional(),
    requireAck: z.boolean(),
    ackToken: z.string().optional(),
    suggestions: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
    actions: z.array(AlertActionSchema),
    route: AlertRouteSchema,
});

export const AlertMessageSchema = AlertPayloadSchema.extend({
    type: z.literal("alert"),
    step: z.number().int().min(0).optional(),
});

export const AlertUpdateMessageSchema = z.object({
    type: z.literal("alert_update"),
    id: z.string(),
    state: AlertStateSchema,
    action: z.enum(["ack", "snooze", "dismiss", "open", "resolved", "expired", "escalated", "updated"]).optional(),
    deviceId: z.string().optional(),
    urgency: z.number().int().min(0).max(3).optional(),
    title: z.string().optional(),
    body: z.string().optional(),
    eventCount: z.number().int().min(1).optional(),
    snoozedUntil: z.number().optional(),
});

export const AlertPendingMessageSchema = z.object({
    type: z.literal("alert_pending"),
    id: z.string(),
    alerts: z.array(AlertPayloadSchema),
});

export const DigestItemSchema = z.object({
    id: z.string(),
    title: z.string(),
    urgency: z.number().int().min(0).max(3),
    createdAt: z.number(),
    state: AlertStateSchema,
});

export const DigestMessageSchema = z.object({
    type: z.literal("digest"),
    id: z.string(),
    generatedAt: z.number(),
    since: z.number(),
    held: z.array(DigestItemSchema),
    expiredUnacked: z.array(DigestItemSchema),
    lowPriority: z.array(DigestItemSchema),
    watchers: z.object({
        total: z.number().int(),
        enabled: z.number().int(),
        failing: z.array(z.object({ name: z.string(), error: z.string() })),
        events: z.record(z.string(), z.number()),
        alerts: z.number().int(),
    }),
    suggestions: z.array(z.object({ alertId: z.string(), alertTitle: z.string(), suggestionId: z.string(), label: z.string() })),
    summary: z.string().optional(),
    text: z.string(),
});

export const ControlSessionSchema = z.object({
    id: z.string(),
    deviceId: z.string(),
    scopes: z.array(z.string()),
    maxRisk: z.enum(["R0", "R1", "R2", "R3"]),
    startedAt: z.number(),
    expiresAt: z.number(),
    startedBy: z.enum(["owner_turn", "suggestion", "cli", "ui"]),
});

export const ControlStateMessageSchema = z.object({
    type: z.literal("control_state"),
    id: z.string(),
    requestId: z.string().optional(),
    killedAll: z.boolean(),
    killedDevices: z.array(z.string()),
    sessions: z.array(ControlSessionSchema),
    error: z.string().optional(),
});

export const ControlRevokeMessageSchema = z.object({
    type: z.literal("control_revoke"),
    id: z.string(),
    requestId: z.string().optional(),
    deviceId: z.string().optional(),
    sessionId: z.string().optional(),
    kill: z.boolean(),
    reason: z.string(),
});

export const AuditSyncAckMessageSchema = z.object({
    type: z.literal("audit_sync_ack"),
    id: z.string(),
    requestId: z.string(),
    accepted: z.number().int(),
    lastSeq: z.number().int(),
    rejected: z.string().optional(),
});

export const ServerMessageSchema = z.discriminatedUnion("type", [
    ConnectedMessageSchema,
    TokenMessageSchema,
    StreamEndMessageSchema,
    StatusMessageSchema,
    ToolCallMessageSchema,
    ToolResultMessageSchema,
    VoiceResponseMessageSchema,
    SttPartialMessageSchema,
    SttFinalMessageSchema,
    TtsStartMessageSchema,
    TtsEndMessageSchema,
    VoiceCapabilitiesResponseMessageSchema,
    ErrorMessageSchema,
    PongMessageSchema,
    ConfigResponseMessageSchema,
    GoogleAccountStatusMessageSchema,
    SubagentEventMessageSchema,
    SubagentListResponseMessageSchema,
    ModelsProvidersResponseMessageSchema,
    ModelsListResponseMessageSchema,
    ModelsRolesResponseMessageSchema,
    ModelSelectResponseMessageSchema,
    ModelsSetRoleResponseMessageSchema,
    SessionsListResultMessageSchema,
    HistoryResultMessageSchema,
    SessionRenameResultMessageSchema,
    SessionDeleteResultMessageSchema,
    SessionUpdatedMessageSchema,
    SessionDeletedMessageSchema,
    DataStatsResponseMessageSchema,
    MemoriesListResponseMessageSchema,
    MemoryDeleteResponseMessageSchema,
    AgendaResponseMessageSchema,
    WeatherResponseMessageSchema,
    ProactivePendingMessageSchema,
    ProactiveMessageSchema,
    VoiceLatencyMessageSchema,
    AlertMessageSchema,
    AlertUpdateMessageSchema,
    AlertPendingMessageSchema,
    DigestMessageSchema,
    ControlStateMessageSchema,
    ControlRevokeMessageSchema,
    AuditSyncAckMessageSchema,
]);
