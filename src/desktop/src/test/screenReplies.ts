import { defaultReplies } from "./harness";

export interface ScreenFixtures {
  autoApprove?: boolean;
  autonomy?: "ask" | "on" | "full";
  canEdit?: boolean;
  tasks?: Array<Record<string, unknown>>;
  events?: Array<Record<string, unknown>>;
  runs?: Array<Record<string, unknown>>;
  memories?: Array<Record<string, unknown>>;
  sessions?: Array<Record<string, unknown>>;
  history?: Record<string, Array<Record<string, unknown>>>;
  unsupported?: boolean;
  forbidden?: boolean;
  deleted?: boolean;
  googlePath?: string;
  telegram?: Record<string, unknown>;
}

export const PROVIDERS = [
  {
    id: "fake",
    type: "openai-compatible",
    enabled: true,
    isDefault: true,
    keyConfigured: true,
    endpoint: "http://127.0.0.1:1234/v1",
    health: { state: "ok", latencyMs: 12, modelCount: 3 },
  },
  {
    id: "cloud",
    type: "anthropic",
    enabled: true,
    isDefault: false,
    keyConfigured: false,
    health: { state: "down", error: "connection refused" },
  },
];

export function screenReplies(fixtures: ScreenFixtures = {}) {
  return (frame: Record<string, unknown>): Array<Record<string, unknown>> | undefined => {
    const requestId = frame.id;
    const failure = (code: string, message = code) => [
      { type: "error", id: "err", code, message, requestId },
    ];
    const dataTypes = ["data_stats", "memories_list", "memory_delete"];
    if (
      fixtures.unsupported &&
      (dataTypes.includes(String(frame.type)) || frame.type === "agenda_get")
    ) {
      return failure("UNKNOWN_TYPE");
    }
    if (fixtures.forbidden && dataTypes.includes(String(frame.type))) {
      return failure("PERMISSION_DENIED");
    }
    switch (frame.type) {
      case "models_roles":
        return [
          {
            type: "models_roles_response",
            id: "r",
            requestId,
            roles: { fast: "fake/fake-fast", deep: "fake/thinker" },
            canEdit: fixtures.canEdit ?? false,
          },
        ];
      case "models_providers":
        return [{ type: "models_providers_response", id: "p", requestId, providers: PROVIDERS }];
      case "models_set_role":
        return [
          {
            type: "models_set_role_response",
            id: "sr",
            requestId,
            ok: frame.model !== "fake/text-only" || frame.role !== "deep",
            roles: { fast: "fake/fake-fast", deep: String(frame.model ?? "fake/thinker") },
            restartRequired: frame.role === "embedding",
            error: "That model cannot be used for this role.",
          },
        ];
      case "config":
        if (frame.key === "autoApprove") {
          return [
            {
              type: "config_response",
              id: requestId,
              key: "autoApprove",
              value: frame.action === "set" ? frame.value : (fixtures.autoApprove ?? false),
            },
          ];
        }
        if (frame.key === "autonomy") {
          if (frame.action === "set") fixtures.autonomy = frame.value as "ask" | "on" | "full";
          return [
            {
              type: "config_response",
              id: requestId,
              key: "autonomy",
              value: fixtures.autonomy ?? "ask",
            },
          ];
        }
        if (frame.key === "telegram") {
          const current = fixtures.telegram ?? { tokenSet: true, enabled: true };
          const patch = frame.action === "set" ? (frame.value as Record<string, unknown>) : {};
          const fields = { ...patch };
          delete fields.action;
          fixtures.telegram = { ...current, ...fields };
          return [
            { type: "config_response", id: requestId, key: "telegram", value: fixtures.telegram },
          ];
        }
        if (frame.key === "googleConnectUrl") {
          return [
            {
              type: "config_response",
              id: requestId,
              key: "googleConnectUrl",
              value: fixtures.googlePath ?? "/oauth/google/start?token=one-time",
            },
          ];
        }
        return undefined;
      case "subagent_list":
        return [{ type: "subagent_list_response", id: "sl", requestId, runs: fixtures.runs ?? [] }];
      case "data_stats":
        return [
          {
            type: "data_stats_response",
            id: "ds",
            requestId,
            stats: {
              dbSizeBytes: 2_621_440,
              memories: { total: 12, trusted: 10, untrusted: 2, pinned: 3, embedded: 12 },
              conversations: { conversations: 7, messages: 42, compactions: 1 },
              tasks: 2,
              events: 1,
              subagentRuns: 4,
            },
          },
        ];
      case "memories_list": {
        const all = fixtures.memories ?? [];
        const query = typeof frame.query === "string" ? frame.query.toLowerCase() : "";
        const filtered = query
          ? all.filter((memory) => String(memory.content).toLowerCase().includes(query))
          : all;
        const offset = Number(frame.offset ?? 0);
        const limit = Number(frame.limit ?? 50);
        return [
          {
            type: "memories_list_response",
            id: "ml",
            requestId,
            memories: filtered.slice(offset, offset + limit),
            hasMore: filtered.length > offset + limit,
          },
        ];
      }
      case "memory_delete":
        return [
          {
            type: "memory_delete_response",
            id: "md",
            requestId,
            memoryId: frame.memoryId,
            deleted: fixtures.deleted ?? true,
          },
        ];
      case "agenda_get":
        return [
          {
            type: "agenda_response",
            id: "ag",
            requestId,
            tasks: fixtures.tasks ?? [],
            events: fixtures.events ?? [],
          },
        ];
      case "sessions_list": {
        const all = fixtures.sessions ?? [];
        const before = typeof frame.before === "string" ? Number(frame.before) : 0;
        const limit = Number(frame.limit ?? 30);
        const page = all.slice(before, before + limit);
        const next = before + limit < all.length ? String(before + limit) : undefined;
        return [
          {
            type: "sessions_list_result",
            id: "sx",
            requestId,
            sessions: page,
            ...(next ? { nextCursor: next } : {}),
          },
        ];
      }
      case "history_get": {
        const all = fixtures.history?.[String(frame.sessionId)] ?? [];
        return [
          {
            type: "history_result",
            id: "hx",
            requestId,
            sessionId: frame.sessionId,
            messages: all,
          },
        ];
      }
      case "session_delete":
        return [
          {
            type: "session_delete_result",
            id: "sd",
            requestId,
            sessionId: frame.sessionId,
            deleted: true,
          },
        ];
      case "voice_capabilities":
        return [
          {
            type: "voice_capabilities_response",
            id: "vc",
            requestId,
            tts: {
              enabled: true,
              default: "piper",
              engines: [
                {
                  id: "piper",
                  label: "Piper (local)",
                  kind: "local",
                  streaming: false,
                  available: true,
                  reason: "ready",
                  default: true,
                  languages: ["en"],
                  formats: ["pcm_s16le"],
                  voices: [],
                },
              ],
            },
            limits: {
              maxUtteranceSeconds: 60,
              maxBytesPerSecond: 192000,
              idleTimeoutMs: 10000,
              maxTtsChars: 4000,
              audioFrameVersion: 1,
              audioHeaderBytes: 21,
            },
          },
        ];
      case "speak":
        return [
          {
            type: "voice",
            id: "vo",
            requestId,
            seq: 0,
            final: true,
            audio: "UklGRg==",
            format: "wav",
          },
        ];
      default:
        return defaultReplies(frame);
    }
  };
}
