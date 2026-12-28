/**
 * Catalog of every setting in .env.example: type, default, grouping, secrecy and validation.
 * A test (cli.test.ts) asserts that every uncommented key in .env.example appears here, so
 * new settings can't silently go missing from `jarvis config` / `jarvis setup`.
 */
export type EnvType = "string" | "int" | "float" | "bool" | "enum" | "url" | "path" | "csv" | "secret";

export interface EnvSpec {
    key: string;
    group: string;
    type: EnvType;
    description: string;
    default?: string;
    options?: readonly string[];
    min?: number;
    max?: number;
    /** Never printed in full, input masked. */
    secret?: boolean;
    /** Value may be blank. */
    optional?: boolean;
}

const G = {
    server: "Server", auth: "Auth", ai: "AI backend (legacy single provider)", routing: "Routing & agent", tools: "Tools & safety",
    attachments: "Attachments & vision", ctx: "Context & memory", subagents: "Subagents", redis: "Redis", tts: "Text-to-speech", stt: "Speech-to-text", voice: "Voice conversation", google: "Google", awareness: "Awareness & alerts", email: "Email", telegram: "Telegram", pm: "Process manager", paths: "Paths",
} as const;

export const PLACEHOLDER_MASTER_KEY = "jvs_change_me_this_is_the_admin_key";

const b = (key: string, group: string, description: string, def: string): EnvSpec => ({ key, group, type: "bool", description, default: def });
const i = (key: string, group: string, description: string, def: string | undefined, min = 0, max?: number, optional = false): EnvSpec => ({ key, group, type: "int", description, default: def, min, max, optional });

