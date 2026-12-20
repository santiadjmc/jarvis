import type { SttEngine, SttOpenOptions, SttStream, EngineStatus, FetchFn } from "../types";
import { buildWav, isLocalHost, probeHttp, tidyTranscript, trimUrl } from "../audioUtil";
import { BufferedSttStream } from "./bufferedStream";

export interface OpenAiCompatibleSttConfig {
    baseUrl: string;
    apiKey?: string;
    model: string;
    fetchImpl?: FetchFn;
    timeoutMs?: number;
}

export class OpenAiCompatibleStt implements SttEngine {
    readonly id = "openai";
    readonly label = "OpenAI-compatible transcription API";
    readonly kind: "local" | "cloud";
    readonly streaming = false;
    readonly languages = ["*"];
    readonly encodings = ["pcm_s16le" as const, "opus" as const];
    private readonly fetchImpl: FetchFn;

    constructor(private readonly config: OpenAiCompatibleSttConfig) {
        this.fetchImpl = config.fetchImpl ?? ((url, init) => fetch(url, init));
        this.kind = config.baseUrl && isLocalHost(config.baseUrl) ? "local" : "cloud";
    }

    private headers(): Record<string, string> {
        return this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {};
    }

    async status(): Promise<EngineStatus> {
        const base = trimUrl(this.config.baseUrl);
        if (!base) return { available: false, reason: "Set STT_OPENAI_BASE_URL to an OpenAI-compatible /v1 root (OpenAI, Groq, faster-whisper-server, speaches...)." };
        if (this.kind === "cloud") {
            return this.config.apiKey
                ? { available: true, reason: `configured for ${new URL(base).host}, model ${this.config.model}` }
                : { available: false, reason: "Set STT_OPENAI_API_KEY for the hosted transcription service." };
        }
        const problem = await probeHttp(this.fetchImpl, `${base}/models`, this.headers());
        return problem ? { available: false, reason: problem } : { available: true, reason: `server answering at ${base}, model ${this.config.model}` };
    }

    open(options: SttOpenOptions): SttStream {
        return new BufferedSttStream(async (audio) => {
            const isOpus = options.encoding === "opus";
            const file = isOpus
                ? new Blob([new Uint8Array(audio)], { type: "audio/ogg" })
                : new Blob([new Uint8Array(buildWav(audio, options.sampleRate))], { type: "audio/wav" });
            const form = new FormData();
            form.append("file", file, isOpus ? "audio.ogg" : "audio.wav");
            form.append("model", this.config.model);
            form.append("response_format", "json");
            if (options.language) form.append("language", options.language);
            const res = await this.fetchImpl(`${trimUrl(this.config.baseUrl)}/audio/transcriptions`, {
                method: "POST",
                headers: this.headers(),
                body: form,
                signal: AbortSignal.any([options.signal, AbortSignal.timeout(this.config.timeoutMs ?? 60000)]),
            });
            if (!res.ok) throw new Error(`transcription endpoint answered ${res.status}`);
            const json = await res.json() as { text?: string };
            return tidyTranscript(json.text ?? "");
        });
    }
}
