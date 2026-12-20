export const WS_PATH = "/ws";

export const WS_SUBPROTOCOL = "jarvis.v1";
export const WS_BEARER_SUBPROTOCOL_PREFIX = "jarvis.bearer.";

export const CLOSE_CODES = {
    MISSING_KEY: 4001,
    TOO_MANY_ATTEMPTS: 4002,
    FORBIDDEN: 4003,
    RATE_LIMITED: 4008,
} as const;

export type CloseCode = typeof CLOSE_CODES[keyof typeof CLOSE_CODES];

export const ERROR_CODES = [
    "PARSE_ERROR",
    "VALIDATION_ERROR",
    "INVALID_BINARY",
    "UNKNOWN_TYPE",
    "HANDLER_ERROR",
    "PERMISSION_DENIED",
    "AI_ERROR",
    "VOICE_ERROR",
    "TTS_UNAVAILABLE",
    "DEVICE_ID_CONFLICT",
    "UNKNOWN_CONFIG",
    "INVALID_VALUE",
    "DUPLICATE_REQUEST",
    "CONVERSATION_BUSY",
    "CONVERSATION_NOT_FOUND",
    "MAX_TOOL_TURNS",
    "STREAM_ERROR",
    "STREAM_TIMEOUT",
    "GENERATE_ERROR",
    "PROACTIVE_FAILED",
    "UNKNOWN_MODEL",
    "MODEL_NO_VISION",
    "ATTACHMENT_TOO_LARGE",
    "ATTACHMENT_UNSUPPORTED",
    "ATTACHMENT_NOT_FOUND",
    "RATE_LIMITED",
    "TOO_MANY_TURNS",
] as const;

export type ErrorCode = typeof ERROR_CODES[number];
