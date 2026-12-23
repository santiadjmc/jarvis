import { v4 as uuid } from "uuid";
import { decodeAudioFrame, validateMessage, type SttStartMessage, type SttStopMessage } from "../../shared/protocol";
import Log from "../Log";
import authService from "../auth/AuthService";
import connectionManager from "../server/ws/ConnectionManager";
import messageRouter from "../server/ws/MessageRouter";
import type { AuthenticatedClient } from "../types/ws";
import { pcmDurationMs } from "./audioUtil";
import { normalizeLanguage } from "./language";
import { voiceTurns } from "./VoiceTurn";
import { voiceLimits, type VoiceLimits } from "./limits";
import voiceRegistry from "./registry";
import { EngineUnavailableError, type SttEngine, type SttStream } from "./types";

const MAX_ACTIVE_PER_CLIENT = 2;

interface ActiveStt {
    requestId: string;
    clientId: string;
    message: SttStartMessage;
    limits: VoiceLimits;
    abort: AbortController;
    engine: SttEngine | null;
    stream: SttStream | null;
    queued: Uint8Array[];
    ready: Promise<boolean>;
    bytes: number;
    nextSeq: number;
    startedAt: number;
    idleTimer: ReturnType<typeof setTimeout> | null;
    closed: boolean;
}

function sendJson(clientId: string, payload: Record<string, unknown>): void {
    connectionManager.send(clientId, JSON.stringify(payload));
}

function sendError(clientId: string, code: string, message: string, requestId?: string): void {
    sendJson(clientId, { type: "error", id: uuid(), code, message, ...(requestId ? { requestId } : {}) });
}

class SttManager {
    private active = new Map<string, ActiveStt>();

    private key(clientId: string, requestId: string): string {
        return `${clientId}:${requestId}`;
    }

    private countFor(clientId: string): number {
        let n = 0;
        for (const a of this.active.values()) if (a.clientId === clientId) n++;
        return n;
    }

    start(client: AuthenticatedClient, message: SttStartMessage): void {
        const requestId = message.requestId;
        if (!authService.hasPermission(client.apiKeyId, "voice:send")) {
            Log.warn("Speech input rejected: missing voice:send permission", { clientId: client.id, role: client.role });
            sendError(client.id, "PERMISSION_DENIED", "This API key is not allowed to send audio.", requestId);
            return;
        }
        if (this.active.has(this.key(client.id, requestId))) {
            sendError(client.id, "DUPLICATE_REQUEST", "A speech request with this id is already active.", requestId);
            return;
        }
        if (this.countFor(client.id) >= MAX_ACTIVE_PER_CLIENT) {
            sendError(client.id, "STT_FAILED", "Too many speech requests are active on this connection.", requestId);
            return;
        }
        const entry: ActiveStt = {
            requestId,
            clientId: client.id,
            message,
            limits: voiceLimits(),
            abort: new AbortController(),
            engine: null,
            stream: null,
            queued: [],
            ready: Promise.resolve(false),
            bytes: 0,
            nextSeq: 0,
            startedAt: Date.now(),
            idleTimer: null,
            closed: false,
        };
        this.active.set(this.key(client.id, requestId), entry);
        this.armIdle(entry);
        entry.ready = this.open(client, entry);
    }

    private async open(client: AuthenticatedClient, entry: ActiveStt): Promise<boolean> {
        const message = entry.message;
        const resolved = await voiceRegistry.resolveStt(message.engine);
        if (entry.closed) return false;
        if (!("engine" in resolved)) {
            this.fail(entry, resolved.code, resolved.message);
            return false;
        }
        const engine = resolved.engine;
        if (!engine.encodings.includes(message.encoding)) {
            this.fail(entry, "AUDIO_FORMAT_UNSUPPORTED", `Engine ${engine.id} accepts ${engine.encodings.join(", ")} audio, not ${message.encoding}.`);
            return false;
        }
        try {
            entry.stream = engine.open({
                sampleRate: message.sampleRate,
                encoding: message.encoding,
                language: normalizeLanguage(message.language ?? process.env.STT_LANGUAGE),
                signal: entry.abort.signal,
                onPartial: (text) => {
                    if (!entry.closed) sendJson(client.id, { type: "stt_partial", id: uuid(), requestId: entry.requestId, text });
                },
                onError: (error) => {
                    Log.warn("Speech engine failed", { requestId: entry.requestId, engine: engine.id, error: error.message });
                    this.fail(entry, "STT_FAILED", "Speech recognition failed.");
                },
            });
        } catch (err: any) {
            if (err instanceof EngineUnavailableError) this.fail(entry, "STT_UNAVAILABLE", err.message);
            else {
                Log.warn("Speech engine could not start", { engine: engine.id, error: err?.message });
                this.fail(entry, "STT_FAILED", "Speech recognition could not start.");
            }
            return false;
        }
        entry.engine = engine;
        for (const chunk of entry.queued) entry.stream.push(chunk);
        entry.queued = [];
        return true;
    }

