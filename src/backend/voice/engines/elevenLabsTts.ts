import WebSocket from "ws";
import type { EngineStatus, FetchFn, StreamingSynthesis, StreamingSynthesisRequest, SynthesisRequest, SynthesisStream, TtsEngine, TtsVoice } from "../types";
import { trimUrl } from "../audioUtil";
import { AsyncQueue } from "./asyncQueue";

export interface ElevenLabsSocket {
    readyState: number;
    on(event: string, listener: (...args: any[]) => void): unknown;
    send(data: string): void;
    close(): void;
}

export type ElevenLabsConnector = (url: string, headers: Record<string, string>) => ElevenLabsSocket;

export type ElevenLabsTransport = "ws" | "http";

export interface ElevenLabsConfig {
    apiKey: string;
    voiceId: string;
    model: string;
    baseUrl?: string;
    fetchImpl?: FetchFn;
    timeoutMs?: number;
    transport?: ElevenLabsTransport;
    connect?: ElevenLabsConnector;
    connectTimeoutMs?: number;
}

const OPEN = 1;

export const ELEVENLABS_PCM_RATES = [16000, 22050, 24000, 44100];
const VOICE_ID = /^[A-Za-z0-9]{10,40}$/;

export function elevenLabsOutputFormat(format: SynthesisRequest["format"], sampleRate?: number): { output: string; sampleRate: number } {
    if (format === "mp3") return { output: "mp3_44100_128", sampleRate: 44100 };
    const rate = sampleRate && ELEVENLABS_PCM_RATES.includes(sampleRate) ? sampleRate : 22050;
    return { output: `pcm_${rate}`, sampleRate: rate };
}

export function elevenLabsStreamUrl(baseUrl: string, voice: string, model: string, output: string): string {
    const base = trimUrl(baseUrl).replace(/^http/i, "ws");
    const params = new URLSearchParams({ model_id: model, output_format: output, sync_alignment: "true", auto_mode: "true", inactivity_timeout: "60" });
    return `${base}/v1/text-to-speech/${voice}/stream-input?${params.toString()}`;
}

export class ElevenLabsTts implements TtsEngine {
    readonly id = "elevenlabs";
    readonly label = "ElevenLabs streaming";
    readonly kind = "cloud" as const;
    readonly streaming = true;
    readonly formats = ["pcm_s16le" as const, "mp3" as const];
    readonly languages = ["*"];
    private readonly fetchImpl: FetchFn;
    private readonly connect: ElevenLabsConnector;

    constructor(private readonly config: ElevenLabsConfig) {
        this.fetchImpl = config.fetchImpl ?? ((url, init) => fetch(url, init));
        this.connect = config.connect ?? ((url, headers) => new WebSocket(url, { headers }));
    }

    get streamsOverWebSocket(): boolean {
        return (this.config.transport ?? "ws") === "ws";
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

    async openStream(request: StreamingSynthesisRequest): Promise<StreamingSynthesis | null> {
        if (!this.streamsOverWebSocket || request.format !== "pcm_s16le") return null;
        const voice = request.voice || this.config.voiceId;
        if (!VOICE_ID.test(voice)) throw new Error("invalid ElevenLabs voice id");
        const { output, sampleRate } = elevenLabsOutputFormat(request.format, request.sampleRate);
        const url = elevenLabsStreamUrl(this.config.baseUrl ?? "wss://api.elevenlabs.io", voice, this.config.model, output);
        const socket = this.connect(url, { "xi-api-key": this.config.apiKey });
        const queue = new AsyncQueue<{ audio: Uint8Array; text?: string }>();
        let ended = false;
        let final = false;
        let closed = false;
        const shut = () => {
            if (closed) return;
            closed = true;
            try { socket.close(); } catch {}
        };
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => { shut(); reject(new Error("ElevenLabs websocket did not open in time")); }, this.config.connectTimeoutMs ?? 8000);
            const failOpen = (err: Error) => { clearTimeout(timer); reject(err); };
            socket.on("open", () => { clearTimeout(timer); resolve(); });
            socket.on("error", (err: Error) => failOpen(err instanceof Error ? err : new Error(String(err))));
            socket.on("close", () => failOpen(new Error("ElevenLabs websocket closed before it opened")));
            if (request.signal.aborted) failOpen(new Error("aborted"));
        });
        socket.on("error", (err: Error) => queue.fail(err instanceof Error ? err : new Error(String(err))));
        socket.on("close", () => {
            if (!final && !ended && !request.signal.aborted) queue.fail(new Error("ElevenLabs websocket closed early"));
            else queue.close();
        });
        socket.on("message", (raw: Buffer | string) => {
            let msg: any;
            try { msg = JSON.parse(raw.toString()); } catch { return; }
            if (typeof msg.error === "string" || typeof msg.message === "string" && msg.audio === undefined && msg.isFinal === undefined) {
                queue.fail(new Error(String(msg.error ?? msg.message)));
                shut();
                return;
            }
            if (typeof msg.audio === "string" && msg.audio.length > 0) {
                const chars = msg.alignment?.chars ?? msg.normalizedAlignment?.chars;
                queue.push({ audio: Buffer.from(msg.audio, "base64"), ...(Array.isArray(chars) ? { text: chars.join("") } : {}) });
            }
            if (msg.isFinal === true) {
                final = true;
                queue.close();
                shut();
            }
        });
        request.signal.addEventListener("abort", () => { queue.close(); shut(); }, { once: true });
        socket.send(JSON.stringify({ text: " " }));
        return {
            format: request.format,
            sampleRate,
            voice,
            audio: queue,
            send: (text: string) => {
                if (closed || socket.readyState !== OPEN) return;
                socket.send(JSON.stringify({ text: text.endsWith(" ") ? text : `${text} `, flush: true }));
            },
            end: () => {
                if (closed || ended) return;
                ended = true;
                if (socket.readyState === OPEN) socket.send(JSON.stringify({ text: "" }));
            },
        };
    }
}
