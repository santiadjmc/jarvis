import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, runMigrations } from "../db/migrations";
import { validateMessage } from "../../shared/protocol";
import { openDatabase } from "../db/connection";
import { createRepositories } from "../db/repositories";
import { SubagentManager, type ExecutionContext, type SubagentEvent } from "../agent/Subagent/subagentRunner";

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));

function fresh() {
    const db = openDatabase(":memory:");
    const repo = createRepositories(db).subagentRuns;
    return { repo, mgr: new SubagentManager(() => repo) };
}
function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    const prev: Record<string, string | undefined> = {};
    for (const k of Object.keys(vars)) { prev[k] = process.env[k]; process.env[k] = vars[k]; }
    return fn().finally(() => { for (const k of Object.keys(vars)) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; } });
}

test("lifecycle: queued -> running -> succeeded, persisted with input, output, model, usage, duration, events", async () => {
    const { mgr, repo } = fresh();
    const events: SubagentEvent[] = [];
    mgr.onEvent(e => events.push(e));
    mgr.setExecutor(async ctx => {
        ctx.emit({ event: "progress", delta: "hi" });
        await tick(15);
        return { output: "the report", model: "p/m", promptTokens: 11, completionTokens: 7, steps: 2 };
    });
    const sub = mgr.submit({ instructions: "do it", clientId: "c1", mode: "sync" });
    assert.ok(sub.ok);
    assert.equal(sub.run.status, "running"); // slot was free, started immediately
    const done = await mgr.wait(sub.run.id);
    assert.equal(done!.status, "succeeded");
    const row = repo.get(sub.run.id)!;
    assert.equal(row.task, "do it");
    assert.equal(row.result, "the report");
    assert.equal(row.model, "p/m");
    assert.equal(row.promptTokens, 11);
    assert.equal(row.completionTokens, 7);
    assert.equal(row.steps, 2);
    assert.equal(row.mode, "sync");
    assert.ok(done!.durationMs! >= 10);
    assert.deepEqual(events.map(e => e.event), ["queued", "started", "progress", "completed"]);
    assert.equal(events.at(-1)!.result, "the report");
    assert.ok(events.every(e => e.v === 1 && e.runId === sub.run.id));
});

test("an executor error marks the run failed with the message", async () => {
    const { mgr, repo } = fresh();
    mgr.setExecutor(async () => { throw new Error("provider exploded"); });
    const sub = mgr.submit({ instructions: "x" });
    assert.ok(sub.ok);
    const done = await mgr.wait(sub.run.id);
    assert.equal(done!.status, "failed");
    assert.equal(repo.get(sub.run.id)!.error, "provider exploded");
});

test("cancel aborts the signal, ignores a late result, and survives double cancel", async () => {
    const { mgr, repo } = fresh();
    let seen: ExecutionContext | undefined;
    mgr.setExecutor(ctx => new Promise(resolve => {
        seen = ctx;
        ctx.signal.addEventListener("abort", () => setTimeout(() => resolve({ output: "too late" }), 5));
    }));
    const sub = mgr.submit({ instructions: "long" });
    assert.ok(sub.ok);
    await tick();
    assert.equal(mgr.cancel(sub.run.id, "stop"), true);
    assert.equal(seen!.signal.aborted, true);
    await tick(20);
    const row = repo.get(sub.run.id)!;
    assert.equal(row.status, "cancelled");
    assert.equal(row.result, null, "late executor output must not overwrite the cancel");
    assert.equal(mgr.cancel(sub.run.id), false);
});

test("cancelling a queued run removes it before it ever starts; cancelling a parent cancels children", async () => {
    await withEnv({ JARVIS_MAX_SUBAGENTS: "1" }, async () => {
        const { mgr, repo } = fresh();
        const started: string[] = [];
        mgr.setExecutor(ctx => new Promise(() => { started.push(ctx.run.id); }));
        const a = mgr.submit({ instructions: "a" });
        const b = mgr.submit({ instructions: "b" });
        assert.ok(a.ok && b.ok);
        assert.equal(b.run.status, "queued");
        assert.equal(mgr.cancel(b.run.id), true);
        assert.equal(repo.get(b.run.id)!.status, "cancelled");
        assert.equal(repo.get(b.run.id)!.startedAt, null);
        // child rows are cancelled together with their parent
        const child = repo.create({ agent: "default", task: "kid", parentRunId: a.run.id });
        assert.equal(mgr.cancel(a.run.id), true);
        assert.equal(repo.get(child.id)!.status, "cancelled");
        assert.deepEqual(started, [a.run.id]);
    });
});

