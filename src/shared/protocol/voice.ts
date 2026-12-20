import type { AudioFrame } from "./audio";
import { ServerError, type JarvisClient } from "./client";
import type {
    SpeechOptions,
    SttEncoding,
    SttFinalMessage,
    TtsEndMessage,
    TtsFormat,
    TtsStartMessage,
    VoiceCapabilitiesResponseMessage,
} from "./types";

export interface SttSessionOptions {
    sampleRate: number;
    encoding: SttEncoding;
    language?: string;
    engine?: string;
    autoSend?: boolean;
    sessionId?: string;
    speak?: boolean;
    speech?: SpeechOptions;
    requestId?: string;
    onPartial?: (text: string, requestId: string) => void;
    onError?: (error: ServerError) => void;
}

export class SttSession {
    readonly requestId: string;
    private seq = 0;
    private finished = false;
    private failure: ServerError | null = null;
    private waiter: { resolve: (m: SttFinalMessage) => void; reject: (e: Error) => void } | null = null;
    private final: SttFinalMessage | null = null;
    private readonly offs: Array<() => void> = [];

    constructor(private readonly client: JarvisClient, private readonly options: SttSessionOptions) {
        this.requestId = options.requestId ?? crypto.randomUUID();
        this.offs.push(
            client.on("stt_partial", (m) => {
                if (m.requestId === this.requestId) options.onPartial?.(m.text, m.requestId);
            }),
            client.on("stt_final", (m) => {
                if (m.requestId !== this.requestId) return;
                this.final = m;
                this.settle();
            }),
            client.on("error", (m) => {
                if (m.requestId !== this.requestId) return;
                this.failure = new ServerError(m);
                options.onError?.(this.failure);
                this.settle();
            }),
        );
        client.send({
            type: "stt_start",
            requestId: this.requestId,
            sampleRate: options.sampleRate,
            encoding: options.encoding,
            ...(options.language ? { language: options.language } : {}),
            ...(options.engine ? { engine: options.engine } : {}),
            ...(options.autoSend !== undefined ? { autoSend: options.autoSend } : {}),
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            ...(options.speak !== undefined ? { speak: options.speak } : {}),
            ...(options.speech ? { speech: options.speech } : {}),
        });
    }

    write(chunk: Uint8Array): void {
        if (this.failure) throw this.failure;
        if (this.finished) throw new Error("the speech request is already finished");
        this.client.sendAudio(this.requestId, this.seq++, chunk);
    }

    stop(): Promise<SttFinalMessage> {
        if (this.failure) {
            this.dispose();
            return Promise.reject(this.failure);
        }
        if (this.final) {
            this.dispose();
            return Promise.resolve(this.final);
        }
        this.finished = true;
        return new Promise<SttFinalMessage>((resolve, reject) => {
            this.waiter = { resolve, reject };
            try {
                this.client.send({ type: "stt_stop", requestId: this.requestId });
            } catch (err) {
                this.waiter = null;
                this.dispose();
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    cancel(): void {
        if (!this.finished && !this.failure) {
            try { this.client.send({ type: "stt_cancel", requestId: this.requestId }); } catch { this.finished = true; }
        }
        this.finished = true;
        this.waiter?.reject(new Error("speech request cancelled"));
        this.waiter = null;
        this.dispose();
    }

    private settle(): void {
        if (!this.waiter) return;
        const waiter = this.waiter;
        this.waiter = null;
        this.dispose();
        if (this.failure) waiter.reject(this.failure);
        else if (this.final) waiter.resolve(this.final);
    }

    private dispose(): void {
        for (const off of this.offs.splice(0)) off();
    }
}

export function startStt(client: JarvisClient, options: SttSessionOptions): SttSession {
    return new SttSession(client, options);
}

export interface TtsPlaybackOptions {
    text: string;
    format: TtsFormat;
    voice?: string;
    engine?: string;
    language?: string;
    sampleRate?: number;
    requestId?: string;
    onStart?: (start: TtsStartMessage) => void;
    onAudio?: (frame: AudioFrame) => void;
}

export interface TtsPlayback {
    readonly requestId: string;
    readonly done: Promise<TtsEndMessage>;
    cancel(): void;
}

export function requestTts(client: JarvisClient, options: TtsPlaybackOptions): TtsPlayback {
    const requestId = options.requestId ?? crypto.randomUUID();
    const offs: Array<() => void> = [];
    const dispose = () => { for (const off of offs.splice(0)) off(); };
    const done = new Promise<TtsEndMessage>((resolve, reject) => {
        offs.push(
            client.on("tts_start", (m) => {
                if (m.requestId === requestId) options.onStart?.(m);
            }),
            client.on("audio", (frame) => {
                if (frame.requestId === requestId) options.onAudio?.(frame);
            }),
            client.on("tts_end", (m) => {
                if (m.requestId !== requestId) return;
                dispose();
                resolve(m);
            }),
            client.on("error", (m) => {
                if (m.requestId !== requestId) return;
                dispose();
                reject(new ServerError(m));
            }),
        );
    });
    done.catch(() => undefined);
    client.send({
        type: "tts_request",
        requestId,
        text: options.text,
        format: options.format,
        ...(options.voice ? { voice: options.voice } : {}),
        ...(options.engine ? { engine: options.engine } : {}),
        ...(options.language ? { language: options.language } : {}),
        ...(options.sampleRate ? { sampleRate: options.sampleRate } : {}),
    });
    return {
        requestId,
        done,
        cancel: () => {
            try { client.send({ type: "tts_cancel", requestId }); } catch { dispose(); }
        },
    };
}

export function fetchVoiceCapabilities(client: JarvisClient): Promise<VoiceCapabilitiesResponseMessage> {
    return client.request({ type: "voice_capabilities" });
}