export const ENV_SPECS: EnvSpec[] = [
    // Server
    i("PORT", G.server, "HTTP/WebSocket port", "3000", 1, 65535),
    { key: "HOST", group: G.server, type: "string", description: "Interface to bind (0.0.0.0 = all, 127.0.0.1 = this machine only)", default: "0.0.0.0" },
    b("TRUST_PROXY", G.server, "1 when behind a reverse proxy (nginx, Caddy...). TLS is terminated by that proxy; Jarvis itself serves plain HTTP", "0"),
    { key: "CORS_ORIGINS", group: G.server, type: "csv", description: "Extra browser origins allowed (comma-separated URLs)", optional: true },
    // Auth
    { key: "API_KEY_PREFIX", group: G.auth, type: "string", description: "Prefix for generated API keys", default: "jvs" },
    { key: "JARVIS_MASTER_KEY", group: G.auth, type: "secret", secret: true, description: "Admin API key; the key you enter in the app" },
    // AI legacy
    { key: "AI_BASE_URL", group: G.ai, type: "url", description: "OpenAI-compatible /v1 root (used only when jarvis.config.json doesn't exist)", default: "http://127.0.0.1:11434/v1" },
    { key: "AI_API_KEY", group: G.ai, type: "secret", secret: true, description: "Bearer token for AI_BASE_URL", default: "ollama" },
    { key: "AI_PROVIDER", group: G.ai, type: "enum", options: ["auto", "ollama", "openai"], description: "Provider flavor behind AI_BASE_URL", default: "auto" },
    { key: "AI_MODEL", group: G.ai, type: "string", description: "Fast model", default: "llama3.2" },
    { key: "AI_DEEP_MODEL", group: G.ai, type: "string", description: "Deep/reasoning model", default: "llama3.2" },
    { key: "AI_TIMEOUT", group: G.ai, type: "int", min: 1000, description: "Request timeout in ms", default: "120000" },
    { key: "OLLAMA_DEFAULT_MODEL", group: G.ai, type: "string", description: "Legacy alias of AI_MODEL", optional: true },
    { key: "OLLAMA_DEEP_MODEL", group: G.ai, type: "string", description: "Legacy alias of AI_DEEP_MODEL", optional: true },
    i("OLLAMA_TIMEOUT", G.ai, "Legacy alias of AI_TIMEOUT (ms)", undefined, 1, undefined, true),
    { key: "OLLAMA_BASE_URL", group: G.ai, type: "url", description: "Ollama native API root (embeddings)", default: "http://127.0.0.1:11434" },
    { key: "OLLAMA_EMBEDDING_MODEL", group: G.ai, type: "string", description: "Embedding model", default: "nomic-embed-text" },
    // Routing / agent
    { key: "JARVIS_ROUTING", group: G.routing, type: "enum", options: ["heuristic", "classifier", "fast", "deep", "auto", "always_fast", "always_deep"], description: "Fast/deep routing: heuristic (no extra model call), classifier (fast model decides, cached), fast or deep (always); auto = heuristic", default: "heuristic" },
    { key: "JARVIS_PERSONA_NAME", group: G.routing, type: "string", description: "Name the assistant uses for itself in its system prompt", default: "Jarvis" },
    { key: "JARVIS_USER_TITLE", group: G.routing, type: "string", description: "Honorific used when Jarvis replies in English, in the persona and in spoken fillers (blank = none for every language)", default: "sir", optional: true },
    { key: "JARVIS_USER_TITLE_ES", group: G.routing, type: "string", description: "Honorific used when Jarvis replies in Spanish", default: "señor", optional: true },
    { key: "JARVIS_USER_NAME", group: G.routing, type: "string", description: "Your name, used now and then for a personal touch (blank = never)", optional: true },
    { key: "JARVIS_TOOLS", group: G.routing, type: "csv", description: "'*' (all), names to allow, -name to exclude, or 'none'", default: "*" },
    { key: "JARVIS_DEVICE_TOOLS", group: G.routing, type: "csv", description: "Device tools: '*', names, or 'none'", default: "*" },
    i("JARVIS_MAX_TOOL_TURNS", G.routing, "Max LLM<->tool round-trips per response (blank/0 = unlimited)", undefined, 0, undefined, true),
    b("JARVIS_AUTO_APPROVE", G.routing, "1 auto-approves risky tools (shell, file writes) without asking", "0"),
    i("JARVIS_THINKING_BUDGET", G.routing, "Extended-thinking token budget for Claude models on deep turns (min 1024)", "8000", 1024),
    i("JARVIS_ATTACHMENT_MAX_BYTES", G.attachments, "Max size of one inline (base64) chat attachment in bytes", "5242880", 1),
    i("JARVIS_ATTACHMENT_MAX_TOTAL_BYTES", G.attachments, "Max total size of the inline attachments of one chat message in bytes", "15728640", 1),
    i("JARVIS_ATTACHMENT_MAX_TEXT_BYTES", G.attachments, "Max size of a text file inlined into a message in bytes", "262144", 1),
    i("JARVIS_ATTACHMENT_MAX_UPLOAD_BYTES", G.attachments, "Max size of one POST /api/attachments upload in bytes", "20971520", 1),
    i("JARVIS_ATTACHMENT_RETENTION_HOURS", G.attachments, "Hours before an unreferenced upload is deleted", "24", 1),
    i("JARVIS_IMAGE_CONTEXT_TURNS", G.attachments, "How many of the latest image-bearing messages are sent to the model as images; older ones become [image: name] placeholders", "2", 1),
    i("JARVIS_MAX_SUBAGENTS", G.subagents, "Max subagent runs executing at once (extra runs queue)", "3", 1),
    i("JARVIS_SUBAGENT_QUEUE_MAX", G.subagents, "Max subagent runs waiting for a slot before delegation is refused", "10", 0),
    i("JARVIS_SUBAGENT_TIMEOUT_MS", G.subagents, "Default wall-clock limit per subagent run in ms (an agent's timeoutMs overrides it)", "600000", 1000),
    i("JARVIS_SUBAGENT_MAX_DEPTH", G.subagents, "Max nesting of subagents that start subagents (only agents with canSpawn)", "2", 0),
    // Tools & safety
    { key: "JARVIS_SEARXNG_URL", group: G.tools, type: "url", description: "SearXNG instance for web_search (JSON format enabled)", default: "http://127.0.0.1:8080" },
    b("JARVIS_FETCH_ALLOW_PRIVATE", G.tools, "Let network tools reach private/loopback addresses (SSRF risk)", "0"),
    b("JARVIS_BROWSER_NO_SANDBOX", G.tools, "Run Chromium without its sandbox. Needed when Jarvis runs as root or where user namespaces are unavailable; logs a warning at startup. Prefer running as a non-root user", "0"),
    { key: "JARVIS_SHELL", group: G.tools, type: "enum", options: ["powershell", "cmd"], description: "Windows only: shell used by run_command (blank = PowerShell)", optional: true },
    { key: "JARVIS_FS_ROOTS", group: G.tools, type: "csv", description: "Roots the approval-free file tools may read (blank = defaults)", optional: true },
    i("JARVIS_STREAM_IDLE_TIMEOUT_MS", G.tools, "Abort a chat request after this many ms without progress", "180000", 1000),
    i("JARVIS_PROACTIVE_TIMEOUT_MS", G.tools, "Wall-clock limit for one scheduled task run in ms (model call and tool loop)", "120000", 1000),
    i("JARVIS_PROACTIVE_MAX_ATTEMPTS", G.tools, "Attempts for a failing scheduled task before it is marked failed", "3", 1),
    { key: "JARVIS_PROACTIVE_BACKOFF_MS", group: G.tools, type: "csv", description: "Delays in ms before each retry of a failing scheduled task", default: "60000,300000,900000" },
    i("JARVIS_PROACTIVE_RETENTION_DAYS", G.tools, "Days a scheduled-task result is kept for replay before it is dropped", "30", 1),
    i("JARVIS_PROACTIVE_CONCURRENCY", G.tools, "Scheduled tasks that may run at the same time", "2", 1),
    i("JARVIS_WS_RATE_PER_SEC", G.server, "Sustained WebSocket frames per second allowed per connection (0 = no limit)", "20", 0),
    i("JARVIS_WS_RATE_BURST", G.server, "WebSocket frames a connection may send in a burst", "60", 0),
    i("JARVIS_WS_MAX_TURNS", G.server, "Chat turns (running or queued) allowed at once per connection (0 = no limit)", "4", 0),
    i("JARVIS_CHAT_QUEUE_MAX", G.tools, "Extra chat messages that may queue per conversation", "5", 0),
    b("JARVIS_PROVENANCE_GUARDS", G.tools, "Prompt-injection guardrails for conversations that read external content", "1"),
    i("JARVIS_TAINTED_TASK_MAX", G.tools, "Max 'external' scheduled tasks from tainted conversations", "3", 0),
    i("JARVIS_TAINTED_TASK_MIN_INTERVAL_MIN", G.tools, "Min repeat interval (minutes) for those tasks", "60", 0),
    i("JARVIS_TAINTED_SUBAGENT_MAX", G.tools, "Max concurrent tainted subagents", "1", 0),
    { key: "JARVIS_TAINTED_RUN_TOOLS", group: G.tools, type: "csv", description: "Tools available to tainted runs", default: "get_time,calculate,convert_units,generate_uuid,list_events,list_scheduled_tasks,recall" },
    i("JARVIS_TAINTED_MAX_OUTBOUND_CHARS", G.tools, "Max URL/typed-text length in tainted outbound calls", "4096", 1),
    // Context & memory
    i("JARVIS_NUM_CTX", G.ctx, "Effective context window of the LLM backend (blank = unknown)", undefined, 256, undefined, true),
    { key: "JARVIS_COMPACT_THRESHOLD", group: G.ctx, type: "float", min: 0.05, max: 1, description: "Context fraction that triggers compaction", default: "0.55" },
    i("JARVIS_COMPACT_BATCH", G.ctx, "Min new messages between compactions", "10", 1),
    b("JARVIS_MEMORY_AUTOLOAD", G.ctx, "Auto-recall memories at the start of each run", "1"),
    i("JARVIS_MEMORY_TOP_K", G.ctx, "Memories recalled per run", "3", 0),
    { key: "JARVIS_MEMORY_MIN_SCORE", group: G.ctx, type: "float", min: 0, max: 1, description: "Minimum recall score", default: "0.4" },
    i("JARVIS_MEMORY_MAX", G.ctx, "Maximum stored memories; the oldest, least important unpinned ones are evicted", "2000", 1),
    { key: "JARVIS_MEMORY_DEDUPE_SIM", group: G.ctx, type: "float", min: 0.01, max: 1, description: "Embedding similarity at which a new memory is merged into an existing one", default: "0.93" },
    b("JARVIS_HISTORY_PERSIST", G.ctx, "Save chat history to the database (0 stops saving)", "1"),
    b("JARVIS_JSON_MIGRATION", G.ctx, "Import legacy JSON stores once on first start (0 skips it)", "1"),
    i("JARVIS_REEMBED_BATCH", G.ctx, "Memories re-embedded per batch when the embedding model changes", "16", 1, 256),
    i("JARVIS_REEMBED_DELAY_MS", G.ctx, "Pause between re-embed batches (ms)", "500", 0),
    { key: "JARVIS_LOG_DIR", group: G.paths, type: "path", description: "Log directory (blank = <data dir>/logs)", optional: true },
    i("JARVIS_LOG_RETENTION_DAYS", G.paths, "Days of rotated logs to keep", "14", 1),
    i("JARVIS_LOG_MAX_SIZE_MB", G.paths, "Max size of one log file before it rotates (MB)", "20", 1),
    b("JARVIS_LOG_CONSOLE", G.paths, "Print log lines to the console (the CLI turns this off)", "1"),
    i("JARVIS_HISTORY_RETENTION_DAYS", G.ctx, "Delete chat conversations not touched for this many days (0 = keep forever)", "0", 0),
    i("JARVIS_SUBAGENT_RETENTION_DAYS", G.subagents, "Delete finished subagent runs older than this many days (0 = keep forever)", "30", 0),
    // Redis
    { key: "REDIS_URL", group: G.redis, type: "url", description: "Redis URL (optional cache)", default: "redis://127.0.0.1:6379" },
    { key: "REDIS_HOST", group: G.redis, type: "string", description: "Redis host", default: "127.0.0.1" },
    i("REDIS_PORT", G.redis, "Redis port", "6379", 1, 65535),
    // TTS
    { key: "TTS_ENABLED", group: G.tts, type: "bool", description: "Enable server-side text-to-speech", default: "false" },
    { key: "TTS_ENGINE", group: G.tts, type: "enum", options: ["auto", "piper", "sherpa", "openai", "elevenlabs"], description: "Default TTS engine (auto = first available): piper and sherpa are local, openai covers any OpenAI-compatible /v1/audio/speech, elevenlabs needs a key", default: "auto" },
    { key: "TTS_VOICE", group: G.tts, type: "string", description: "Piper voice name", default: "en_US-ryan-high" },
    { key: "TTS_SPEED", group: G.tts, type: "float", min: 0.25, max: 4, description: "Speech speed", default: "1.0" },
    { key: "TTS_PIPER_BIN", group: G.tts, type: "path", description: "Path to the piper binary when not on PATH", optional: true },
    i("TTS_CACHE_MAX_AGE_DAYS", G.tts, "Delete cached speech older than this many days (0 = no age limit)", "30", 0),
    i("TTS_CACHE_MAX_MB", G.tts, "Maximum size of the speech cache in MB; oldest files go first (0 = no limit)", "200", 0),
    { key: "TTS_MODEL_DIR", group: G.tts, type: "path", description: "Directory containing <voice>.onnx models", optional: true },
    { key: "TTS_SHERPA_MODEL", group: G.tts, type: "string", description: "sherpa-onnx voice model: catalog name (see `jarvis voice models list`) or model directory. Every installed voice can be picked by language", default: "kokoro-int8-multi-lang-v1_0" },
    i("TTS_SHERPA_SPEAKER", G.tts, "Speaker id used by sherpa-onnx when no voice is chosen for a multi-speaker model", "0", 0),
    { key: "TTS_VOICE_EN", group: G.tts, type: "string", description: "Voice id used for English text (blank = first installed English voice)", optional: true },
    { key: "TTS_VOICE_ES", group: G.tts, type: "string", description: "Voice id used for Spanish text (blank = first installed Spanish voice)", optional: true },
    { key: "TTS_OPENAI_BASE_URL", group: G.tts, type: "url", description: "OpenAI-compatible /v1 root for speech (OpenAI, speaches, kokoro-fastapi...)", optional: true },
    { key: "TTS_OPENAI_API_KEY", group: G.tts, type: "secret", secret: true, description: "Bearer token for TTS_OPENAI_BASE_URL (blank for local servers)", optional: true },
    { key: "TTS_OPENAI_MODEL", group: G.tts, type: "string", description: "Model sent to the speech endpoint (required; OpenAI tts-1, tts-1-hd and gpt-4o-mini-tts shut down 2027-01-06)", optional: true },
    { key: "TTS_OPENAI_VOICE", group: G.tts, type: "string", description: "Default voice sent to the speech endpoint", default: "alloy" },
    { key: "TTS_ELEVENLABS_API_KEY", group: G.tts, type: "secret", secret: true, description: "ElevenLabs API key (cloud engine, only active when set)", optional: true },
    { key: "TTS_ELEVENLABS_VOICE_ID", group: G.tts, type: "string", description: "ElevenLabs voice id", default: "21m00Tcm4TlvDq8ikWAM" },
    { key: "TTS_ELEVENLABS_MODEL", group: G.tts, type: "string", description: "ElevenLabs model id", default: "eleven_flash_v2_5" },
    { key: "TTS_ELEVENLABS_STREAMING", group: G.tts, type: "enum", options: ["ws", "http"], description: "ElevenLabs transport for spoken replies: ws keeps one websocket open per reply and sends each clause as it is written (lowest latency), http makes one request per sentence", default: "ws" },
    b("JARVIS_VOICE_FILLERS", G.voice, "Speak a short in-character line (\"One moment, sir.\") when a spoken answer would otherwise start late or a tool is running; never in text-only chats", "true"),
    i("JARVIS_VOICE_FILLER_MS", G.voice, "How long a spoken turn may stay silent before the first filler (ms)", "900", 0),
    i("JARVIS_VOICE_TOOL_FILLER_MS", G.voice, "How long a tool may run in silence before a tool-aware filler (ms)", "700", 0),
    i("JARVIS_VOICE_STILL_FILLER_MS", G.voice, "How long a tool may run in silence before the single \"still working\" filler (ms)", "6000", 0),
    b("JARVIS_VOICE_CONFIRM", G.voice, "Ask a spoken yes/no before irreversible actions requested by voice (delete, send, destructive commands), even in full autonomy", "true"),
    b("STT_ENABLED", G.stt, "Enable server-side speech-to-text (clients that offload voice send audio to the server)", "false"),
    { key: "STT_ENGINE", group: G.stt, type: "enum", options: ["auto", "sherpa", "whispercpp", "openai", "deepgram"], description: "Default STT engine (auto = first available): sherpa is local and streaming, whispercpp is your own whisper.cpp server, openai covers any OpenAI-compatible /v1/audio/transcriptions, deepgram needs a key", default: "auto" },
    { key: "STT_SHERPA_MODEL", group: G.stt, type: "string", description: "Preferred sherpa-onnx recognizer: catalog name or model directory (download with `jarvis voice models download <name>`). Other installed models cover languages it does not", default: "whisper-base" },
    { key: "STT_LANGUAGE", group: G.stt, type: "string", description: "Default spoken language when a client does not send one: auto, or a code such as en or es", default: "auto" },
    { key: "STT_WHISPERCPP_URL", group: G.stt, type: "url", description: "Address of your whisper.cpp server (its /inference endpoint is used)", optional: true },
    { key: "STT_OPENAI_BASE_URL", group: G.stt, type: "url", description: "OpenAI-compatible /v1 root for transcription (OpenAI, Groq, faster-whisper-server, speaches...)", optional: true },
    { key: "STT_OPENAI_API_KEY", group: G.stt, type: "secret", secret: true, description: "Bearer token for STT_OPENAI_BASE_URL (blank for local servers)", optional: true },
    { key: "STT_OPENAI_MODEL", group: G.stt, type: "string", description: "Model sent to the transcription endpoint", default: "whisper-1" },
    { key: "STT_DEEPGRAM_API_KEY", group: G.stt, type: "secret", secret: true, description: "Deepgram API key (cloud engine, only active when set)", optional: true },
    { key: "STT_DEEPGRAM_MODEL", group: G.stt, type: "string", description: "Deepgram model", default: "nova-3" },
    i("STT_MAX_SECONDS", G.stt, "Longest utterance accepted, in seconds", "60", 1),
    i("STT_MAX_BYTES_PER_SEC", G.stt, "Audio bytes per second a connection may upload (16 kHz mono 16-bit is 32000)", "192000", 1000),
    i("STT_IDLE_TIMEOUT_MS", G.stt, "Cancel a speech request that receives no audio for this long (ms)", "10000", 1000),
    i("JARVIS_WS_AUDIO_FRAMES_PER_SEC", G.stt, "Sustained binary audio frames per second per connection (separate from the message limit)", "200", 1),
    i("JARVIS_WS_AUDIO_FRAME_BURST", G.stt, "Audio frames a connection may send in a burst", "400", 1),
    { key: "VOICE_MODEL_DIR", group: G.paths, type: "path", description: "Where sherpa-onnx models are stored (default <data dir>/voice/models)", optional: true },
    // Google
    i("GOOGLE_REFRESH_TOKEN_DAYS", G.google, "Refresh-token lifetime hint (7 for 'Testing' apps)", undefined, 1, undefined, true),
    b("JARVIS_AWARENESS", G.awareness, "Run the watcher engine and deliver alerts (0 turns it off)", "1"),
    { key: "JARVIS_LANGUAGE", group: G.awareness, type: "enum", options: ["en", "es"], description: "Language of spoken and written alert text; also picks the honorific (sir / señor)", default: "en" },
    { key: "JARVIS_QUIET_HOURS", group: G.awareness, type: "string", description: "Local quiet hours as HH:MM-HH:MM, or off. Notifications are held; only a critical watcher may break through", default: "23:00-07:30" },
    { key: "JARVIS_FCM_CREDENTIALS", group: G.awareness, type: "path", description: "Firebase service-account JSON (chmod 600) used for the critical phone push rung; the rung is skipped while unset", optional: true },
    { key: "JARVIS_VOICEMONKEY_TOKEN", group: G.awareness, type: "secret", secret: true, description: "Voice Monkey token for the Echo announce rung; the rung is skipped while unset", optional: true },
    { key: "JARVIS_VOICEMONKEY_DEVICE", group: G.awareness, type: "string", description: "Voice Monkey device name for Echo announcements", default: "echo" },
    { key: "JARVIS_GITHUB_TOKEN", group: G.awareness, type: "secret", secret: true, description: "Classic personal access token for the GitHub CI watcher (repo scope)", optional: true },
    { key: "GOOGLE_CLIENT_ID", group: G.google, type: "string", description: "OAuth client id", optional: true },
    { key: "GOOGLE_CLIENT_SECRET", group: G.google, type: "secret", secret: true, description: "OAuth client secret", optional: true },
    { key: "GOOGLE_REDIRECT_URI", group: G.google, type: "url", description: "OAuth redirect URI (must match the console)", default: "http://localhost:3000/oauth/google/callback" },
    // Email
    { key: "SMTP_HOST", group: G.email, type: "string", description: "SMTP server host", optional: true },
    i("SMTP_PORT", G.email, "SMTP port", "587", 1, 65535),
    b("SMTP_SECURE", G.email, "1 for implicit TLS (port 465)", "0"),
    { key: "SMTP_USER", group: G.email, type: "string", description: "SMTP username", optional: true },
    { key: "SMTP_PASS", group: G.email, type: "secret", secret: true, description: "SMTP password", optional: true },
    { key: "SMTP_FROM", group: G.email, type: "string", description: "From address", optional: true },
    { key: "TELEGRAM_BOT_TOKEN", group: G.telegram, type: "secret", secret: true, description: "Bot token from @BotFather; the Telegram channel stays off while this is empty", optional: true },
    { key: "TELEGRAM_OWNER_CHAT_ID", group: G.telegram, type: "string", description: "Your numeric Telegram chat id; leave blank to pair with /start <code>", optional: true },
    b("TELEGRAM_VOICE_REPLIES", G.telegram, "Answer voice notes with a voice note (needs TTS and ffmpeg)", "0"),
    b("TELEGRAM_ENABLED", G.telegram, "0 turns the Telegram channel off without removing the token", "1"),
    { key: "FFMPEG_PATH", group: G.telegram, type: "path", description: "ffmpeg binary used to convert Telegram voice notes", default: "ffmpeg" },
    // Process manager
    i("PM_MAX_RESTARTS", G.pm, "Max automatic restarts", "5", 0),
    i("PM_RESTART_DELAY", G.pm, "Delay between restarts (ms)", "3000", 0),
    i("PM_HANG_TIMEOUT", G.pm, "Restart when the server is unresponsive for this many ms (0 = off)", "0", 0),
    { key: "PM_WEBHOOK_URL", group: G.pm, type: "url", description: "Webhook notified about restarts", optional: true },
    // Paths
    { key: "JARVIS_DATA_DIR", group: G.paths, type: "path", description: "Data directory (default ~/.local/share/jarvis)", optional: true },
    { key: "JARVIS_DB_PATH", group: G.paths, type: "path", description: "SQLite file (default <data dir>/jarvis.db)", optional: true },
    { key: "JARVIS_ENV_PATH", group: G.paths, type: "path", description: "Location of the .env file the CLI reads and writes", optional: true },
    { key: "JARVIS_CONFIG_PATH", group: G.paths, type: "path", description: "jarvis.config.json location", optional: true },
];