test("timeout ends a hung run with status timeout and aborts it", async () => {
    const { mgr, repo } = fresh();
    let aborted = false;
    mgr.setExecutor(ctx => new Promise(() => { ctx.signal.addEventListener("abort", () => { aborted = true; }); }));
    const sub = mgr.submit({ instructions: "hang", timeoutMs: 40 });
    assert.ok(sub.ok);
    const done = await mgr.wait(sub.run.id);
    assert.equal(done!.status, "timeout");
    assert.match(repo.get(sub.run.id)!.error!, /Timed out/);
    assert.equal(aborted, true);
});

test("concurrency limit: extra runs queue, never more than the limit run at once, queue overflow is rejected", async () => {
    await withEnv({ JARVIS_MAX_SUBAGENTS: "2", JARVIS_SUBAGENT_QUEUE_MAX: "2" }, async () => {
        const { mgr } = fresh();
        let active = 0;
        let peak = 0;
        mgr.setExecutor(async () => {
            active++; peak = Math.max(peak, active);
            await tick(15);
            active--;
            return { output: "ok" };
        });
        const subs = [1, 2, 3, 4].map(i => mgr.submit({ instructions: `t${i}` }));
        assert.ok(subs.every(s => s.ok));
        assert.deepEqual(mgr.activeCount(), { running: 2, queued: 2 });
        const rejected = mgr.submit({ instructions: "t5" });
        assert.equal(rejected.ok, false);
        assert.equal(!rejected.ok && rejected.reason, "capacity");
        const results = await Promise.all(subs.map(s => mgr.wait((s as any).run.id)));
        assert.ok(results.every(r => r!.status === "succeeded"));
        assert.equal(peak, 2);
    });
});

test("external-origin runs are capped separately", async () => {
    await withEnv({ JARVIS_TAINTED_SUBAGENT_MAX: "1" }, async () => {
        const { mgr } = fresh();
        mgr.setExecutor(() => new Promise(() => {}));
        assert.ok(mgr.submit({ instructions: "a", origin: "external", originSources: ["fetch_url"] }).ok);
        const second = mgr.submit({ instructions: "b", origin: "external" });
        assert.equal(second.ok, false);
        assert.match(!second.ok ? second.error : "", /limited to 1/);
        assert.ok(mgr.submit({ instructions: "c", origin: "user" }).ok);
        mgr.cancelAll();
    });
});

test("nested delegation needs canSpawn on the parent agent and respects the depth cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-agents-"));
    mkdirSync(join(dir, "agents"));
    writeFileSync(join(dir, "agents", "boss.json"), JSON.stringify({ id: "boss", name: "Boss", description: "spawns", canSpawn: true }));
    writeFileSync(join(dir, "agents", "worker.json"), JSON.stringify({ id: "worker", name: "Worker", description: "works" }));
    const prev = process.env.JARVIS_DATA_DIR;
    process.env.JARVIS_DATA_DIR = dir;
    try {
        await withEnv({ JARVIS_SUBAGENT_MAX_DEPTH: "1" }, async () => {
            const { mgr } = fresh();
            mgr.setExecutor(() => new Promise(() => {}));
            const worker = mgr.submit({ instructions: "w", agentId: "worker" });
            assert.ok(worker.ok);
            const denied = mgr.submit({ instructions: "x", parentRunId: worker.run.id });
            assert.equal(!denied.ok && denied.reason, "not_allowed");
            const boss = mgr.submit({ instructions: "b", agentId: "boss" });
            assert.ok(boss.ok);
            const child = mgr.submit({ instructions: "c", parentRunId: boss.run.id, agentId: "boss" });
            assert.ok(child.ok);
            assert.equal(child.run.depth, 1);
            const tooDeep = mgr.submit({ instructions: "d", parentRunId: child.run.id });
            assert.equal(!tooDeep.ok && tooDeep.reason, "depth");
            const unknown = mgr.submit({ instructions: "e", agentId: "nope" });
            assert.equal(!unknown.ok && unknown.reason, "unknown_agent");
            mgr.cancelAll();
        });
    } finally {
        if (prev === undefined) delete process.env.JARVIS_DATA_DIR; else process.env.JARVIS_DATA_DIR = prev;
    }
});

