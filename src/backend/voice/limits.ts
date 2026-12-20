export interface VoiceLimits {
    maxUtteranceSeconds: number;
    maxBytesPerSecond: number;
    idleTimeoutMs: number;
    maxTtsChars: number;
    audioFramesPerSecond: number;
    audioFrameBurst: number;
}

export const MAX_TTS_CHARS = 4000;

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function voiceLimits(env: NodeJS.ProcessEnv = process.env): VoiceLimits {
    const audioFramesPerSecond = positive(env, "JARVIS_WS_AUDIO_FRAMES_PER_SEC", 200);
    return {
        maxUtteranceSeconds: positive(env, "STT_MAX_SECONDS", 60),
        maxBytesPerSecond: positive(env, "STT_MAX_BYTES_PER_SEC", 192000),
        idleTimeoutMs: positive(env, "STT_IDLE_TIMEOUT_MS", 10000),
        maxTtsChars: MAX_TTS_CHARS,
        audioFramesPerSecond,
        audioFrameBurst: Math.max(positive(env, "JARVIS_WS_AUDIO_FRAME_BURST", 400), audioFramesPerSecond),
    };
}
