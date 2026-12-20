import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getDb } from "../db/connection";
import { createRepositories } from "../db/repositories";
import { pruneCacheDir, retentionSettings, runHousekeeping } from "../utils/housekeeping";


const DAY = 24 * 60 * 60 * 1000;

function cacheDir(files: Array<{ name: string; bytes: number; ageDays: number }>, now: number): string {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-cache-"));
    for (const f of files) {
        const path = join(dir, f.name);
        writeFileSync(path, Buffer.alloc(f.bytes, 1));
        const t = new Date(now - f.ageDays * DAY);
        utimesSync(path, t, t);
    }
    return dir;
}

test("retention defaults keep history forever, subagent runs 30 days, speech cache 30 days and 200 MB", () => {
    assert.deepEqual(retentionSettings({}), { historyDays: 0, subagentRunDays: 30, ttsCacheDays: 30, ttsCacheMaxBytes: 200 * 1024 * 1024 });
    assert.deepEqual(retentionSettings({ JARVIS_HISTORY_RETENTION_DAYS: "90", JARVIS_SUBAGENT_RETENTION_DAYS: "0", TTS_CACHE_MAX_AGE_DAYS: "7", TTS_CACHE_MAX_MB: "1" }), { historyDays: 90, subagentRunDays: 0, ttsCacheDays: 7, ttsCacheMaxBytes: 1024 * 1024 });
    assert.equal(retentionSettings({ JARVIS_HISTORY_RETENTION_DAYS: "abc" }).historyDays, 0);
});

test("the speech cache drops expired files and then the oldest ones beyond the size cap", async () => {
    const now = Date.now();
    const dir = cacheDir([
        { name: "old.wav", bytes: 100, ageDays: 40 },
        { name: "a.wav", bytes: 400, ageDays: 5 },
        { name: "b.wav", bytes: 400, ageDays: 3 },
        { name: "c.wav", bytes: 400, ageDays: 1 },
        { name: "note.txt", bytes: 999, ageDays: 90 },
    ], now);
    const result = await pruneCacheDir(dir, { maxAgeMs: 30 * DAY, maxBytes: 900, now });
    assert.equal(result.removed, 2);
    assert.equal(result.remainingBytes, 800);
    assert.deepEqual(readdirSync(dir).sort(), ["b.wav", "c.wav", "note.txt"]);
    const none = await pruneCacheDir(dir, { maxAgeMs: 0, maxBytes: 0, now });
    assert.equal(none.removed, 0);
    assert.deepEqual(await pruneCacheDir(join(dir, "missing"), { maxAgeMs: DAY, maxBytes: 1, now }), { removed: 0, freedBytes: 0, remainingBytes: 0 });
    rmSync(dir, { recursive: true, force: true });
});

test("housekeeping prunes old conversations only when a retention is set, and finished subagent runs by age", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "jarvis-hk-"));
    const prevDir = process.env.JARVIS_DATA_DIR;
    process.env.JARVIS_DATA_DIR = dataDir;
    closeDb();
    try {
        const now = Date.now();
        const r = createRepositories(getDb());
        r.db.prepare("INSERT INTO conversations (id, session_id, client_id, created_at, updated_at, message_count) VALUES ('old', 's1', 'k', ?, ?, 0)").run(now - 100 * DAY, now - 100 * DAY);
        r.db.prepare("INSERT INTO conversations (id, session_id, client_id, created_at, updated_at, message_count) VALUES ('new', 's2', 'k', ?, ?, 0)").run(now - DAY, now - DAY);
        const run = (id: string, status: string, age: number) => r.db.prepare("INSERT INTO subagent_runs (id, agent, task, status, created_at, finished_at) VALUES (?, 'a', 't', ?, ?, ?)").run(id, status, now - age * DAY, status === "running" ? null : now - age * DAY);
        run("done-old", "succeeded", 60);
        run("done-new", "succeeded", 2);
        run("running-old", "running", 60);

        const keep = await runHousekeeping(now, { historyDays: 0, subagentRunDays: 30, ttsCacheDays: 0, ttsCacheMaxBytes: 0 });
        assert.equal(keep.history, 0);
        assert.equal(keep.subagentRuns, 1);
        assert.equal((r.db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as any).n, 2);
        assert.deepEqual((r.db.prepare("SELECT id FROM subagent_runs ORDER BY id").all() as any[]).map(x => x.id), ["done-new", "running-old"]);

        const prune = await runHousekeeping(now, { historyDays: 30, subagentRunDays: 0, ttsCacheDays: 0, ttsCacheMaxBytes: 0 });
        assert.equal(prune.history, 1);
        assert.deepEqual((r.db.prepare("SELECT id FROM conversations").all() as any[]).map(x => x.id), ["new"]);
    } finally {
        closeDb();
        if (prevDir === undefined) delete process.env.JARVIS_DATA_DIR; else process.env.JARVIS_DATA_DIR = prevDir;
        rmSync(dataDir, { recursive: true, force: true });
    }
});
