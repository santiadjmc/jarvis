import { z } from "zod";

export const SubagentStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled", "timeout"]);

export const ModelRoleSchema = z.enum(["fast", "deep", "embedding", "subagent"]);

export const SttEncodingSchema = z.enum(["pcm_s16le", "opus"]);

export const TtsFormatSchema = z.enum(["pcm_s16le", "opus", "mp3"]);

export const SpeechOptionsSchema = z.object({
    voice: z.string().min(1).max(200).optional(),
    engine: z.string().min(1).max(40).optional(),
    language: z.string().min(2).max(16).optional(),
    format: TtsFormatSchema.optional(),
    sampleRate: z.number().int().min(8000).max(48000).optional(),
});

export const MAX_CHAT_ATTACHMENTS = 8;

export const AttachmentSchema = z.object({
    name: z.string().min(1).max(255),
    mime: z.string().min(1).max(127),
    data: z.string().min(1).optional(),
    ref: z.string().min(1).max(128).optional(),
}).refine(a => (a.data === undefined) !== (a.ref === undefined), { message: "an attachment needs exactly one of data or ref" });

export const ChatMessageSchema = z.object({
    type: z.literal("chat"),
    id: z.string().uuid(),
    content: z.string().max(32000).default(""),
    sessionId: z.string().optional(),
    model: z.string().optional(),
    systemPrompt: z.string().max(8000).optional(),
    tier: z.enum(["auto", "fast", "deep"]).optional(),
    thinking: z.boolean().optional(),
    language: z.string().min(2).max(16).optional(),
    attachments: z.array(AttachmentSchema).max(MAX_CHAT_ATTACHMENTS).optional(),
    stream: z.boolean().optional().default(true),
    voice: z.boolean().optional().default(false),
    speak: z.boolean().optional(),
    speech: SpeechOptionsSchema.optional(),
    latency: z.boolean().optional(),
    timestamp: z.number(),
}).refine(m => m.content.length > 0 || (m.attachments?.length ?? 0) > 0, { message: "content is required unless the message has attachments", path: ["content"] });

export const SttStartMessageSchema = z.object({
    type: z.literal("stt_start"),
    id: z.string().uuid(),
    requestId: z.string().uuid(),
    sampleRate: z.number().int().min(8000).max(48000),
    encoding: SttEncodingSchema,
    language: z.string().min(2).max(16).optional(),
    engine: z.string().min(1).max(40).optional(),
    autoSend: z.boolean().optional(),
    sessionId: z.string().min(1).max(200).optional(),
    speak: z.boolean().optional(),
    speech: SpeechOptionsSchema.optional(),
    latency: z.boolean().optional(),
});

export const SttStopMessageSchema = z.object({
    type: z.literal("stt_stop"),
    id: z.string().uuid(),
    requestId: z.string().uuid(),
});

export const SttCancelMessageSchema = z.object({
    type: z.literal("stt_cancel"),
    id: z.string().uuid(),
    requestId: z.string().uuid(),
});

export const TtsRequestMessageSchema = z.object({
    type: z.literal("tts_request"),
    id: z.string().uuid(),
    requestId: z.string().uuid(),
    text: z.string().min(1).max(4000),
    voice: z.string().min(1).max(200).optional(),
    engine: z.string().min(1).max(40).optional(),
    language: z.string().min(2).max(16).optional(),
    format: TtsFormatSchema,
    sampleRate: z.number().int().min(8000).max(48000).optional(),
});

export const TtsCancelMessageSchema = z.object({
    type: z.literal("tts_cancel"),
    id: z.string().uuid(),
    requestId: z.string().uuid(),
    playedMs: z.number().int().min(0).max(3_600_000).optional(),
});

export const VoiceCapabilitiesMessageSchema = z.object({
    type: z.literal("voice_capabilities"),
    id: z.string().uuid(),
});

export const ToolResponseMessageSchema = z.object({
    type: z.literal("tool_response"),
    id: z.string().uuid(),
    requestId: z.string(),
    callId: z.string(),
    action: z.enum(["approve", "deny"]),
    data: z.unknown().optional(),
});

export const DeviceHelloMessageSchema = z.object({
    type: z.literal("device_hello"),
    id: z.string().uuid(),
    deviceId: z.string().min(1).max(128),
    deviceName: z.string().max(80).optional(),
    deviceType: z.string().max(32).optional(),
    capabilities: z.array(z.string().max(64)).max(64).optional(),
    features: z.array(z.string().max(32)).max(16).optional(),
});

export const ToolExecuteResultMessageSchema = z.object({
    type: z.literal("tool_execute_result"),
    id: z.string().uuid(),
    requestId: z.string(),
    callId: z.string(),
    success: z.boolean(),
    data: z.unknown().optional(),
    error: z.string().max(4000).optional(),
    executionTimeMs: z.number().nonnegative().optional(),
});

