import { readdir, stat, unlink } from "fs/promises";
import { join } from "path";
import { dataDir } from "../config/jarvisConfig";
import { repos } from "../db/repositories";
import Log from "../Log";

const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface RetentionSettings {
    historyDays: number;
    subagentRunDays: number;
    ttsCacheDays: number;
    ttsCacheMaxBytes: number;
}

function envNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
    const raw = env[name];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function retentionSettings(env: NodeJS.ProcessEnv = process.env): RetentionSettings {
    return {
        historyDays: envNumber(env, "JARVIS_HISTORY_RETENTION_DAYS", 0),
        subagentRunDays: envNumber(env, "JARVIS_SUBAGENT_RETENTION_DAYS", 30),
        ttsCacheDays: envNumber(env, "TTS_CACHE_MAX_AGE_DAYS", 30),
        ttsCacheMaxBytes: Math.round(envNumber(env, "TTS_CACHE_MAX_MB", 200) * 1024 * 1024),
    };
}

export interface CachePruneResult {
    removed: number;
    freedBytes: number;
    remainingBytes: number;
}

export async function pruneCacheDir(dir: string, opts: { maxAgeMs: number; maxBytes: number; now?: number; extension?: string }): Promise<CachePruneResult> {
    const now = opts.now ?? Date.now();
    const extension = opts.extension ?? ".wav";
    let names: string[];
    try {
        names = await readdir(dir);
    } catch {
        return { removed: 0, freedBytes: 0, remainingBytes: 0 };
    }
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const name of names) {
        if (!name.endsWith(extension)) continue;
        const path = join(dir, name);
        try {
            const s = await stat(path);
            if (s.isFile()) files.push({ path, size: s.size, mtimeMs: s.mtimeMs });
        } catch { continue; }
    }
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = files.reduce((n, f) => n + f.size, 0);
    let removed = 0;
    let freed = 0;
    for (const f of files) {
        const tooOld = opts.maxAgeMs > 0 && now - f.mtimeMs > opts.maxAgeMs;
        const tooBig = opts.maxBytes > 0 && total > opts.maxBytes;
        if (!tooOld && !tooBig) break;
        try {
            await unlink(f.path);
            removed++;
            freed += f.size;
            total -= f.size;
        } catch { continue; }
    }
    return { removed, freedBytes: freed, remainingBytes: total };
}

export interface HousekeepingResult {
    history: number;
    subagentRuns: number;
    ttsCache: CachePruneResult;
}

export async function runHousekeeping(now: number = Date.now(), settings: RetentionSettings = retentionSettings(), env: NodeJS.ProcessEnv = process.env): Promise<HousekeepingResult> {
    const { conversations, subagentRuns } = repos();
    const history = settings.historyDays > 0 ? conversations.pruneOlderThan(now - settings.historyDays * DAY_MS) : 0;
    const runs = settings.subagentRunDays > 0 ? subagentRuns.pruneFinishedBefore(now - settings.subagentRunDays * DAY_MS) : 0;
    const ttsCache = await pruneCacheDir(join(dataDir(env), "tts"), { maxAgeMs: settings.ttsCacheDays * DAY_MS, maxBytes: settings.ttsCacheMaxBytes, now });
    return { history, subagentRuns: runs, ttsCache };
}

export function startHousekeeping(): () => void {
    const run = () => {
        runHousekeeping().then(r => {
            if (r.history || r.subagentRuns || r.ttsCache.removed) Log.info("Housekeeping removed old data", { conversations: r.history, subagentRuns: r.subagentRuns, ttsFiles: r.ttsCache.removed });
        }).catch(err => Log.warn("Housekeeping failed", { error: err?.message }));
    };
    run();
    const timer = setInterval(run, RUN_INTERVAL_MS);
    timer.unref();
    return () => clearInterval(timer);
}
