import { v4 as uuid } from "uuid";
import Log from "../Log";
import { replyLanguage } from "../ai/persona";
import connectionManager from "../server/ws/ConnectionManager";
import { fillerPhrase } from "./fillers";
import type { SpeechSession } from "./SpeechStreamer";

type Env = Record<string, string | undefined>;

export interface VoiceFlowConfig {
    fillers: boolean;
    lateMs: number;
    toolMs: number;
    stillMs: number;
    confirm: boolean;
}

function flag(value: string | undefined, fallback: boolean): boolean {
    if (value === undefined || value.trim() === "") return fallback;
    return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function ms(value: string | undefined, fallback: number): number {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function voiceFlowConfig(env: Env = process.env): VoiceFlowConfig {
    return {
        fillers: flag(env.JARVIS_VOICE_FILLERS, true),
        lateMs: ms(env.JARVIS_VOICE_FILLER_MS, 900),
        toolMs: ms(env.JARVIS_VOICE_TOOL_FILLER_MS, 700),
        stillMs: ms(env.JARVIS_VOICE_STILL_FILLER_MS, 6000),
        confirm: flag(env.JARVIS_VOICE_CONFIRM, true),
    };
}

export interface SttMarks {
    stopAt: number;
    finalAt: number;
    latency?: boolean;
}

export interface TurnTimings {
    requestId: string;
    sttFinalMs?: number;
    chatStartMs?: number;
    firstTokenMs?: number;
    firstChunkMs?: number;
    firstAudioMs?: number;
    contentAudioMs?: number;
    totalMs?: number;
    model?: string;
    engine?: string;
    filler?: boolean;
}

export interface VoiceTurnInit {
    requestId: string;
    clientId: string;
    conversationId: string;
    userText: string;
    language?: "en" | "es";
    model?: string;
    latency?: boolean;
    session: () => SpeechSession | undefined;
    say: (text: string) => boolean;
    config?: VoiceFlowConfig;
    env?: Env;
    now?: () => number;
}

export class VoiceTurn {
    readonly requestId: string;
    readonly clientId: string;
    readonly conversationId: string;
    readonly language: "en" | "es";
    readonly startedAt: number;
    readonly config: VoiceFlowConfig;
    model?: string;
    private readonly init: VoiceTurnInit;
    private readonly env: Env;
    private readonly now: () => number;
    private readonly base: number;
    private readonly sttFinalMs?: number;
    private readonly chatStartMs: number;
    private latencyOptIn: boolean;
    private lateTimer: NodeJS.Timeout | null = null;
    private toolTimer: NodeJS.Timeout | null = null;
    private stillTimer: NodeJS.Timeout | null = null;
    private firstTokenAt = 0;
    private contentAudioAt = 0;
    private anyAudioAt = 0;
    private fillerFirst = false;
    private reported = false;
    private ended = false;
    private toolsRunning = 0;
    private stillSent = false;
    fillersSpoken = 0;

    constructor(init: VoiceTurnInit, marks?: SttMarks) {
        this.init = init;
        this.requestId = init.requestId;
        this.clientId = init.clientId;
        this.conversationId = init.conversationId;
        this.env = init.env ?? process.env;
        this.now = init.now ?? Date.now;
        this.config = init.config ?? voiceFlowConfig(this.env);
        this.model = init.model;
        this.language = init.language ?? replyLanguage(init.userText);
        this.startedAt = this.now();
        this.base = marks ? marks.stopAt : this.startedAt;
        this.sttFinalMs = marks ? Math.max(0, marks.finalAt - marks.stopAt) : undefined;
        this.chatStartMs = Math.max(0, this.startedAt - this.base);
        this.latencyOptIn = init.latency === true || marks?.latency === true;
        if (this.config.fillers && this.config.lateMs >= 0) {
            this.lateTimer = setTimeout(() => this.lateFiller(), this.config.lateMs);
            this.lateTimer.unref?.();
        }
    }

    attach(): void {
        const session = this.init.session();
        if (session) session.onFirstAudio = info => this.onAudio(info.filler);
    }

    private lateFiller(): void {
        this.lateTimer = null;
        if (this.ended || this.toolsRunning > 0) return;
        const session = this.init.session();
        if (session && (session.audioStarted || session.hasQueuedSpeech)) return;
        if (this.firstTokenAt && session) return;
        this.speak(fillerPhrase("late", this.language, this.env));
    }

    private speak(text: string): void {
        if (this.init.say(text)) this.fillersSpoken++;
    }

    onFirstToken(): void {
        if (!this.firstTokenAt) this.firstTokenAt = this.now();
        if (this.lateTimer) {
            clearTimeout(this.lateTimer);
            this.lateTimer = null;
        }
    }

    onToolStart(name: string): void {
        if (this.ended) return;
        this.toolsRunning++;
        if (!this.config.fillers || this.toolsRunning > 1) return;
        this.clearToolTimers();
        this.toolTimer = setTimeout(() => {
            this.toolTimer = null;
            if (this.ended || this.toolsRunning === 0) return;
            const session = this.init.session();
            if (session && (session.speakingFor < this.config.toolMs || session.hasQueuedSpeech)) return;
            this.speak(fillerPhrase("tool", this.language, this.env, name));
        }, this.config.toolMs);
        this.toolTimer.unref?.();
        if (!this.stillSent) {
            this.stillTimer = setTimeout(() => {
                this.stillTimer = null;
                if (this.ended || this.toolsRunning === 0 || this.stillSent) return;
                const session = this.init.session();
                if (session && (session.speakingFor < this.config.stillMs || session.hasQueuedSpeech)) return;
                this.stillSent = true;
                this.speak(fillerPhrase("still", this.language, this.env));
            }, this.config.stillMs);
            this.stillTimer.unref?.();
        }
    }

    onToolEnd(): void {
        if (this.toolsRunning > 0) this.toolsRunning--;
        if (this.toolsRunning === 0) this.clearToolTimers();
    }

    private clearToolTimers(): void {
        if (this.toolTimer) clearTimeout(this.toolTimer);
        if (this.stillTimer) clearTimeout(this.stillTimer);
        this.toolTimer = null;
        this.stillTimer = null;
    }

    onAudio(filler: boolean): void {
        const at = this.now();
        if (!this.anyAudioAt) {
            this.anyAudioAt = at;
            this.fillerFirst = filler;
        }
        if (!filler && !this.contentAudioAt) {
            this.contentAudioAt = at;
            this.report();
        }
    }

    timings(): TurnTimings {
        const session = this.init.session();
        const rel = (at: number) => (at ? Math.max(0, at - this.base) : undefined);
        return {
            requestId: this.requestId,
            sttFinalMs: this.sttFinalMs,
            chatStartMs: this.chatStartMs,
            firstTokenMs: rel(this.firstTokenAt),
            firstChunkMs: rel(session?.firstChunkAt ?? 0),
            firstAudioMs: rel(this.anyAudioAt),
            contentAudioMs: rel(this.contentAudioAt),
            totalMs: Math.max(0, this.now() - this.base),
            model: this.model,
            engine: session?.engineId,
            filler: this.anyAudioAt ? this.fillerFirst : undefined,
        };
    }

    report(): void {
        if (this.reported) return;
        this.reported = true;
        const timings = this.timings();
        Log.info("Voice turn latency", { ...timings });
        if (this.latencyOptIn) {
            const defined = Object.fromEntries(Object.entries(timings).filter(([, v]) => v !== undefined));
            connectionManager.send(this.clientId, JSON.stringify({ type: "latency", id: uuid(), ...defined }));
        }
    }

    end(): void {
        if (this.ended) return;
        this.ended = true;
        if (this.lateTimer) clearTimeout(this.lateTimer);
        this.lateTimer = null;
        this.clearToolTimers();
        if (!this.reported && (this.firstTokenAt || this.anyAudioAt)) this.report();
    }
}

const MAX_TURNS = 200;
const TURN_TTL_MS = 10 * 60 * 1000;

class VoiceTurns {
    private marks = new Map<string, SttMarks & { at: number }>();
    private turns = new Map<string, VoiceTurn>();

    noteStt(requestId: string, marks: SttMarks): void {
        this.marks.set(requestId, { ...marks, at: Date.now() });
        if (this.marks.size > MAX_TURNS) this.marks.delete(this.marks.keys().next().value as string);
    }

    begin(init: VoiceTurnInit): VoiceTurn {
        const marks = this.marks.get(init.requestId);
        this.marks.delete(init.requestId);
        const turn = new VoiceTurn(init, marks);
        this.turns.set(init.requestId, turn);
        if (this.turns.size > MAX_TURNS) {
            const oldest = this.turns.keys().next().value as string;
            this.turns.get(oldest)?.end();
            this.turns.delete(oldest);
        }
        const timer = setTimeout(() => this.drop(init.requestId), TURN_TTL_MS);
        timer.unref?.();
        return turn;
    }

    get(requestId: string): VoiceTurn | undefined {
        return this.turns.get(requestId);
    }

    end(requestId: string): void {
        this.turns.get(requestId)?.end();
    }

    drop(requestId: string): void {
        this.turns.get(requestId)?.end();
        this.turns.delete(requestId);
    }

    reset(): void {
        for (const turn of this.turns.values()) turn.end();
        this.turns.clear();
        this.marks.clear();
    }
}

export const voiceTurns = new VoiceTurns();
