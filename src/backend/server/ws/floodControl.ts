import { voiceLimits } from "../../voice/limits";

export interface FloodLimits {
    ratePerSecond: number;
    burst: number;
    maxTurns: number;
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function floodLimits(env: NodeJS.ProcessEnv = process.env): FloodLimits {
    const ratePerSecond = envInt(env, "JARVIS_WS_RATE_PER_SEC", 20);
    const burst = Math.max(envInt(env, "JARVIS_WS_RATE_BURST", 60), ratePerSecond);
    return { ratePerSecond, burst, maxTurns: envInt(env, "JARVIS_WS_MAX_TURNS", 4) };
}

export const EXEMPT_TYPES: ReadonlySet<string> = new Set(["ping", "cancel", "tool_response", "tool_execute_result", "stt_stop", "stt_cancel", "tts_cancel", "barge_in"]);

export function peekType(raw: string): string | undefined {
    const m = raw.slice(0, 512).match(/"type"\s*:\s*"([a-z_]{1,40})"/);
    return m?.[1];
}

export function peekId(raw: string): string | undefined {
    const m = raw.slice(0, 512).match(/"id"\s*:\s*"([^"\\]{1,128})"/);
    return m?.[1];
}

export type FloodVerdict =
    | { action: "allow" }
    | { action: "reject"; retryAfterMs: number; reply: boolean }
    | { action: "close" }
    | { action: "drop" };

const STRIKE_WINDOW_MS = 10_000;
const REPLY_INTERVAL_MS = 1_000;

export class FloodGuard {
    private tokens: number;
    private refilledAt: number;
    private strikes = 0;
    private strikeWindowStart = Number.NEGATIVE_INFINITY;
    private lastReplyAt = Number.NEGATIVE_INFINITY;
    private closing = false;

    constructor(private readonly limits: FloodLimits, private readonly now: () => number = Date.now) {
        this.tokens = limits.burst;
        this.refilledAt = this.now();
    }

    get enabled(): boolean {
        return this.limits.ratePerSecond > 0;
    }

    check(exemptType?: string): FloodVerdict {
        if (!this.enabled) return { action: "allow" };
        if (this.closing) return { action: "drop" };
        const t = this.now();
        const elapsed = Math.max(0, t - this.refilledAt);
        this.tokens = Math.min(this.limits.burst, this.tokens + (elapsed / 1000) * this.limits.ratePerSecond);
        this.refilledAt = t;
        if (this.tokens >= 1) {
            this.tokens -= 1;
            return { action: "allow" };
        }
        if (exemptType && EXEMPT_TYPES.has(exemptType)) return { action: "allow" };
        if (t - this.strikeWindowStart > STRIKE_WINDOW_MS) {
            this.strikeWindowStart = t;
            this.strikes = 0;
        }
        this.strikes++;
        if (this.strikes > this.limits.burst * 2) {
            this.closing = true;
            return { action: "close" };
        }
        const reply = t - this.lastReplyAt >= REPLY_INTERVAL_MS;
        if (reply) this.lastReplyAt = t;
        const retryAfterMs = Math.ceil(((1 - this.tokens) / this.limits.ratePerSecond) * 1000);
        return { action: "reject", retryAfterMs, reply };
    }
}

export interface AudioLimits {
    framesPerSecond: number;
    frameBurst: number;
    bytesPerSecond: number;
    byteBurst: number;
}

export function audioLimits(env: NodeJS.ProcessEnv = process.env): AudioLimits {
    const v = voiceLimits(env);
    return {
        framesPerSecond: v.audioFramesPerSecond,
        frameBurst: v.audioFrameBurst,
        bytesPerSecond: v.maxBytesPerSecond,
        byteBurst: v.maxBytesPerSecond * 2,
    };
}

export class AudioGuard {
    private frameTokens: number;
    private byteTokens: number;
    private refilledAt: number;
    private strikes = 0;
    private strikeWindowStart = Number.NEGATIVE_INFINITY;
    private lastReplyAt = Number.NEGATIVE_INFINITY;
    private closing = false;

    constructor(private readonly limits: AudioLimits, private readonly now: () => number = Date.now) {
        this.frameTokens = limits.frameBurst;
        this.byteTokens = limits.byteBurst;
        this.refilledAt = this.now();
    }

    check(bytes: number): FloodVerdict {
        if (this.closing) return { action: "drop" };
        const t = this.now();
        const seconds = Math.max(0, t - this.refilledAt) / 1000;
        this.refilledAt = t;
        this.frameTokens = Math.min(this.limits.frameBurst, this.frameTokens + seconds * this.limits.framesPerSecond);
        this.byteTokens = Math.min(this.limits.byteBurst, this.byteTokens + seconds * this.limits.bytesPerSecond);
        if (this.frameTokens >= 1 && this.byteTokens >= bytes) {
            this.frameTokens -= 1;
            this.byteTokens -= bytes;
            return { action: "allow" };
        }
        if (t - this.strikeWindowStart > STRIKE_WINDOW_MS) {
            this.strikeWindowStart = t;
            this.strikes = 0;
        }
        this.strikes++;
        if (this.strikes > this.limits.frameBurst) {
            this.closing = true;
            return { action: "close" };
        }
        const reply = t - this.lastReplyAt >= REPLY_INTERVAL_MS;
        if (reply) this.lastReplyAt = t;
        const waitFrames = this.frameTokens >= 1 ? 0 : (1 - this.frameTokens) / this.limits.framesPerSecond;
        const waitBytes = this.byteTokens >= bytes ? 0 : (bytes - this.byteTokens) / this.limits.bytesPerSecond;
        return { action: "reject", retryAfterMs: Math.ceil(Math.max(waitFrames, waitBytes) * 1000), reply };
    }
}
