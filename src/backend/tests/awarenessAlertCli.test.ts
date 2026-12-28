import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../cli/index";
import { closeDb } from "../db/connection";
import { awarenessStore } from "../awareness/store";
import { DEFAULT_CRITICAL_CLASSES, loadSettings } from "../awareness/settings";

async function sandbox(fn: (run: (args: string[]) => Promise<{ code: number; out: string; err: string }>) => Promise<void>): Promise<void> {
    const keys = ["JARVIS_DATA_DIR", "JARVIS_ENV_PATH", "JARVIS_DB_PATH", "JARVIS_QUIET_HOURS"];
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const dir = mkdtempSync(join(tmpdir(), "jarvis-alert-cli-"));
    for (const k of keys) delete process.env[k];
    process.env.JARVIS_DATA_DIR = join(dir, "data");
    process.env.JARVIS_ENV_PATH = join(dir, ".env");
    writeFileSync(join(dir, ".env"), "PORT=3000\n");
    closeDb();
    const run = async (args: string[]) => {
        let out = "";
        let err = "";
        const code = await main(args, { ui: null, stdout: x => { out += x; }, stderr: x => { err += x; } });
        return { code, out, err };
    };
    try {
        await fn(run);
    } finally {
        closeDb();
        for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
}

test("alert test --critical raises a critical urgency 3 alert that a server can walk, and alert ack stops it", async () => {
    await sandbox(async run => {
        const made = await run(["alert", "test", "--critical", "--json"]);
        assert.equal(made.code, 0, made.err);
        const { alert } = JSON.parse(made.out);
        assert.equal(alert.urgency, 3);
        assert.equal(alert.breakQuiet, true);
        assert.equal(alert.state, "pending");
        assert.ok(alert.nextEscalationAt > alert.createdAt);
        assert.ok(alert.ackToken);
        const shown = await run(["alert", "show", alert.id.slice(0, 8), "--json"]);
        assert.equal(JSON.parse(shown.out).alert.id, alert.id);
        const acked = await run(["alert", "ack", alert.id.slice(0, 8), "--json"]);
        assert.equal(acked.code, 0, acked.err);
        const stored = awarenessStore().getAlert(alert.id)!;
        assert.equal(stored.state, "acked");
        assert.equal(stored.nextEscalationAt, null);
        assert.deepEqual(awarenessStore().listAcks(alert.id).map(a => a.via), ["cli"]);
        const list = await run(["alert", "list"]);
        assert.match(list.out, /acked/);
    });
});

test("a non-critical alert test is not flagged critical", async () => {
    await sandbox(async run => {
        const made = await run(["alert", "test", "--json"]);
        assert.equal(JSON.parse(made.out).alert.breakQuiet, false);
    });
});

test("the critical classes are listed with their defaults and can be edited", async () => {
    await sandbox(async run => {
        const list = await run(["alert", "critical", "list", "--json"]);
        assert.deepEqual(JSON.parse(list.out).criticalClasses, DEFAULT_CRITICAL_CLASSES);
        const add = await run(["alert", "critical", "add", "Sensor.Water", "--json"]);
        assert.equal(add.code, 0, add.err);
        assert.ok(loadSettings().criticalClasses.includes("sensor.water"));
        const remove = await run(["alert", "critical", "remove", "service.down", "--json"]);
        assert.equal(remove.code, 0, remove.err);
        assert.ok(!loadSettings().criticalClasses.includes("service.down"));
        assert.equal((await run(["alert", "critical", "add", "bad class!"])).code, 2);
        assert.equal((await run(["alert", "nope"])).code, 2);
    });
});
