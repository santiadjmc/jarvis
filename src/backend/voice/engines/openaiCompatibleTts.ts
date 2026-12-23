import type { EngineStatus, FetchFn, SynthesisRequest, SynthesisStream, TtsEngine, TtsVoice } from "../types";
import { isLocalHost, probeHttp, trimUrl } from "../audioUtil";

export interface OpenAiCompatibleTtsConfig {
    baseUrl: string;
    apiKey?: string;
    model: string;
    voice: string;
    speed?: number;
    fetchImpl?: FetchFn;
    timeoutMs?: number;
}

export const OPENAI_SPEECH_SHUTDOWN_DATE = Date.UTC(2027, 0, 6);
export const OPENAI_SPEECH_RETIRING_MODELS = ["tts-1", "tts-1-hd", "gpt-4o-mini-tts", "gpt-4o-mini-tts-2025-03-20", "gpt-4o-mini-tts-2025-12-15"];
const OPENAI_HOSTS = new Set(["api.openai.com"]);

const RESPONSE_FORMAT = { pcm_s16le: "pcm", mp3: "mp3", opus: "opus" } as const;
const PCM_RATE = 24000;

export class OpenAiCompatibleTts implements TtsEngine {
    readonly id = "openai";
    readonly label = "OpenAI-compatible speech API";
    readonly kind: "local" | "cloud";
    readonly streaming = true;
    readonly formats = ["pcm_s16le" as const, "mp3" as const, "opus" as const];
    readonly languages = ["*"];
    private readonly fetchImpl: FetchFn;

    constructor(private readonly config: OpenAiCompatibleTtsConfig) {
        this.fetchImpl = config.fetchImpl ?? ((url, init) => fetch(url, init));
        this.kind = config.baseUrl && isLocalHost(config.baseUrl) ? "local" : "cloud";
    }

    private headers(): Record<string, string> {
        return this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {};
    }

    private retiringModel(base: string): boolean {
        let host = "";
        try {
            host = new URL(base).host.toLowerCase();
        } catch {
            return false;
        }
        return OPENAI_HOSTS.has(host) && OPENAI_SPEECH_RETIRING_MODELS.includes(this.config.model);
    }

    async status(): Promise<EngineStatus> {
        const base = trimUrl(this.config.baseUrl);
        if (!base) return { available: false, reason: "Set TTS_OPENAI_BASE_URL to an OpenAI-compatible /v1 root (OpenAI, speaches, kokoro-fastapi...)." };
        if (this.kind === "cloud" && !this.config.apiKey) return { available: false, reason: "Set TTS_OPENAI_API_KEY for the hosted speech service." };
        if (!this.config.model) {
            const reason = "Set TTS_OPENAI_MODEL to the speech model your endpoint serves. There is no default: OpenAI's tts-1, tts-1-hd and gpt-4o-mini-tts shut down on 2027-01-06 and their replacement does not run on /v1/audio/speech.";
            return { available: false, reason, warning: reason };
        }
        if (this.kind === "cloud") {
            const detail = `configured for ${new URL(base).host}, model ${this.config.model}`;
            if (this.retiringModel(base)) {
                if (Date.now() >= OPENAI_SPEECH_SHUTDOWN_DATE) {
                    const reason = `OpenAI shut ${this.config.model} down on 2027-01-06; point TTS_OPENAI_BASE_URL at a speech server you host or use another TTS engine.`;
                    return { available: false, reason, warning: reason };
                }
                return { available: true, reason: detail, warning: `OpenAI shuts ${this.config.model} down on 2027-01-06 and offers no replacement on /v1/audio/speech. Switch TTS_ENGINE to sherpa, piper or elevenlabs before then.` };
            }
            return { available: true, reason: detail };
        }
        const problem = await probeHttp(this.fetchImpl, `${base}/models`, this.headers());
        return problem ? { available: false, reason: problem } : { available: true, reason: `server answering at ${base}, model ${this.config.model}` };
    }

    async voices(): Promise<TtsVoice[]> {
        return [{ id: this.config.voice, name: this.config.voice }];
    }

    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        const voice = request.voice || this.config.voice;
        const res = await this.fetchImpl(`${trimUrl(this.config.baseUrl)}/audio/speech`, {
            method: "POST",
            headers: { ...this.headers(), "Content-Type": "application/json" },
            body: JSON.stringify({
                model: this.config.model,
                input: request.text,
                voice,
                response_format: RESPONSE_FORMAT[request.format],
                ...(this.config.speed && this.config.speed !== 1 ? { speed: this.config.speed } : {}),
            }),
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(this.config.timeoutMs ?? 60000)]),
        });
        if (!res.ok || !res.body) throw new Error(`speech endpoint answered ${res.status}`);
        return { format: request.format, sampleRate: PCM_RATE, voice, chunks: res.body as unknown as AsyncIterable<Uint8Array> };
    }
}
