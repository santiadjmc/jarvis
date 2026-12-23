import { v4 as uuid } from "uuid";
import { encodeAudioFrame, type TtsFormat } from "../../shared/protocol";
import Log from "../Log";
import connectionManager from "../server/ws/ConnectionManager";
import { cleanForSpeech, splitChunks } from "./TtsService";
import { estimateSpeechMs, extractFirstChunk, extractSentences, spokenWords } from "./chunking";
import { MAX_TTS_CHARS } from "./limits";
import { detectLanguage, pickVoice } from "./language";
import type { StreamingSynthesis, TtsEngine, TtsVoice } from "./types";

const MAX_FRAME_BYTES = 16384;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_SESSIONS_PER_CLIENT = 3;
const FILLER_CACHE_LIMIT = 48;
const RETAIN_CLOSED_MS = 5 * 60 * 1000;
const RETAIN_CLOSED_MAX = 64;

export interface SpeechOptions {
    voice?: string;
    language?: string;
    format: TtsFormat;
    sampleRate?: number;
}

export type FailureMode = "frame" | "end";

export interface FirstAudioInfo {
    at: number;
    filler: boolean;
}

interface Segment {
    text: string;
    filler: boolean;
    message: number;
    bytes: number;
    sampleRate: number;
    pcm: boolean;
    finished: boolean;
}

interface CachedFiller {
    chunks: Uint8Array[];
    format: TtsFormat;
    sampleRate: number;
    voice?: string;
}

interface SentText {
    text: string;
    filler: boolean;
    message: number;
}

interface StreamState {
    open: Promise<StreamingSynthesis | null>;
    pump: Promise<void>;
    sends: Promise<void>;
    sent: SentText[];
    chars: number;
    alignedChars: number;
    entry: number;
    failed: boolean;
}