test("runs left queued/running by a crash are marked failed on the next start", () => {
    const db = openDatabase(":memory:");
    const repo = createRepositories(db).subagentRuns;
    const orphan = repo.create({ agent: "default", task: "orphan" });
    repo.markRunning(orphan.id);
    const mgr = new SubagentManager(() => repo);
    mgr.list(); // first use triggers recovery
    assert.equal(repo.get(orphan.id)!.status, "failed");
    assert.equal(repo.get(orphan.id)!.error, "interrupted by restart");
});

test("a parent waiting synchronously releases its slot so its child can run (no deadlock)", async () => {
    await withEnv({ JARVIS_MAX_SUBAGENTS: "1" }, async () => {
        const dir = mkdtempSync(join(tmpdir(), "jarvis-agents-"));
        mkdirSync(join(dir, "agents"));
        writeFileSync(join(dir, "agents", "boss.json"), JSON.stringify({ id: "boss", name: "Boss", description: "spawns", canSpawn: true }));
        const prev = process.env.JARVIS_DATA_DIR;
        process.env.JARVIS_DATA_DIR = dir;
        try {
            const { mgr } = fresh();
            mgr.setExecutor(async ctx => {
                if (ctx.run.depth === 0) {
                    const c = mgr.submit({ instructions: "child", parentRunId: ctx.run.id, mode: "sync" });
                    assert.ok(c.ok);
                    const done = await mgr.wait(c.run.id, { releaseSlotOf: ctx.run.id });
                    return { output: `parent got: ${done!.result}` };
                }
                return { output: "child result" };
            });
            const p = mgr.submit({ instructions: "parent", agentId: "boss" });
            assert.ok(p.ok);
            const done = await mgr.wait(p.run.id, { timeoutMs: 2000 });
            assert.equal(done!.status, "succeeded");
            assert.equal(done!.result, "parent got: child result");
        } finally {
            if (prev === undefined) delete process.env.JARVIS_DATA_DIR; else process.env.JARVIS_DATA_DIR = prev;
        }
    });
});

test("migration v2 rebuilds subagent_runs keeping old rows and allowing the timeout status", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db, MIGRATIONS.filter(m => m.version === 1));
    db.prepare("INSERT INTO subagent_runs (id, agent, task, status, result, created_at) VALUES ('old', 'researcher', 'legacy task', 'succeeded', 'legacy result', 1)").run();
    assert.deepEqual(runMigrations(db, MIGRATIONS.filter(m => m.version <= 2)), [2]);
    const repo = createRepositories(db).subagentRuns;
    const old = repo.get("old")!;
    assert.equal(old.result, "legacy result");
    assert.equal(old.mode, "background");
    assert.equal(old.origin, "user");
    const run = repo.create({ agent: "a", task: "t" });
    assert.equal(repo.finish(run.id, "timeout", { error: "slow" }), true);
    assert.equal(repo.get(run.id)!.status, "timeout");
    assert.equal(repo.finish(run.id, "succeeded", { result: "late" }), false, "terminal runs are immutable");
});

test("the WebSocket schema accepts subagent_cancel / subagent_list and rejects malformed ones", () => {
    const id = crypto.randomUUID();
    assert.equal(validateMessage({ type: "subagent_cancel", id, runId: "abc" }).success, true);
    assert.equal(validateMessage({ type: "subagent_list", id, status: "running", limit: 10 }).success, true);
    assert.equal(validateMessage({ type: "subagent_cancel", id }).success, false);
    assert.equal(validateMessage({ type: "subagent_list", id, status: "bogus" }).success, false);
});
