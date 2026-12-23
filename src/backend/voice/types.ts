import type { SttEncoding, TtsFormat } from "../../shared/protocol";

export type EngineKind = "local" | "cloud";

export interface EngineStatus {
    available: boolean;
    reason: string;
    warning?: string;
}

export interface EngineBase {
    readonly id: string;
    readonly label: string;
    readonly kind: EngineKind;
    readonly streaming: boolean;
    readonly languages: string[];
    status(): Promise<EngineStatus>;
}

export interface SttModelInfo {
    id: string;
    languages: string[];
    streaming: boolean;
    partials: boolean;
    default: boolean;
}

export interface SttOpenOptions {
    sampleRate: number;
    encoding: SttEncoding;
    language?: string;
    signal: AbortSignal;
    onPartial: (text: string) => void;
    onError: (error: Error) => void;
}

export interface SttStream {
    push(chunk: Uint8Array): void;
    finish(): Promise<string>;
    abort(): void;
}

export interface SttEngine extends EngineBase {
    readonly encodings: SttEncoding[];
    models?(): Promise<SttModelInfo[]>;
    open(options: SttOpenOptions): SttStream;
}

export interface TtsVoice {
    id: string;
    name: string;
    language?: string;
}

export interface SynthesisRequest {
    text: string;
    voice?: string;
    language?: string;
    format: TtsFormat;
    sampleRate?: number;
    signal: AbortSignal;
}

export interface SynthesisStream {
    format: TtsFormat;
    sampleRate: number;
    voice?: string;
    chunks: AsyncIterable<Uint8Array>;
}

export interface StreamingSynthesisRequest {
    voice?: string;
    language?: string;
    format: TtsFormat;
    sampleRate?: number;
    signal: AbortSignal;
}

export interface StreamedAudio {
    audio: Uint8Array;
    text?: string;
}

export interface StreamingSynthesis {
    format: TtsFormat;
    sampleRate: number;
    voice?: string;
    send(text: string): void;
    end(): void;
    audio: AsyncIterable<StreamedAudio>;
}

export interface TtsEngine extends EngineBase {
    readonly formats: TtsFormat[];
    voices(): Promise<TtsVoice[]>;
    synthesize(request: SynthesisRequest): Promise<SynthesisStream>;
    openStream?(request: StreamingSynthesisRequest): Promise<StreamingSynthesis | null>;
}

export class EngineUnavailableError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EngineUnavailableError";
    }
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;
