import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ProcessManager, { decideRestart, pickRunner, resolveTsx, stateDir, statePaths } from "../ProcessManager";

test("the runner is tsx run through the current node, with no npx probing", () => {
    let probed = 0;
    const runner = pickRunner("/app/index.ts", p => p === "/app/index.ts", () => { probed++; return "/m/tsx/cli.mjs"; });
    assert.deepEqual(runner, { cmd: process.execPath, args: ["/m/tsx/cli.mjs", "/app/index.ts"] });
    assert.equal(probed, 1);
    assert.ok(resolveTsx());
});

test("without tsx a built .js file is used, and with neither there is no runner", () => {
    assert.deepEqual(pickRunner("/app/index.ts", p => p === "/app/index.js", () => null), { cmd: process.execPath, args: ["/app/index.js"] });
    assert.equal(pickRunner("/app/index.ts", () => false, () => "/x"), null);
    assert.equal(pickRunner("/app/index.ts", p => p === "/app/index.ts", () => null), null);
});

test("state files live in <data dir>/run, never in the working directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-pm-"));
    const env = { JARVIS_DATA_DIR: dir } as NodeJS.ProcessEnv;
    assert.equal(stateDir(env), join(dir, "run"));
    const paths = statePaths(env);
    assert.deepEqual([paths.pid, paths.status, paths.failure], [join(dir, "run", "pm.pid"), join(dir, "run", "pm.status.json"), join(dir, "run", "CRITICAL_FAILURE.txt")]);
    assert.ok(!paths.pid.startsWith(process.cwd()) || dir.startsWith(process.cwd()));
    rmSync(dir, { recursive: true, force: true });
});

test("acquiring the lock creates the state dir, replaces a stale pid and releases on exit", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-pm-"));
    const prev = process.env.JARVIS_DATA_DIR;
    process.env.JARVIS_DATA_DIR = dir;
    try {
        const paths = statePaths();
        mkdirSync(paths.dir, { recursive: true });
        writeFileSync(paths.pid, "4194000");
        const pm = Object.create(ProcessManager.prototype) as any;
        pm.log = () => {};
        pm.acquireLock();
        assert.equal(readFileSync(paths.pid, "utf8"), String(process.pid));
        assert.equal(pm.pidFile, paths.pid);
        assert.equal(pm.statusFile, paths.status);
        pm.releaseLock();
        assert.equal(existsSync(paths.pid), false);
        assert.deepEqual(readdirSync(dir), ["run"]);
    } finally {
        if (prev === undefined) delete process.env.JARVIS_DATA_DIR; else process.env.JARVIS_DATA_DIR = prev;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("restart decisions no longer know about a reboot flag", () => {
    const base = { code: 1, signal: null, isShuttingDown: false, autoRestart: true, stopOnCleanExit: true, restartCount: 0, maxRestarts: 5, elapsedSinceLastCrash: 0, restartWindowMs: 1000 };
    assert.equal(decideRestart(base).reason, "crash");
    assert.equal(decideRestart({ ...base, code: 0 }).restart, false);
    assert.equal(decideRestart({ ...base, restartCount: 5 }).reason, "max restarts");
    assert.ok(!readFileSync(join(__dirname, "..", "ProcessManager.ts"), "utf8").includes("boots.runtime"));
});
