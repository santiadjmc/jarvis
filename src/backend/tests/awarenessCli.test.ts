import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../cli/index";
import { closeDb } from "../db/connection";
import { awarenessStore } from "../awareness/store";

async function sandbox(fn: (run: (args: string[]) => Promise<{ code: number; out: string; err: string }>) => Promise<void>): Promise<void> {
    const keys = ["JARVIS_DATA_DIR", "JARVIS_ENV_PATH", "JARVIS_DB_PATH", "JARVIS_QUIET_HOURS"];
    const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const dir = mkdtempSync(join(tmpdir(), "jarvis-watch-cli-"));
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

test("watch list shows the built-in watchers, with server health and disk on and the templates off", async () => {
    await sandbox(async run => {
        const r = await run(["watch", "list", "--json"]);
        assert.equal(r.code, 0);
        const { watchers } = JSON.parse(r.out);
        const byId = Object.fromEntries(watchers.map((w: any) => [w.id, w]));
        assert.equal(byId["builtin-server-health"].enabled, true);
        assert.equal(byId["builtin-server-health"].critical, true);
        assert.equal(byId["builtin-disk"].enabled, true);
        for (const id of ["builtin-gmail-vip", "builtin-calendar-leave", "builtin-github-ci"]) assert.equal(byId[id].enabled, false);
        const text = await run(["watch", "list"]);
        assert.match(text.out, /Jarvis server/);
        assert.match(text.out, /may break quiet hours/);
    });
});

test("watch add, edit, disable, enable and remove change what the server reads", async () => {
    await sandbox(async run => {
        const add = await run(["watch", "add", "port", "--name", "NAS", "--host", "10.0.0.9", "--port", "445", "--interval", "45", "--urgency", "interrupt", "--json"]);
        assert.equal(add.code, 0, add.err);
        const made = JSON.parse(add.out);
        assert.equal(made.kind, "port");
        assert.equal(made.urgency, "interrupt");
        assert.equal(made.everySeconds, 45);
        assert.equal(made.critical, false);
        assert.equal(awarenessStore().getWatcher(made.id)!.spec.port, 445);
        const edit = await run(["watch", "edit", "NAS", "--port", "2049", "--cooldown", "5", "--json"]);
        assert.equal(edit.code, 0, edit.err);
        assert.equal(awarenessStore().getWatcher(made.id)!.spec.port, 2049);
        assert.equal(awarenessStore().getWatcher(made.id)!.cooldownMs, 5 * 60_000);
        assert.equal((await run(["watch", "disable", made.id.slice(0, 8)])).code, 0);
        assert.equal(awarenessStore().getWatcher(made.id)!.enabled, false);
        assert.equal((await run(["watch", "enable", "NAS"])).code, 0);
        assert.equal(awarenessStore().getWatcher(made.id)!.enabled, true);
        const rm = await run(["watch", "remove", "NAS"]);
        assert.equal(rm.code, 0);
        assert.equal(awarenessStore().getWatcher(made.id), undefined);
    });
});

test("the owner can mark a watcher critical from the CLI; invalid input is a usage error", async () => {
    await sandbox(async run => {
        const crit = await run(["watch", "add", "http", "--url", "https://atlas.example/health", "--critical", "--json"]);
        assert.equal(crit.code, 0, crit.err);
        assert.equal(JSON.parse(crit.out).critical, true);
        const bad = await run(["watch", "add", "port", "--host", "-x", "--port", "22"]);
        assert.equal(bad.code, 2);
        assert.match(bad.err, /invalid host|spec/i);
        assert.equal((await run(["watch", "add", "nonsense"])).code, 2);
        assert.equal((await run(["watch", "add", "port", "--host", "h", "--port", "1", "--urgency", "loud"])).code, 2);
        assert.equal((await run(["watch", "remove", "builtin-disk"])).code, 2);
        assert.equal((await run(["watch", "enable", "builtin-gmail-vip"])).code, 2);
        const fill = await run(["watch", "edit", "builtin-gmail-vip", "--senders", "boss@corp.com,@bank.example"]);
        assert.equal(fill.code, 0, fill.err);
        assert.equal((await run(["watch", "enable", "builtin-gmail-vip"])).code, 0);
        assert.deepEqual(awarenessStore().getWatcher("builtin-gmail-vip")!.spec.senders, ["boss@corp.com", "@bank.example"]);
    });
});

test("watch test runs the check once, reports what would alert and stores nothing", async () => {
    await sandbox(async run => {
        const listener = createServer();
        await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
        const open = (listener.address() as any).port as number;
        const closed = await new Promise<number>(resolve => {
            const probe = createServer();
            probe.listen(0, "127.0.0.1", () => { const p = (probe.address() as any).port; probe.close(() => resolve(p)); });
        });
        try {
            const up = JSON.parse((await run(["watch", "add", "port", "--name", "Up", "--host", "127.0.0.1", "--port", String(open), "--json"])).out);
            const down = JSON.parse((await run(["watch", "add", "port", "--name", "Down", "--host", "127.0.0.1", "--port", String(closed), "--urgency", "interrupt", "--json"])).out);
            const okRun = await run(["watch", "test", up.id, "--json"]);
            assert.equal(okRun.code, 0);
            assert.deepEqual(JSON.parse(okRun.out).wouldAlert, []);
            const badRun = await run(["watch", "test", "Down", "--json"]);
            const parsed = JSON.parse(badRun.out);
            assert.equal(parsed.wouldAlert.length, 1);
            assert.equal(parsed.wouldAlert[0].kind, "service.down");
            assert.equal(parsed.wouldAlert[0].urgency, 3);
            assert.match(parsed.wouldAlert[0].spoken, /^Sir, Down has stopped responding/);
            const human = await run(["watch", "test", "Down"]);
            assert.match(human.out, /nothing was delivered/);
            assert.equal(awarenessStore().listEvents().length, 0);
            assert.equal(awarenessStore().getWatcher(down.id)!.cursor, null);
            const missing = await run(["watch", "test", "nope"]);
            assert.equal(missing.code, 2);
        } finally {
            await new Promise<void>(resolve => listener.close(() => resolve()));
        }
    });
});

test("owner-authored actions can be attached from the CLI with fixed parameters", async () => {
    await sandbox(async run => {
        const r = await run(["watch", "add", "ping", "--host", "nas.lan", "--action", 'run_command:{"command":"systemctl restart nas"};;send_notification:{"text":"ok"}@recovered', "--json"]);
        assert.equal(r.code, 0, r.err);
        const w = awarenessStore().getWatcher(JSON.parse(r.out).id)!;
        assert.deepEqual(w.actions, [
            { tool: "run_command", params: { command: "systemctl restart nas" }, on: "alert" },
            { tool: "send_notification", params: { text: "ok" }, on: "recovered" },
        ]);
    });
});

test("watch events lists what was decided for a watcher", async () => {
    await sandbox(async run => {
        const empty = await run(["watch", "events"]);
        assert.match(empty.out, /No events yet/);
    });
});