    private armIdle(entry: ActiveStt): void {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(() => {
            this.fail(entry, "STT_FAILED", `No audio received for ${Math.round(entry.limits.idleTimeoutMs / 1000)} s; send stt_stop when the utterance ends.`);
        }, entry.limits.idleTimeoutMs);
        entry.idleTimer.unref?.();
    }

    private elapsedAudioMs(entry: ActiveStt): number {
        if (entry.message.encoding === "pcm_s16le") return pcmDurationMs(entry.bytes, entry.message.sampleRate);
        return Date.now() - entry.startedAt;
    }

    onBinary(client: AuthenticatedClient, data: Uint8Array): void {
        const decoded = decodeAudioFrame(data);
        if (!decoded.ok) {
            sendError(client.id, "INVALID_BINARY", decoded.error);
            return;
        }
        const { frame } = decoded;
        const entry = this.active.get(this.key(client.id, frame.requestId));
        if (!entry || entry.closed) return;
        if (frame.seq !== entry.nextSeq) {
            this.fail(entry, "STT_FAILED", `Audio frames must be numbered 0, 1, 2... in order (expected ${entry.nextSeq}, got ${frame.seq}).`);
            return;
        }
        entry.nextSeq++;
        entry.bytes += frame.payload.length;
        const maxMs = entry.limits.maxUtteranceSeconds * 1000;
        if (this.elapsedAudioMs(entry) > maxMs || entry.bytes > entry.limits.maxUtteranceSeconds * entry.limits.maxBytesPerSecond) {
            this.fail(entry, "AUDIO_TOO_LONG", `An utterance can be at most ${entry.limits.maxUtteranceSeconds} seconds long.`);
            return;
        }
        this.armIdle(entry);
        if (frame.payload.length === 0) return;
        if (entry.stream) entry.stream.push(frame.payload);
        else entry.queued.push(Buffer.from(frame.payload));
    }

    async stop(client: AuthenticatedClient, message: SttStopMessage): Promise<void> {
        const stopAt = Date.now();
        const entry = this.active.get(this.key(client.id, message.requestId));
        if (!entry || entry.closed) {
            sendError(client.id, "STT_FAILED", "No active speech request with this id.", message.requestId);
            return;
        }
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        const opened = await entry.ready;
        if (!opened || entry.closed || !entry.stream || !entry.engine) return;
        let text: string;
        try {
            text = (await entry.stream.finish()).trim();
        } catch (err: any) {
            Log.warn("Speech recognition failed", { requestId: entry.requestId, engine: entry.engine.id, error: err?.message });
            this.fail(entry, "STT_FAILED", "Speech recognition failed.");
            return;
        }
        if (entry.closed) return;
        const autoSend = entry.message.autoSend === true && text.length > 0;
        const durationMs = entry.message.encoding === "pcm_s16le" ? pcmDurationMs(entry.bytes, entry.message.sampleRate) : Date.now() - entry.startedAt;
        const engineId = entry.engine.id;
        const finalAt = Date.now();
        this.release(entry);
        sendJson(client.id, { type: "stt_final", id: uuid(), requestId: entry.requestId, text, durationMs, engine: engineId, ...(entry.message.autoSend === true ? { sent: autoSend } : {}) });
        if (autoSend) {
            voiceTurns.noteStt(entry.requestId, { stopAt, finalAt, latency: entry.message.latency === true });
            this.submitChat(client, entry.message, text);
        }
    }

    private submitChat(client: AuthenticatedClient, message: SttStartMessage, text: string): void {
        const parsed = validateMessage({
            type: "chat",
            id: message.requestId,
            content: text,
            ...(message.sessionId ? { sessionId: message.sessionId } : {}),
            voice: true,
            ...(message.speak ? { speak: true, ...(message.speech ? { speech: message.speech } : {}) } : {}),
            ...(message.latency ? { latency: true } : {}),
            timestamp: Date.now(),
        });
        if (!parsed.success) {
            sendError(client.id, "VALIDATION_ERROR", parsed.error, message.requestId);
            return;
        }
        void messageRouter.route(client, parsed.data);
    }

    cancel(clientId: string, requestId: string): void {
        const entry = this.active.get(this.key(clientId, requestId));
        if (entry) this.release(entry);
    }

    cancelClient(clientId: string): void {
        for (const entry of [...this.active.values()]) if (entry.clientId === clientId) this.release(entry);
    }

    fail(entry: ActiveStt, code: string, message: string): void {
        if (entry.closed) return;
        this.release(entry);
        sendError(entry.clientId, code, message, entry.requestId);
    }

    failRequest(clientId: string, requestId: string, code: string, message: string): boolean {
        const entry = this.active.get(this.key(clientId, requestId));
        if (!entry || entry.closed) return false;
        this.fail(entry, code, message);
        return true;
    }

    private release(entry: ActiveStt): void {
        if (entry.closed) return;
        entry.closed = true;
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.abort.abort();
        this.active.delete(this.key(entry.clientId, entry.requestId));
        try {
            entry.stream?.abort();
        } catch (err: any) {
            Log.debug("Speech stream abort failed", { requestId: entry.requestId, error: err?.message });
        }
    }
}

const sttManager = new SttManager();
export default sttManager;
