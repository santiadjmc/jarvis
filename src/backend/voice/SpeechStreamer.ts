import { v4 as uuid } from "uuid";
import { encodeAudioFrame, type TtsFormat } from "../../shared/protocol";
import Log from "../Log";
import connectionManager from "../server/ws/ConnectionManager";
import { cleanForSpeech, extractSpeakableSentences, splitChunks } from "./TtsService";
import { MAX_TTS_CHARS } from "./limits";
import { detectLanguage, pickVoice } from "./language";
import type { TtsEngine, TtsVoice } from "./types";

const MAX_FRAME_BYTES = 16384;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_SESSIONS_PER_CLIENT = 3;

export interface SpeechOptions {
    voice?: string;
    language?: string;
    format: TtsFormat;
    sampleRate?: number;
}

export type FailureMode = "frame" | "end";

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export class SpeechSession {
    readonly abort = new AbortController();
    private seq = 0;
    private started = false;
    private ended = false;
    private finishing = false;
    private failed = false;
    private tail: Promise<void> = Promise.resolve();
    private pending = "";
    private voiceList: Promise<TtsVoice[]> | null = null;

    constructor(
        readonly requestId: string,
        readonly clientId: string,
        private readonly engine: TtsEngine,
        private readonly options: SpeechOptions,
        private readonly failureMode: FailureMode,
        private readonly onClosed: () => void,
    ) {}

    get active(): boolean {
        return !this.ended && !this.finishing;
    }

    append(delta: string): void {
        if (!delta || !this.active) return;
        const { complete, remainder } = extractSpeakableSentences(this.pending + delta);
        this.pending = remainder;
        if (complete) this.enqueue(complete);
    }

    enqueueText(text: string): void {
        if (!this.active) return;
        const cleaned = cleanForSpeech(text, MAX_TTS_CHARS);
        for (const chunk of splitChunks(cleaned)) this.enqueueClean(chunk);
    }

    private enqueue(text: string): void {
        const cleaned = cleanForSpeech(text);
        if (cleaned) this.enqueueClean(cleaned);
    }

    private enqueueClean(text: string): void {
        this.tail = this.tail.then(() => this.speak(text)).catch((err) => this.fail(err));
    }

    finish(): void {
        if (this.finishing || this.ended) return;
        const rest = this.pending;
        this.pending = "";
        if (rest.trim()) this.enqueue(rest);
        this.finishing = true;
        this.tail = this.tail.then(() => this.close(false));
    }

    cancel(): void {
        if (this.ended) return;
        this.abort.abort();
        this.pending = "";
        this.finishing = true;
        this.close(true);
    }

    private async speak(text: string): Promise<void> {
        const signal = this.abort.signal;
        if (signal.aborted) return;
        const language = this.options.language ?? detectLanguage(text);
        const voice = this.options.voice ?? await this.voiceFor(language);
        const stream = await this.engine.synthesize({ text, voice, language, format: this.options.format, sampleRate: this.options.sampleRate, signal });
        if (signal.aborted) return;
        if (!this.started) {
            this.started = true;
            this.sendJson({ type: "tts_start", id: uuid(), requestId: this.requestId, format: stream.format, sampleRate: stream.sampleRate, engine: this.engine.id, ...(stream.voice ? { voice: stream.voice } : {}) });
        }
        for await (const chunk of stream.chunks) {
            if (signal.aborted) break;
            for (let offset = 0; offset < chunk.length; offset += MAX_FRAME_BYTES) {
                if (signal.aborted) return;
                await this.waitForDrain();
                if (signal.aborted) return;
                const payload = chunk.subarray(offset, offset + MAX_FRAME_BYTES);
                if (!connectionManager.send(this.clientId, Buffer.from(encodeAudioFrame({ requestId: this.requestId, seq: this.seq++, payload })))) {
                    this.abort.abort();
                    return;
                }
            }
        }
    }

    private async voiceFor(language: string | undefined): Promise<string | undefined> {
        if (!language) return undefined;
        if (!this.voiceList) this.voiceList = this.engine.voices().catch(() => []);
        return pickVoice(await this.voiceList, language);
    }

    private async waitForDrain(): Promise<void> {
        const client = connectionManager.get(this.clientId);
        while (client && client.ws.bufferedAmount > MAX_BUFFERED_BYTES && !this.abort.signal.aborted) await sleep(10);
    }

    private fail(err: unknown): void {
        if (this.failed || this.ended || this.abort.signal.aborted) return;
        this.failed = true;
        const message = err instanceof Error ? err.message : String(err);
        Log.warn("Speech synthesis failed", { requestId: this.requestId, engine: this.engine.id, error: message });
        this.abort.abort();
        this.finishing = true;
        if (this.failureMode === "frame") {
            this.sendJson({ type: "error", id: uuid(), code: "VOICE_ERROR", message: "Speech synthesis failed.", requestId: this.requestId });
            this.close(true, false);
        } else {
            this.close(true, true, "Speech synthesis failed.");
        }
    }

    private close(cancelled: boolean, announce = true, error?: string): void {
        if (this.ended) return;
        this.ended = true;
        if (announce) {
            this.sendJson({ type: "tts_end", id: uuid(), requestId: this.requestId, ...(cancelled ? { cancelled: true } : {}), ...(error ? { error } : {}) });
        }
        this.onClosed();
    }

    private sendJson(payload: Record<string, unknown>): void {
        connectionManager.send(this.clientId, JSON.stringify(payload));
    }
}

class SpeechManager {
    private sessions = new Map<string, SpeechSession>();

    private countFor(clientId: string): number {
        let n = 0;
        for (const s of this.sessions.values()) if (s.clientId === clientId) n++;
        return n;
    }

    start(clientId: string, requestId: string, engine: TtsEngine, options: SpeechOptions, mode: FailureMode): SpeechSession | "duplicate" | "busy" {
        if (this.sessions.has(requestId)) return "duplicate";
        if (this.countFor(clientId) >= MAX_SESSIONS_PER_CLIENT) return "busy";
        const session = new SpeechSession(requestId, clientId, engine, options, mode, () => {
            if (this.sessions.get(requestId) === session) this.sessions.delete(requestId);
        });
        this.sessions.set(requestId, session);
        return session;
    }

    get(requestId: string): SpeechSession | undefined {
        return this.sessions.get(requestId);
    }

    append(requestId: string, delta: string): void {
        this.sessions.get(requestId)?.append(delta);
    }

    finish(requestId: string): void {
        this.sessions.get(requestId)?.finish();
    }

    cancel(requestId: string, clientId?: string): boolean {
        const session = this.sessions.get(requestId);
        if (!session || (clientId !== undefined && session.clientId !== clientId)) return false;
        session.cancel();
        return true;
    }

    cancelClient(clientId: string): void {
        for (const session of [...this.sessions.values()]) if (session.clientId === clientId) session.cancel();
    }
}

const speechManager = new SpeechManager();
export default speechManager;