export const SpeakMessageSchema = z.object({
    type: z.literal("speak"),
    id: z.string().uuid(),
    text: z.string().min(1).max(4000),
    timestamp: z.number().optional(),
});

export const CancelMessageSchema = z.object({
    type: z.literal("cancel"),
    id: z.string().uuid(),
    requestId: z.string(),
});

export const SubagentCancelMessageSchema = z.object({
    type: z.literal("subagent_cancel"),
    id: z.string().uuid(),
    runId: z.string().min(1).max(100),
});

export const SubagentListMessageSchema = z.object({
    type: z.literal("subagent_list"),
    id: z.string().uuid(),
    status: SubagentStatusSchema.optional(),
    limit: z.number().int().min(1).max(200).optional(),
});

export const ModelsProvidersMessageSchema = z.object({
    type: z.literal("models_providers"),
    id: z.string().uuid(),
    refresh: z.boolean().optional(),
});

export const ModelsListMessageSchema = z.object({
    type: z.literal("models_list"),
    id: z.string().uuid(),
    provider: z.string().min(1).max(64).optional(),
    refresh: z.boolean().optional(),
});

export const ModelsRolesMessageSchema = z.object({
    type: z.literal("models_roles"),
    id: z.string().uuid(),
});

export const ModelSelectMessageSchema = z.object({
    type: z.literal("model_select"),
    id: z.string().uuid(),
    sessionId: z.string().max(200).optional(),
    model: z.string().max(300).nullable().optional(),
});

export const ModelsSetRoleMessageSchema = z.object({
    type: z.literal("models_set_role"),
    id: z.string().uuid(),
    role: ModelRoleSchema,
    model: z.string().min(1).max(300).nullable(),
});

export const PingMessageSchema = z.object({
    type: z.literal("ping"),
    id: z.string().uuid(),
    timestamp: z.number(),
});

export const ConfigMessageSchema = z.object({
    type: z.literal("config"),
    id: z.string().uuid(),
    action: z.enum(["get", "set"]),
    key: z.string(),
    value: z.unknown().optional(),
});

export const SessionsListMessageSchema = z.object({
    type: z.literal("sessions_list"),
    id: z.string().uuid(),
    before: z.string().min(1).max(300).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    query: z.string().max(200).optional(),
});

export const HistoryGetMessageSchema = z.object({
    type: z.literal("history_get"),
    id: z.string().uuid(),
    sessionId: z.string().min(1).max(200),
    before: z.string().min(1).max(32).optional(),
    limit: z.number().int().min(1).max(200).optional(),
});

export const SessionRenameMessageSchema = z.object({
    type: z.literal("session_rename"),
    id: z.string().uuid(),
    sessionId: z.string().min(1).max(200),
    title: z.string().trim().min(1).max(120),
});

export const SessionDeleteMessageSchema = z.object({
    type: z.literal("session_delete"),
    id: z.string().uuid(),
    sessionId: z.string().min(1).max(200),
});

export const ProactiveAckMessageSchema = z.object({
    type: z.literal("proactive_ack"),
    id: z.string().uuid(),
    ids: z.array(z.string().min(1).max(100)).min(1).max(100),
});

export const DataStatsMessageSchema = z.object({
    type: z.literal("data_stats"),
    id: z.string().uuid(),
});

export const MemoriesListMessageSchema = z.object({
    type: z.literal("memories_list"),
    id: z.string().uuid(),
    query: z.string().trim().min(1).max(200).optional(),
    pinnedOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).max(1_000_000).optional(),
});

export const MemoryDeleteMessageSchema = z.object({
    type: z.literal("memory_delete"),
    id: z.string().uuid(),
    memoryId: z.string().min(1).max(200),
});

export const AgendaGetMessageSchema = z.object({
    type: z.literal("agenda_get"),
    id: z.string().uuid(),
    horizonHours: z.number().int().min(1).max(24 * 31).optional(),
});

export const WeatherGetMessageSchema = z.object({
    type: z.literal("weather_get"),
    id: z.string().uuid(),
    location: z.string().trim().max(100).optional(),
});

export const BargeInMessageSchema = z.object({
    type: z.literal("barge_in"),
    id: z.string().uuid(),
    requestId: z.string().min(1).max(100),
    playedMs: z.number().int().min(0).max(3_600_000).optional(),
});

export const AlertAckActionSchema = z.enum(["ack", "snooze", "dismiss", "open"]);

export const AlertAckMessageSchema = z.object({
    type: z.literal("alert_ack"),
    id: z.string().uuid(),
    ids: z.array(z.string().min(1).max(100)).min(1).max(50),
    action: AlertAckActionSchema,
    snoozeMs: z.number().int().min(60_000).max(7 * 24 * 60 * 60 * 1000).optional(),
    suggestionId: z.string().min(1).max(40).optional(),
    ackToken: z.string().min(1).max(100).optional(),
});