export const ENV_BY_KEY = new Map(ENV_SPECS.map(s => [s.key, s]));

/** Specs for dynamic keys (JARVIS_PROVIDER_<ID>_API_KEY). */
export function specFor(key: string): EnvSpec | undefined {
    const s = ENV_BY_KEY.get(key);
    if (s) return s;
    if (/^TTS_VOICE_[A-Z]{2,3}$/.test(key)) {
        return { key, group: G.tts, type: "string", description: "Voice id used for text in this language", optional: true };
    }
    if (/^JARVIS_PROVIDER_[A-Z0-9_]+_API_KEY$/.test(key)) {
        return { key, group: "Provider secrets", type: "secret", secret: true, description: "Provider API key" };
    }
    return undefined;
}

export function isSecretKey(key: string): boolean {
    return !!specFor(key)?.secret || /(SECRET|PASS|TOKEN|API_KEY|MASTER_KEY)/.test(key);
}

/** Returns an error message, or undefined when `value` is acceptable. Blank is allowed for optional keys and for unset. */
export function validateEnvValue(spec: EnvSpec, value: string): string | undefined {
    const v = value.trim();
    if (v === "") return spec.optional || spec.default !== undefined || spec.type === "csv" ? undefined : "value is required";
    switch (spec.type) {
        case "int": {
            if (!/^-?\d+$/.test(v)) return "must be a whole number";
            const n = Number(v);
            if (spec.min !== undefined && n < spec.min) return `must be ≥ ${spec.min}`;
            if (spec.max !== undefined && n > spec.max) return `must be ≤ ${spec.max}`;
            return undefined;
        }
        case "float": {
            const n = Number(v);
            if (!Number.isFinite(n)) return "must be a number";
            if (spec.min !== undefined && n < spec.min) return `must be ≥ ${spec.min}`;
            if (spec.max !== undefined && n > spec.max) return `must be ≤ ${spec.max}`;
            return undefined;
        }
        case "bool": return /^(0|1|true|false)$/i.test(v) ? undefined : "must be 0, 1, true or false";
        case "enum": return spec.options!.includes(v.toLowerCase()) ? undefined : `must be one of: ${spec.options!.join(", ")}`;
        case "url":
            try { new URL(v); return undefined; } catch { return "must be an absolute URL"; }
        case "csv":
            if (spec.key === "CORS_ORIGINS") {
                for (const o of v.split(",").map(x => x.trim()).filter(Boolean)) {
                    try { const u = new URL(o); if (!/^https?:$/.test(u.protocol)) return `origin "${o}" must be http(s)`; } catch { return `origin "${o}" is not a URL`; }
                }
            }
            return undefined;
        case "secret":
            if (spec.key === "JARVIS_MASTER_KEY") {
                if (v === PLACEHOLDER_MASTER_KEY) return "that's the public placeholder; generate a real key";
                if (v.length < 32) return "must be at least 32 characters (use `jarvis config set JARVIS_MASTER_KEY --generate`)";
            }
            return undefined;
        default: return undefined;
    }
}

export function maskSecret(value: string): string {
    if (!value) return "";
    if (value.length <= 8) return "••••";
    return `${value.slice(0, 4)}••••${value.slice(-2)} (${value.length} chars)`;
}