const fillerCache = new Map<string, CachedFiller>();

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function clearFillerCache(): void {
    fillerCache.clear();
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
    private firstChunkSent = false;
    private voiceList: Promise<TtsVoice[]> | null = null;
    private segments: Segment[] = [];
    private stream: StreamState | null = null;
    private replay: Promise<void> = Promise.resolve();
    private streamDisabled = false;
    private message = 0;
    private queuedSpeech = 0;
    private lastAudioAt = 0;
    firstAudioAt = 0;
    firstContentAudioAt = 0;
    firstChunkAt = 0;
    onFirstAudio: ((info: FirstAudioInfo) => void) | null = null;
    spokenAtClose = "";
    spokenLastAtClose = "";
    closedAt = 0;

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

    get open(): boolean {
        return !this.ended;
    }

    get audioStarted(): boolean {
        return this.started;
    }

    get hasQueuedSpeech(): boolean {
        const streaming = !!this.stream && !this.stream.failed && this.stream.chars > this.stream.alignedChars;
        return this.queuedSpeech > 0 || this.pending.trim().length > 0 || streaming;
    }

    get speakingFor(): number {
        return this.lastAudioAt ? Date.now() - this.lastAudioAt : Number.POSITIVE_INFINITY;
    }

    get engineId(): string {
        return this.engine.id;
    }

    beginMessage(): void {
        const rest = this.pending;
        this.pending = "";
        if (rest.trim() && this.active) this.enqueue(rest);
        this.message++;
    }

    append(delta: string): void {
        if (!delta || !this.active) return;
        let buffer = this.pending + delta;
        if (!this.firstChunkSent) {
            const first = extractFirstChunk(buffer);
            if (first.complete) {
                this.firstChunkSent = true;
                this.enqueue(first.complete);
            }
            buffer = first.remainder;
        }
        if (this.firstChunkSent) {
            const rest = extractSentences(buffer);
            if (rest.complete) this.enqueue(rest.complete);
            buffer = rest.remainder;
        }
        this.pending = buffer;
    }

    enqueueText(text: string): void {
        if (!this.active) return;
        const cleaned = cleanForSpeech(text, MAX_TTS_CHARS);
        for (const chunk of splitChunks(cleaned)) this.enqueueClean(chunk, false);
    }

    enqueueFiller(text: string): boolean {
        if (!this.active || this.started || this.hasQueuedSpeech) return false;
        const cleaned = cleanForSpeech(text);
        if (!cleaned) return false;
        this.enqueueClean(cleaned, true);
        return true;
    }

    speakFillerNow(text: string): boolean {
        if (!this.active) return false;
        const cleaned = cleanForSpeech(text);
        if (!cleaned) return false;
        this.enqueueClean(cleaned, true);
        return true;
    }

    private enqueue(text: string): void {
        const cleaned = cleanForSpeech(text);
        if (cleaned) this.enqueueClean(cleaned, false);
    }

    private get streamable(): boolean {
        return !this.streamDisabled && typeof this.engine.openStream === "function" && this.options.format === "pcm_s16le";
    }

    private enqueueClean(text: string, filler: boolean): void {
        if (!filler && !this.firstChunkAt) this.firstChunkAt = Date.now();
        if (this.streamable && this.sendOverStream(text, filler)) return;
        this.queuedSpeech++;
        this.tail = this.tail.then(() => this.replay).then(() => this.speak(text, filler)).catch((err) => this.fail(err)).finally(() => { this.queuedSpeech--; });
    }

    finish(): void {
        if (this.finishing || this.ended) return;
        const rest = this.pending;
        this.pending = "";
        if (rest.trim()) this.enqueue(rest);
        this.finishing = true;
        this.tail = this.tail.then(() => this.finishStream()).then(() => this.close(false));
    }

    private async finishStream(): Promise<void> {
        const state = this.stream;
        if (!state || state.failed) return;
        await state.sends;
        const handle = await state.open;
        if (handle) handle.end();
        await state.pump;
        await this.replay;
    }

    private sendOverStream(text: string, filler: boolean): boolean {
        let state = this.stream;
        if (state?.failed) return false;
        if (!state) {
            const fresh: StreamState = { open: Promise.resolve(null), pump: Promise.resolve(), sends: Promise.resolve(), sent: [], chars: 0, alignedChars: 0, entry: 0, failed: false };
            fresh.open = this.openUpstream(fresh);
            fresh.pump = fresh.open.then(handle => (handle ? this.pump(handle, fresh) : undefined));
            this.stream = fresh;
            state = fresh;
        }
        state.sent.push({ text, filler, message: this.message });
        state.chars += text.length + 1;
        const target = state;
        target.sends = target.sends.then(async () => {
            const handle = await target.open;
            if (handle && !target.failed) handle.send(text);
        });
        return true;
    }

    private async openUpstream(state: StreamState): Promise<StreamingSynthesis | null> {
        try {
            const language = this.options.language;
            const voice = this.options.voice ?? await this.voiceFor(language);
            const handle = await this.engine.openStream!({ voice, language, format: this.options.format, sampleRate: this.options.sampleRate, signal: this.abort.signal });
            if (!handle) {
                this.fallBackToRequests(state, null);
                return null;
            }
            return handle;
        } catch (err) {
            this.fallBackToRequests(state, err);
            return null;
        }
    }

    private fallBackToRequests(state: StreamState, err: unknown): void {
        if (this.abort.signal.aborted || state.failed) return;
        if (this.started) {
            if (err) this.fail(err);
            return;
        }
        if (err) Log.warn("Streaming speech failed, falling back to per-sentence requests", { requestId: this.requestId, engine: this.engine.id, error: err instanceof Error ? err.message : String(err) });
        state.failed = true;
        this.streamDisabled = true;
        const items = [...state.sent];
        this.replay = (async () => {
            for (const item of items) {
                if (this.abort.signal.aborted) return;
                await this.speak(item.text, item.filler);
            }
        })().catch(error => this.fail(error));
    }

    private async pump(handle: StreamingSynthesis, state: StreamState): Promise<void> {
        const signal = this.abort.signal;
        try {
            for await (const item of handle.audio) {
                if (signal.aborted) return;
                const entry = state.sent[Math.min(state.entry, state.sent.length - 1)];
                const aligned = item.text;
                const text = aligned ?? entry?.text ?? "";
                const segment: Segment = { text: text.trim(), filler: entry?.filler ?? false, message: entry?.message ?? this.message, bytes: 0, sampleRate: handle.sampleRate, pcm: handle.format === "pcm_s16le", finished: true };
                this.segments.push(segment);
                if (aligned) {
                    state.alignedChars += aligned.length;
                    let covered = 0;
                    state.entry = 0;
                    for (const sent of state.sent) {
                        covered += sent.text.length + 1;
                        if (covered > state.alignedChars) break;
                        state.entry++;
                    }
                } else {
                    state.entry = Math.min(state.entry + 1, state.sent.length);
                    state.alignedChars = state.sent.slice(0, state.entry).reduce((n, t) => n + t.text.length + 1, 0);
                }
                if (!this.started) {
                    this.started = true;
                    this.sendJson({ type: "tts_start", id: uuid(), requestId: this.requestId, format: handle.format, sampleRate: handle.sampleRate, engine: this.engine.id, ...(handle.voice ? { voice: handle.voice } : {}) });
                }
                if (!(await this.emitAudio(item.audio, segment, segment.filler))) return;
            }
            if (state.alignedChars < state.chars) state.alignedChars = state.chars;
        } catch (err) {
            this.fallBackToRequests(state, err);
        }
    }

    private async emitAudio(chunk: Uint8Array, segment: Segment, filler: boolean): Promise<boolean> {
        const signal = this.abort.signal;
        for (let offset = 0; offset < chunk.length; offset += MAX_FRAME_BYTES) {
            if (signal.aborted) return false;
            await this.waitForDrain();
            if (signal.aborted) return false;
            const payload = chunk.subarray(offset, offset + MAX_FRAME_BYTES);
            if (!connectionManager.send(this.clientId, Buffer.from(encodeAudioFrame({ requestId: this.requestId, seq: this.seq++, payload })))) {
                this.abort.abort();
                return false;
            }
            segment.bytes += payload.length;
            this.lastAudioAt = Date.now();
            if (!this.firstAudioAt) {
                this.firstAudioAt = this.lastAudioAt;
                if (!filler) this.firstContentAudioAt = this.lastAudioAt;
                this.onFirstAudio?.({ at: this.firstAudioAt, filler });
            } else if (!filler && !this.firstContentAudioAt) {
                this.firstContentAudioAt = this.lastAudioAt;
                this.onFirstAudio?.({ at: this.firstContentAudioAt, filler: false });
            }
        }
        return true;
    }

    cancel(playedMs?: number): string {
        if (this.ended) return this.spokenAtClose;
        this.abort.abort();
        this.pending = "";
        this.finishing = true;
        this.spokenAtClose = this.spokenText(playedMs, "all");
        this.spokenLastAtClose = this.spokenText(playedMs, "last");
        this.close(true);
        return this.spokenAtClose;
    }

    spokenText(playedMs?: number, scope: "all" | "last" = "all"): string {
        const real = this.segments.filter(s => !s.filler);
        const lastMessage = real.length ? real[real.length - 1].message : 0;
        const wanted = (s: Segment) => !s.filler && (scope === "all" || s.message === lastMessage);
        if (playedMs === undefined) return this.segments.filter(s => wanted(s) && s.bytes > 0).map(s => s.text).join(" ");
        const out: string[] = [];
        let elapsed = 0;
        for (const s of this.segments) {
            const duration = this.durationOf(s);
            if (elapsed >= playedMs) break;
            if (wanted(s)) {
                if (elapsed + duration <= playedMs) out.push(s.text);
                else {
                    const partial = spokenWords(s.text, (playedMs - elapsed) / Math.max(1, duration));
                    if (partial) out.push(partial);
                }
            }
            elapsed += duration;
        }
        return out.join(" ");
    }

    private durationOf(s: Segment): number {
        if (s.pcm && s.sampleRate > 0 && s.bytes > 0) return Math.round((s.bytes / 2 / s.sampleRate) * 1000);
        return s.finished || s.bytes > 0 ? estimateSpeechMs(s.text) : 0;
    }

    private async speak(text: string, filler: boolean): Promise<void> {
        const signal = this.abort.signal;
        if (signal.aborted) return;
        const language = this.options.language ?? detectLanguage(text);
        const voice = this.options.voice ?? await this.voiceFor(language);
        const segment: Segment = { text, filler, message: this.message, bytes: 0, sampleRate: 0, pcm: this.options.format === "pcm_s16le", finished: false };
        this.segments.push(segment);
        const cacheKey = filler ? `${this.engine.id}|${voice ?? ""}|${this.options.format}|${this.options.sampleRate ?? 0}|${text}` : "";
        const cached = filler ? fillerCache.get(cacheKey) : undefined;
        const stream = cached
            ? { format: cached.format, sampleRate: cached.sampleRate, voice: cached.voice, chunks: (async function* () { for (const c of cached.chunks) yield c; })() }
            : await this.engine.synthesize({ text, voice, language, format: this.options.format, sampleRate: this.options.sampleRate, signal });
        if (signal.aborted) return;
        segment.sampleRate = stream.sampleRate;
        segment.pcm = stream.format === "pcm_s16le";
        if (!this.started) {
            this.started = true;
            this.sendJson({ type: "tts_start", id: uuid(), requestId: this.requestId, format: stream.format, sampleRate: stream.sampleRate, engine: this.engine.id, ...(stream.voice ? { voice: stream.voice } : {}) });
        }
        const collected: Uint8Array[] = [];
        for await (const chunk of stream.chunks) {
            if (signal.aborted) break;
            if (filler && !cached) collected.push(chunk);
            if (!(await this.emitAudio(chunk, segment, filler))) return;
        }
        segment.finished = true;
        if (filler && !cached && collected.length && !signal.aborted) {
            if (fillerCache.size >= FILLER_CACHE_LIMIT) fillerCache.delete(fillerCache.keys().next().value as string);
            fillerCache.set(cacheKey, { chunks: collected, format: stream.format, sampleRate: stream.sampleRate, voice: stream.voice });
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
        this.closedAt = Date.now();
        if (!cancelled) {
            this.spokenAtClose = this.spokenText(undefined, "all");
            this.spokenLastAtClose = this.spokenText(undefined, "last");
        }
        if (announce) {
            this.sendJson({
                type: "tts_end",
                id: uuid(),
                requestId: this.requestId,
                ...(cancelled ? { cancelled: true, spokenText: this.spokenAtClose } : {}),
                ...(error ? { error } : {}),
            });
        }
        this.onClosed();
    }

    private sendJson(payload: Record<string, unknown>): void {
        connectionManager.send(this.clientId, JSON.stringify(payload));
    }
}

class SpeechManager {
    private sessions = new Map<string, SpeechSession>();
    private closed = new Map<string, SpeechSession>();

    private countFor(clientId: string): number {
        let n = 0;
        for (const s of this.sessions.values()) if (s.clientId === clientId) n++;
        return n;
    }

    start(clientId: string, requestId: string, engine: TtsEngine, options: SpeechOptions, mode: FailureMode): SpeechSession | "duplicate" | "busy" {
        if (this.sessions.has(requestId)) return "duplicate";
        if (this.countFor(clientId) >= MAX_SESSIONS_PER_CLIENT) return "busy";
        const session = new SpeechSession(requestId, clientId, engine, options, mode, () => {
            if (this.sessions.get(requestId) !== session) return;
            this.sessions.delete(requestId);
            this.closed.set(requestId, session);
            if (this.closed.size > RETAIN_CLOSED_MAX) this.closed.delete(this.closed.keys().next().value as string);
        });
        this.sessions.set(requestId, session);
        return session;
    }

    get(requestId: string): SpeechSession | undefined {
        return this.sessions.get(requestId);
    }

    recent(requestId: string): SpeechSession | undefined {
        const session = this.closed.get(requestId);
        if (!session) return undefined;
        if (Date.now() - session.closedAt > RETAIN_CLOSED_MS) {
            this.closed.delete(requestId);
            return undefined;
        }
        return session;
    }

    append(requestId: string, delta: string): void {
        this.sessions.get(requestId)?.append(delta);
    }

    finish(requestId: string): void {
        this.sessions.get(requestId)?.finish();
    }

    cancel(requestId: string, clientId?: string, playedMs?: number): boolean {
        const session = this.sessions.get(requestId);
        if (!session || (clientId !== undefined && session.clientId !== clientId)) return false;
        session.cancel(playedMs);
        return true;
    }

    cancelClient(clientId: string): void {
        for (const session of [...this.sessions.values()]) if (session.clientId === clientId) session.cancel();
    }
}

const speechManager = new SpeechManager();
export default speechManager;
