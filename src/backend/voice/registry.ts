import type { SttEncoding, TtsEngineInfo, SttEngineInfo, VoiceLimits as VoiceLimitsMessage } from "../../shared/protocol";
import { AUDIO_FRAME_VERSION, AUDIO_HEADER_BYTES } from "../../shared/protocol";
import Log from "../Log";
import { DEFAULT_STT_MODEL, DEFAULT_TTS_MODEL } from "./models";
import { voiceLimits } from "./limits";
import type { EngineStatus, SttEngine, TtsEngine } from "./types";
import { DeepgramStt } from "./engines/deepgramStt";
import { ElevenLabsTts } from "./engines/elevenLabsTts";
import { OpenAiCompatibleStt } from "./engines/openaiCompatibleStt";
import { OpenAiCompatibleTts } from "./engines/openaiCompatibleTts";
import { PiperTts } from "./engines/piperTts";
import { SherpaStt } from "./engines/sherpaStt";
import { SherpaTts } from "./engines/sherpaTts";
import { WhisperCppStt } from "./engines/whisperCppStt";

type Kind = "stt" | "tts";

export const STT_ENGINE_IDS = ["sherpa", "whispercpp", "openai", "deepgram"] as const;
export const TTS_ENGINE_IDS = ["piper", "sherpa", "openai", "elevenlabs"] as const;

const STATUS_TTL_MS = 10000;

export type Resolution<T> = { engine: T } | { code: "STT_UNAVAILABLE" | "TTS_UNAVAILABLE"; message: string };

