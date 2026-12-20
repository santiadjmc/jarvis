import WebSocket from "ws";
import type { SttEngine, SttOpenOptions, SttStream, EngineStatus } from "../types";

export interface SocketLike {
    readyState: number;
    on(event: string, listener: (...args: any[]) => void): unknown;
    send(data: string | Uint8Array): void;
    close(): void;
}

export type SocketConnector = (url: string, headers: Record<string, string>) => SocketLike;

export interface DeepgramConfig {
    apiKey: string;
    model: string;
    baseUrl?: string;
    connect?: SocketConnector;
    finishTimeoutMs?: number;
}

const OPEN = 1;

export function deepgramUrl(baseUrl: string, model: string, options: Pick<SttOpenOptions, "sampleRate" | "encoding" | "language">): string {
    const params = new URLSearchParams({ model, interim_results: "true", punctuate: "true", smart_format: "true" });
    if (options.encoding === "pcm_s16le") {
        params.set("encoding", "linear16");
        params.set("sample_rate", String(options.sampleRate));
        params.set("channels", "1");
    }
    if (options.language) params.set("language", options.language);
    else if (/^nova-[23]/.test(model)) params.set("language", "multi");
    return `${baseUrl.replace(/\/+$/, "")}/v1/listen?${params.toString()}`;
}

export class DeepgramStt implements SttEngine {
    readonly id = "deepgram";
    readonly label = "Deepgram streaming";
    readonly kind = "cloud" as const;
    readonly streaming = true;
    readonly languages = ["*"];
    readonly encodings = ["pcm_s16le" as const, "opus" as const];
    private readonly connect: SocketConnector;

    constructor(private readonly config: DeepgramConfig) {
        this.connect = config.connect ?? ((url, headers) => new WebSocket(url, { headers }));
    }

    async status(): Promise<EngineStatus> {
        return this.config.apiKey
            ? { available: true, reason: `key configured, model ${this.config.model}` }
            : { available: false, reason: "Set STT_DEEPGRAM_API_KEY to your Deepgram key." };
    }

    open(options: SttOpenOptions): SttStream {
        const url = deepgramUrl(this.config.baseUrl ?? "wss://api.deepgram.com", this.config.model, options);
        const socket = this.connect(url, { Authorization: `Token ${this.config.apiKey}` });
        const queue: Array<string | Uint8Array> = [];
        const finals: string[] = [];
        let interim = "";
        let lastPartial = "";
        let closed = false;
        let failure: Error | null = null;
        let finishing: { resolve: (text: string) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;

        const transcript = () => finals.join(" ").trim();
        const settle = () => {
            if (!finishing) return;
            clearTimeout(finishing.timer);
            const pending = finishing;
            finishing = null;
            if (failure) pending.reject(failure);
            else pending.resolve(transcript());
        };
        const fail = (error: Error) => {
            if (closed) return;
            failure = error;
            closed = true;
            if (finishing) settle();
            else options.onError(error);
        };
        const flush = () => {
            while (queue.length && socket.readyState === OPEN) socket.send(queue.shift()!);
        };

        socket.on("open", flush);
        socket.on("message", (raw: unknown) => {
            let json: any;
            try {
                json = JSON.parse(String(raw));
            } catch {
                return;
            }
            if (json?.type === "Error" || json?.error) {
                fail(new Error(`Deepgram: ${json.message ?? json.error ?? "error"}`));
                return;
            }
            if (json?.type !== "Results") return;
            const text = String(json.channel?.alternatives?.[0]?.transcript ?? "").trim();
            if (json.is_final) {
                if (text) finals.push(text);
                interim = "";
            } else {
                interim = text;
            }
            const partial = [transcript(), interim].filter(Boolean).join(" ");
            if (partial && partial !== lastPartial) {
                lastPartial = partial;
                options.onPartial(partial);
            }
        });
        socket.on("error", (err: Error) => fail(err instanceof Error ? err : new Error(String(err))));
        socket.on("close", (code: number) => {
            if (closed) return;
            closed = true;
            if (!finishing && code !== 1000 && code !== 1005) {
                failure = new Error(`Deepgram closed the connection (${code})`);
                options.onError(failure);
                return;
            }
            settle();
        });

        return {
            push: (chunk) => {
                if (closed) return;
                const data = new Uint8Array(chunk);
                if (socket.readyState === OPEN) socket.send(data);
                else queue.push(data);
            },
            finish: () => new Promise<string>((resolve, reject) => {
                if (failure) return reject(failure);
                if (closed) return resolve(transcript());
                const timer = setTimeout(() => {
                    finishing = null;
                    try { socket.close(); } catch { return; }
                    resolve(transcript());
                }, this.config.finishTimeoutMs ?? 15000);
                finishing = { resolve, reject, timer };
                const close = JSON.stringify({ type: "CloseStream" });
                if (socket.readyState === OPEN) socket.send(close);
                else queue.push(close);
            }),
            abort: () => {
                closed = true;
                if (finishing) clearTimeout(finishing.timer);
                finishing = null;
                try { socket.close(); } catch { return; }
            },
        };
    }
}