export const DevicePushTokenMessageSchema = z.object({
    type: z.literal("device_push_token"),
    id: z.string().uuid(),
    token: z.string().min(1).max(4096),
    provider: z.literal("fcm").default("fcm"),
});

export const DigestRequestMessageSchema = z.object({
    type: z.literal("digest_request"),
    id: z.string().uuid(),
});

export const AlertShownMessageSchema = z.object({
    type: z.literal("alert_shown"),
    id: z.string().uuid(),
    alertId: z.string().min(1).max(100),
});

export const DevicePresenceStateSchema = z.enum(["active", "idle", "locked", "background"]);

export const DevicePresenceMessageSchema = z.object({
    type: z.literal("device_presence"),
    id: z.string().uuid(),
    state: DevicePresenceStateSchema,
    focused: z.boolean(),
    idleMs: z.number().int().min(0).max(30 * 24 * 60 * 60 * 1000),
    dnd: z.boolean(),
    screenOn: z.boolean().optional(),
    charging: z.boolean().optional(),
    battery: z.number().min(0).max(100).optional(),
});

export const ControlRiskSchema = z.enum(["R0", "R1", "R2", "R3"]);

export const ControlCommandMessageSchema = z.object({
    type: z.literal("control_command"),
    id: z.string().uuid(),
    action: z.enum(["status", "start", "stop", "off", "on"]),
    deviceId: z.string().min(1).max(128).optional(),
    sessionId: z.string().min(1).max(64).optional(),
    scopes: z.array(z.string().min(1).max(64)).max(32).optional(),
    maxRisk: ControlRiskSchema.optional(),
    ttlMs: z.number().int().min(30_000).max(8 * 60 * 60 * 1000).optional(),
    ref: z.string().max(120).optional(),
});

export const DeviceControlStateMessageSchema = z.object({
    type: z.literal("device_control_state"),
    id: z.string().uuid(),
    killed: z.boolean(),
    source: z.enum(["hotkey", "tray", "ui", "notification", "remote", "resume", "startup"]).default("ui"),
});

export const AuditEntrySchema = z.object({
    seq: z.number().int().min(0),
    ts: z.number().int().min(0),
    deviceId: z.string().min(1).max(128),
    sessionId: z.string().max(64),
    tool: z.string().min(1).max(80),
    risk: z.string().max(8),
    outcome: z.enum(["ok", "error", "denied", "killed"]),
    durationMs: z.number().int().min(0),
    args: z.string().max(2000),
    summary: z.string().max(2000),
    prevHash: z.string().length(64),
    hash: z.string().length(64),
});

export const AuditSyncMessageSchema = z.object({
    type: z.literal("audit_sync"),
    id: z.string().uuid(),
    entries: z.array(AuditEntrySchema).max(200),
});

export const NotificationActionMessageSchema = z.object({
    type: z.literal("notification_action"),
    id: z.string().uuid(),
    ref: z.string().min(1).max(64),
    event: z.enum(["invoked", "closed"]),
    action: z.string().max(64).nullable().optional(),
    reason: z.number().int().min(0).max(10).nullable().optional(),
    title: z.string().max(200).optional(),
});

export const ClientMessageSchema = z.discriminatedUnion("type", [
    ChatMessageSchema,
    SttStartMessageSchema,
    SttStopMessageSchema,
    SttCancelMessageSchema,
    TtsRequestMessageSchema,
    TtsCancelMessageSchema,
    VoiceCapabilitiesMessageSchema,
    ToolResponseMessageSchema,
    DeviceHelloMessageSchema,
    ToolExecuteResultMessageSchema,
    SpeakMessageSchema,
    CancelMessageSchema,
    SubagentCancelMessageSchema,
    SubagentListMessageSchema,
    ModelsProvidersMessageSchema,
    ModelsListMessageSchema,
    ModelsRolesMessageSchema,
    ModelSelectMessageSchema,
    ModelsSetRoleMessageSchema,
    PingMessageSchema,
    ConfigMessageSchema,
    SessionsListMessageSchema,
    HistoryGetMessageSchema,
    SessionRenameMessageSchema,
    SessionDeleteMessageSchema,
    ProactiveAckMessageSchema,
    DataStatsMessageSchema,
    MemoriesListMessageSchema,
    MemoryDeleteMessageSchema,
    AgendaGetMessageSchema,
    WeatherGetMessageSchema,
    BargeInMessageSchema,
    AlertAckMessageSchema,
    AlertShownMessageSchema,
    DevicePushTokenMessageSchema,
    DigestRequestMessageSchema,
    DevicePresenceMessageSchema,
    ControlCommandMessageSchema,
    DeviceControlStateMessageSchema,
    AuditSyncMessageSchema,
    NotificationActionMessageSchema,
]);
