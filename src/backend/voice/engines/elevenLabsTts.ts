import type { EngineStatus, FetchFn, SynthesisRequest, SynthesisStream, TtsEngine, TtsVoice } from "../types";
import { trimUrl } from "../audioUtil";

export interface ElevenLabsConfig {
    apiKey: string;
    voiceId: string;
    model: string;
    baseUrl?: string;
    fetchImpl?: FetchFn;
    timeoutMs?: number;
}

export const ELEVENLABS_PCM_RATES = [16000, 22050, 24000, 44100];
const VOICE_ID = /^[A-Za-z0-9]{10,40}$/;

export function elevenLabsOutputFormat(format: SynthesisRequest["format"], sampleRate?: number): { output: string; sampleRate: number } {
    if (format === "mp3") return { output: "mp3_44100_128", sampleRate: 44100 };
    const rate = sampleRate && ELEVENLABS_PCM_RATES.includes(sampleRate) ? sampleRate : 22050;
    return { output: `pcm_${rate}`, sampleRate: rate };
}

export class ElevenLabsTts implements TtsEngine {
    readonly id = "elevenlabs";
    readonly label = "ElevenLabs streaming";
    readonly kind = "cloud" as const;
    readonly streaming = true;
    readonly formats = ["pcm_s16le" as const, "mp3" as const];
    readonly languages = ["*"];
    private readonly fetchImpl: FetchFn;

    constructor(private readonly config: ElevenLabsConfig) {
        this.fetchImpl = config.fetchImpl ?? ((url, init) => fetch(url, init));
    }

    async status(): Promise<EngineStatus> {
        if (!this.config.apiKey) return { available: false, reason: "Set TTS_ELEVENLABS_API_KEY to your ElevenLabs key." };
        if (!VOICE_ID.test(this.config.voiceId)) return { available: false, reason: "TTS_ELEVENLABS_VOICE_ID is not a valid voice id." };
        return { available: true, reason: `key configured, voice ${this.config.voiceId}, model ${this.config.model}` };
    }

    async voices(): Promise<TtsVoice[]> {
        return [{ id: this.config.voiceId, name: this.config.voiceId }];
    }

    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        const voice = request.voice || this.config.voiceId;
        if (!VOICE_ID.test(voice)) throw new Error("invalid ElevenLabs voice id");
        const { output, sampleRate } = elevenLabsOutputFormat(request.format, request.sampleRate);
        const url = `${trimUrl(this.config.baseUrl ?? "https://api.elevenlabs.io")}/v1/text-to-speech/${voice}/stream?output_format=${output}`;
        const res = await this.fetchImpl(url, {
            method: "POST",
            headers: { "xi-api-key": this.config.apiKey, "Content-Type": "application/json" },
            body: JSON.stringify({ text: request.text, model_id: this.config.model }),
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(this.config.timeoutMs ?? 60000)]),
        });
        if (!res.ok || !res.body) throw new Error(`ElevenLabs answered ${res.status}`);
        return { format: request.format, sampleRate, voice, chunks: res.body as unknown as AsyncIterable<Uint8Array> };
    }
}