function flag(value: string | undefined): boolean {
    return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function text(env: NodeJS.ProcessEnv, key: string, fallback = ""): string {
    const v = env[key]?.trim();
    return v ? v : fallback;
}

function num(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
    const n = Number(env[key]);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface InstallOptions {
    stt?: SttEngine[];
    tts?: TtsEngine[];
    sttDefault?: string;
    ttsDefault?: string;
}

export class VoiceRegistry {
    private sttEngines: SttEngine[] = [];
    private ttsEngines: TtsEngine[] = [];
    private sttEnabled = false;
    private ttsEnabled = false;
    private sttPreferred = "auto";
    private ttsPreferred = "auto";
    private statuses = new Map<string, { at: number; status: EngineStatus }>();

    constructor(env: NodeJS.ProcessEnv = process.env) {
        this.reload(env);
    }

    reload(env: NodeJS.ProcessEnv = process.env): void {
        this.statuses.clear();
        this.sttEnabled = flag(env.STT_ENABLED);
        this.ttsEnabled = flag(env.TTS_ENABLED);
        this.sttPreferred = text(env, "STT_ENGINE", "auto").toLowerCase();
        this.ttsPreferred = text(env, "TTS_ENGINE", "piper").toLowerCase();
        const speed = num(env, "TTS_SPEED", 1);
        this.sttEngines = [
            new SherpaStt({ model: text(env, "STT_SHERPA_MODEL", DEFAULT_STT_MODEL), env }),
            new WhisperCppStt({ baseUrl: text(env, "STT_WHISPERCPP_URL") }),
            new OpenAiCompatibleStt({ baseUrl: text(env, "STT_OPENAI_BASE_URL"), apiKey: text(env, "STT_OPENAI_API_KEY"), model: text(env, "STT_OPENAI_MODEL", "whisper-1") }),
            new DeepgramStt({ apiKey: text(env, "STT_DEEPGRAM_API_KEY"), model: text(env, "STT_DEEPGRAM_MODEL", "nova-3") }),
        ];
        this.ttsEngines = [
            new PiperTts(),
            new SherpaTts({ model: text(env, "TTS_SHERPA_MODEL", DEFAULT_TTS_MODEL), speaker: Math.floor(Number(env.TTS_SHERPA_SPEAKER) || 0), speed, env }),
            new OpenAiCompatibleTts({ baseUrl: text(env, "TTS_OPENAI_BASE_URL"), apiKey: text(env, "TTS_OPENAI_API_KEY"), model: text(env, "TTS_OPENAI_MODEL"), voice: text(env, "TTS_OPENAI_VOICE", "alloy"), speed }),
            new ElevenLabsTts({ apiKey: text(env, "TTS_ELEVENLABS_API_KEY"), voiceId: text(env, "TTS_ELEVENLABS_VOICE_ID", "21m00Tcm4TlvDq8ikWAM"), model: text(env, "TTS_ELEVENLABS_MODEL", "eleven_flash_v2_5"), transport: text(env, "TTS_ELEVENLABS_STREAMING", "ws").toLowerCase() === "http" ? "http" : "ws" }),
        ];
    }

    install(options: InstallOptions): Promise<void> {
        this.statuses.clear();
        if (options.stt) {
            this.sttEngines = options.stt;
            this.sttEnabled = options.stt.length > 0;
            this.sttPreferred = options.sttDefault ?? options.stt[0]?.id ?? "auto";
        }
        if (options.tts) {
            this.ttsEngines = options.tts;
            this.ttsEnabled = options.tts.length > 0;
            this.ttsPreferred = options.ttsDefault ?? options.tts[0]?.id ?? "auto";
        }
        return this.refresh(true);
    }

    async init(): Promise<void> {
        await this.refresh(true);
        for (const engine of this.sttEngines) this.logReady("stt", engine.id);
        for (const engine of this.ttsEngines) this.logReady("tts", engine.id);
    }

    private logReady(kind: Kind, id: string): void {
        const enabled = kind === "stt" ? this.sttEnabled : this.ttsEnabled;
        const status = this.statuses.get(`${kind}:${id}`)?.status;
        if (enabled && status?.available) Log.info(`${kind.toUpperCase()} engine ready`, { engine: id, detail: status.reason });
        if (enabled && status?.warning) Log.warn(`${kind.toUpperCase()} engine warning`, { engine: id, warning: status.warning });
    }

    private enabled(kind: Kind): boolean {
        return kind === "stt" ? this.sttEnabled : this.ttsEnabled;
    }

    async statusOf(kind: Kind, engine: SttEngine | TtsEngine, force = false): Promise<EngineStatus> {
        if (!this.enabled(kind)) {
            return { available: false, reason: kind === "stt" ? "Speech-to-text is off (set STT_ENABLED=true)." : "Text-to-speech is off (set TTS_ENABLED=true)." };
        }
        const key = `${kind}:${engine.id}`;
        const cached = this.statuses.get(key);
        if (!force && cached && Date.now() - cached.at < STATUS_TTL_MS) return cached.status;
        let status: EngineStatus;
        try {
            status = await engine.status();
        } catch (err: any) {
            status = { available: false, reason: `status check failed: ${err?.message ?? err}` };
        }
        this.statuses.set(key, { at: Date.now(), status });
        return status;
    }

    async refresh(force = false): Promise<void> {
        await Promise.all([
            ...this.sttEngines.map(e => this.statusOf("stt", e, force)),
            ...this.ttsEngines.map(e => this.statusOf("tts", e, force)),
        ]);
    }

    private cachedAvailable(kind: Kind, id: string): boolean {
        return this.enabled(kind) && this.statuses.get(`${kind}:${id}`)?.status.available === true;
    }

    private pickDefault<T extends SttEngine | TtsEngine>(kind: Kind, engines: T[], preferred: string): T | null {
        if (preferred !== "auto") return engines.find(e => e.id === preferred) ?? null;
        return engines.find(e => this.cachedAvailable(kind, e.id)) ?? null;
    }

    sttReady(): boolean {
        return this.sttEnabled && this.sttEngines.some(e => this.cachedAvailable("stt", e.id));
    }

    ttsReady(): boolean {
        const engine = this.pickDefault("tts", this.ttsEngines, this.ttsPreferred);
        return !!engine && this.cachedAvailable("tts", engine.id);
    }

    anyAvailable(): boolean {
        return this.sttReady() || this.anyTtsAvailable();
    }

    private anyTtsAvailable(): boolean {
        return this.ttsEnabled && this.ttsEngines.some(e => this.cachedAvailable("tts", e.id));
    }

    defaultId(kind: Kind): string | null {
        const picked = kind === "stt"
            ? this.pickDefault("stt", this.sttEngines, this.sttPreferred)
            : this.pickDefault("tts", this.ttsEngines, this.ttsPreferred);
        return picked?.id ?? null;
    }

    async resolveStt(requested?: string): Promise<Resolution<SttEngine>> {
        if (!this.sttEnabled) return { code: "STT_UNAVAILABLE", message: "Speech-to-text is not enabled on this server." };
        const engine = requested
            ? this.sttEngines.find(e => e.id === requested)
            : (await this.refresh(), this.pickDefault("stt", this.sttEngines, this.sttPreferred));
        if (!engine) {
            return { code: "STT_UNAVAILABLE", message: requested ? `Unknown speech-to-text engine "${requested}".` : "No speech-to-text engine is available." };
        }
        const status = await this.statusOf("stt", engine);
        return status.available ? { engine } : { code: "STT_UNAVAILABLE", message: `Speech-to-text engine ${engine.id} is unavailable: ${status.reason}` };
    }

    async resolveTts(requested?: string): Promise<Resolution<TtsEngine>> {
        if (!this.ttsEnabled) return { code: "TTS_UNAVAILABLE", message: "Text-to-speech is not available." };
        const engine = requested
            ? this.ttsEngines.find(e => e.id === requested)
            : this.pickDefault("tts", this.ttsEngines, this.ttsPreferred);
        if (!engine) {
            return { code: "TTS_UNAVAILABLE", message: requested ? `Unknown text-to-speech engine "${requested}".` : "Text-to-speech is not available." };
        }
        const status = await this.statusOf("tts", engine);
        return status.available ? { engine } : { code: "TTS_UNAVAILABLE", message: requested ? `Text-to-speech engine ${engine.id} is unavailable: ${status.reason}` : "Text-to-speech is not available." };
    }

    getTtsEngine(requested?: string): TtsEngine | null {
        const engine = requested
            ? this.ttsEngines.find(e => e.id === requested)
            : this.pickDefault("tts", this.ttsEngines, this.ttsPreferred);
        return engine && this.cachedAvailable("tts", engine.id) ? engine : null;
    }

    listStt(): SttEngine[] {
        return [...this.sttEngines];
    }

    listTts(): TtsEngine[] {
        return [...this.ttsEngines];
    }

    async capabilities(scope: { stt: boolean; tts: boolean }) {
        await this.refresh();
        const limits = voiceLimits();
        const out: {
            stt?: { enabled: boolean; default: string | null; engines: SttEngineInfo[] };
            tts?: { enabled: boolean; default: string | null; engines: TtsEngineInfo[] };
            limits: VoiceLimitsMessage;
        } = {
            limits: {
                maxUtteranceSeconds: limits.maxUtteranceSeconds,
                maxBytesPerSecond: limits.maxBytesPerSecond,
                idleTimeoutMs: limits.idleTimeoutMs,
                maxTtsChars: limits.maxTtsChars,
                audioFrameVersion: AUDIO_FRAME_VERSION,
                audioHeaderBytes: AUDIO_HEADER_BYTES,
            },
        };
        if (scope.stt) {
            const defaultId = this.defaultId("stt");
            const engines: SttEngineInfo[] = [];
            for (const e of this.sttEngines) {
                const status = await this.statusOf("stt", e);
                const models = status.available && e.models ? await e.models().catch(() => []) : undefined;
                engines.push({ id: e.id, label: e.label, kind: e.kind, streaming: e.streaming, available: status.available, reason: status.reason, default: e.id === defaultId, languages: [...e.languages], encodings: [...e.encodings] as SttEncoding[], ...(models ? { models } : {}) });
            }
            out.stt = { enabled: this.sttEnabled, default: defaultId, engines };
        }
        if (scope.tts) {
            const defaultId = this.defaultId("tts");
            const engines: TtsEngineInfo[] = [];
            for (const e of this.ttsEngines) {
                const status = await this.statusOf("tts", e);
                const voices = status.available ? await e.voices().catch(() => []) : [];
                const spoken = [...new Set(voices.map(v => v.language).filter((l): l is string => !!l))].sort();
                engines.push({ id: e.id, label: e.label, kind: e.kind, streaming: e.streaming, available: status.available, reason: status.reason, default: e.id === defaultId, languages: spoken.length ? spoken : [...e.languages], formats: [...e.formats], voices });
            }
            out.tts = { enabled: this.ttsEnabled, default: defaultId, engines };
        }
        return out;
    }
}

const voiceRegistry = new VoiceRegistry();
export default voiceRegistry;
