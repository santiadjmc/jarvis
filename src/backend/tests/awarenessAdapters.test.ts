import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { harness, MIN, NOON } from "./awarenessHarness";
import type { AdapterDeps, CalendarItem, FetchResult, GmailLike } from "../awareness/adapters/deps";
import { ADAPTERS } from "../awareness/adapters";
import { senderMatches } from "../awareness/adapters/gmail";
import { SourceRunner } from "../awareness/runner";
import { builtinWatchers, seedBuiltins, DISK_ID, SERVER_HEALTH_ID, GMAIL_VIP_ID, CALENDAR_LEAVE_ID, GITHUB_CI_ID } from "../awareness/builtins";
import { parseSpec } from "../awareness/specs";
import type { WatcherRow } from "../awareness/types";

function fakeDeps(over: Partial<AdapterDeps> = {}, clock = { now: NOON }): AdapterDeps & { clock: { now: number } } {
    const unavailable = async () => { throw new Error("not faked"); };
    return {
        clock,
        now: () => clock.now,
        env: {},
        fetch: unavailable as any,
        tcpConnect: async () => true,
        ping: async () => true,
        statfs: async () => ({ blocks: 1000, available: 500, blockSize: 4096 }),
        memory: () => ({ total: 100, available: 50 }),
        loadAverage: () => ({ one: 1, cpus: 4 }),
        rssBytes: () => 100 * 1048576,
        gmail: unavailable as any,
        calendar: unavailable as any,
        ...over,
    };
}

function res(status: number, body: unknown = {}, headers: Record<string, string> = {}): FetchResult {
    return {
        status,
        headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
        text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
        json: async () => body,
    };
}

function make(h: ReturnType<typeof harness>, kind: WatcherRow["kind"], spec: Record<string, unknown>, extra: Partial<Parameters<typeof h.watcher>[0]> = {}): WatcherRow {
    const parsed = parseSpec(kind, spec);
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
    return h.watcher({ kind, spec: parsed.ok ? parsed.spec : {}, name: "Atlas", ...extra });
}

async function poll(h: ReturnType<typeof harness>, w: WatcherRow, deps: AdapterDeps) {
    const fresh = h.store.getWatcher(w.id)!;
    const result = await ADAPTERS[w.kind](fresh, deps);
    h.store.recordRun(w.id, { cursor: result.cursor, nextRunAt: 0, now: deps.now() });
    return result;
}

test("port watcher: three failures raise one down event, two successes raise recovered", async () => {
    const h = harness();
    const w = make(h, "port", { host: "10.0.0.5", port: 443 });
    let open = true;
    const deps = fakeDeps({ tcpConnect: async () => open });
    assert.deepEqual((await poll(h, w, deps)).events, []);
    open = false;
    assert.equal((await poll(h, w, deps)).events.length, 0);
    assert.equal((await poll(h, w, deps)).events.length, 0);
    const down = (await poll(h, w, deps)).events;
    assert.equal(down.length, 1);
    assert.equal(down[0].kind, "service.down");
    assert.equal(down[0].facts.port, 443);
    assert.equal(down[0].severityHint, 3);
    assert.equal(down[0].untrusted, false);
    assert.equal((await poll(h, w, deps)).events.length, 0);
    open = true;
    assert.equal((await poll(h, w, deps)).events.length, 0);
    const up = (await poll(h, w, deps)).events;
    assert.equal(up[0].kind, "service.recovered");
    assert.equal(up[0].resolves, true);
    assert.equal(up[0].alertKey, down[0].alertKey);
    assert.ok((up[0].facts.downForMs as number) >= 0);
});

test("http watcher checks the status code and optional body text", async () => {
    const h = harness();
    const w = make(h, "http", { url: "https://atlas.example/health", strikes: 1, recoverStrikes: 1, contains: "ok" });
    let reply = res(200, "all ok");
    const deps = fakeDeps({ fetch: async () => reply });
    assert.equal((await poll(h, w, deps)).events.length, 0);
    reply = res(503, "busy");
    const down = (await poll(h, w, deps)).events;
    assert.equal(down[0].facts.detail, "HTTP 503");
    reply = res(200, "maintenance page");
    assert.equal((await poll(h, w, deps)).events.length, 0);
    reply = res(200, "all ok");
    assert.equal((await poll(h, w, deps)).events[0].kind, "service.recovered");
    const h2 = harness();
    const w2 = make(h2, "http", { url: "https://atlas.example/", strikes: 1, expectStatus: [204] });
    const deps2 = fakeDeps({ fetch: async () => res(200) });
    assert.equal((await poll(h2, w2, deps2)).events[0].kind, "service.down");
    const failing = fakeDeps({ fetch: async () => { throw new Error("connect ECONNREFUSED"); } });
    const w3 = make(h2, "http", { url: "https://x.example/", strikes: 1 }, { id: "w3" });
    assert.match(String((await poll(h2, w3, failing)).events[0].facts.detail), /ECONNREFUSED/);
});

test("ping watcher uses the ping dependency", async () => {
    const h = harness();
    const w = make(h, "ping", { host: "nas.lan", strikes: 2, recoverStrikes: 1 });
    let up = false;
    const deps = fakeDeps({ ping: async () => up });
    await poll(h, w, deps);
    assert.equal((await poll(h, w, deps)).events[0].kind, "service.down");
    up = true;
    assert.equal((await poll(h, w, deps)).events[0].kind, "service.recovered");
});

test("self watcher goes down when nothing listens on Jarvis' own port or memory is over the limit", async () => {
    const h = harness();
    const w = make(h, "self", { host: "127.0.0.1", port: 3000, strikes: 1, recoverStrikes: 1, maxRssMb: 500 });
    let listening = true;
    let rss = 100;
    const deps = fakeDeps({ tcpConnect: async () => listening, rssBytes: () => rss * 1048576 });
    assert.equal((await poll(h, w, deps)).events.length, 0);
    listening = false;
    const down = (await poll(h, w, deps)).events;
    assert.match(String(down[0].facts.detail), /nothing is listening on port 3000/);
    listening = true;
    rss = 900;
    assert.equal((await poll(h, w, deps)).events.length, 0);
    rss = 100;
    assert.equal((await poll(h, w, deps)).events[0].kind, "service.recovered");
});

test("disk watcher warns, goes critical, and only recovers below the hysteresis band", async () => {
    const h = harness();
    const w = make(h, "metric", { metric: "disk", path: "/data" });
    let usedPercent = 50;
    const deps = fakeDeps({ statfs: async () => ({ blocks: 1000, available: 1000 - usedPercent * 10, blockSize: 1_073_741_824 / 10 }) });
    assert.equal((await poll(h, w, deps)).events.length, 0);
    usedPercent = 86;
    let events = (await poll(h, w, deps)).events;
    assert.equal(events[0].kind, "metric.high");
    assert.equal(events[0].severityHint, 2);
    assert.equal(events[0].facts.path, "/data");
    assert.equal(events[0].facts.percent, 86);
    usedPercent = 87;
    assert.equal((await poll(h, w, deps)).events.length, 0);
    usedPercent = 96;
    events = (await poll(h, w, deps)).events;
    assert.equal(events[0].kind, "metric.critical");
    assert.equal(events[0].severityHint, 3);
    usedPercent = 92;
    assert.equal((await poll(h, w, deps)).events.length, 0);
    usedPercent = 82;
    assert.equal((await poll(h, w, deps)).events.length, 0);
    usedPercent = 79;
    events = (await poll(h, w, deps)).events;
    assert.equal(events[0].kind, "metric.recovered");
    assert.equal(events[0].resolves, true);
    assert.equal(h.store.getWatcher(w.id)!.cursor.level, 0);
});

test("memory and load metrics use their own readings", async () => {
    const h = harness();
    const mem = make(h, "metric", { metric: "memory" });
    assert.equal((await poll(h, mem, fakeDeps({ memory: () => ({ total: 100, available: 4 }) }))).events[0].kind, "metric.critical");
    const load = make(h, "metric", { metric: "load" }, { id: "load" });
    assert.equal((await poll(h, load, fakeDeps({ loadAverage: () => ({ one: 3.6, cpus: 4 }) }))).events[0].kind, "metric.high");
});

function fakeGmail(): GmailLike & { history: any; messages: Record<string, any>; added: string[]; ids: string[]; notFound: boolean } {
    const g: any = {
        added: [] as string[],
        ids: [] as string[],
        messages: {} as Record<string, any>,
        notFound: false,
        profileHistoryId: async () => "100",
        history: async () => {
            if (g.notFound) { g.notFound = false; throw Object.assign(new Error("gone"), { code: 404 }); }
            return { historyId: "120", messageIds: g.ids };
        },
        message: async (id: string) => g.messages[id],
    };
    return g;
}

test("gmail watcher: baseline first, then only VIP inbox mail becomes an untrusted event", async () => {
    const h = harness();
    const w = make(h, "gmail", { senders: ["boss@corp.com", "@bank.example"] });
    const api = fakeGmail();
    const deps = fakeDeps({ gmail: async () => api });
    assert.equal((await poll(h, w, deps)).events.length, 0);
    assert.equal(h.store.getWatcher(w.id)!.cursor.historyId, "100");
    api.ids = ["m1", "m2", "m3", "m4"];
    api.messages = {
        m1: { id: "m1", labelIds: ["INBOX", "UNREAD"], from: '"The Boss" <Boss@corp.com>', subject: "Call me" },
        m2: { id: "m2", labelIds: ["INBOX"], from: "spam@evil.example", subject: "WIN" },
        m3: { id: "m3", labelIds: ["INBOX"], from: "alerts@bank.example", subject: "Login from new device" },
        m4: { id: "m4", labelIds: ["SENT"], from: "boss@corp.com", subject: "re: me" },
    };
    const events = (await poll(h, w, deps)).events;
    assert.deepEqual(events.map(e => e.dedupeKey), ["gmail:m1", "gmail:m3"]);
    assert.equal(events[0].untrusted, true);
    assert.deepEqual(events[0].taintSources, ["gmail"]);
    assert.equal(events[0].facts.senderName, "The Boss");
    assert.equal(events[0].facts.fromAddr, "boss@corp.com");
    assert.equal(h.store.getWatcher(w.id)!.cursor.historyId, "120");
});

test("gmail watcher collapses a flood into one burst event and recovers from a stale history id", async () => {
    const h = harness();
    const w = make(h, "gmail", { senders: [] });
    const api = fakeGmail();
    const deps = fakeDeps({ gmail: async () => api });
    await poll(h, w, deps);
    api.ids = Array.from({ length: 12 }, (_, i) => `b${i}`);
    for (const id of api.ids) api.messages[id] = { id, labelIds: ["INBOX"], from: "x@y.z", subject: "s" };
    const burst = (await poll(h, w, deps)).events;
    assert.equal(burst.length, 1);
    assert.equal(burst[0].kind, "email.burst");
    assert.equal(burst[0].facts.count, 12);
    api.notFound = true;
    const reset = await poll(h, w, deps);
    assert.deepEqual(reset.events, []);
    assert.equal(h.store.getWatcher(w.id)!.cursor.historyId, "100");
});

test("sender patterns support exact addresses, domains and fragments", () => {
    assert.ok(senderMatches("a@corp.com", ["a@corp.com"]));
    assert.ok(senderMatches("a@corp.com", ["@corp.com"]));
    assert.ok(senderMatches("a@mail.corp.com", ["corp.com"]));
    assert.ok(!senderMatches("a@corp.com", ["b@corp.com"]));
    assert.ok(!senderMatches("a@evilcorp.com", ["@corp.com"]));
});

function calendarWith(items: CalendarItem[]) {
    return async () => ({ list: async () => items });
}

test("calendar watcher fires leave-now once, schedules its own next wake-up and ignores cancelled or all-day events", async () => {
    const h = harness();
    const w = make(h, "calendar", { leadMinutes: 20, requireLocation: true });
    const items: CalendarItem[] = [
        { id: "a", title: "Dentist", startMs: NOON + 60 * MIN, location: "Main St 4", cancelled: false },
        { id: "b", title: "Call", startMs: NOON + 25 * MIN, location: "", cancelled: false },
        { id: "c", title: "Cancelled", startMs: NOON + 10 * MIN, location: "x", cancelled: true },
        { id: "d", title: "All day", startMs: null, location: "x", cancelled: false },
    ];
    const clock = { now: NOON };
    const deps = fakeDeps({ calendar: calendarWith(items) }, clock);
    let result = await poll(h, w, deps);
    assert.equal(result.events.length, 0);
    assert.equal(result.delayMs, 30_000);
    clock.now = NOON + 41 * MIN;
    result = await poll(h, w, deps);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].kind, "calendar.leave_now");
    assert.equal(result.events[0].facts.title, "Dentist");
    assert.equal(result.events[0].untrusted, true);
    assert.equal(result.events[0].severityHint, 3);
    clock.now = NOON + 45 * MIN;
    assert.equal((await poll(h, w, deps)).events.length, 0);
});

test("calendar watcher wakes up exactly at the leave time when that is sooner than the interval", async () => {
    const h = harness();
    const w = make(h, "calendar", { leadMinutes: 10 }, { intervalMs: 10 * MIN });
    const clock = { now: NOON };
    const deps = fakeDeps({ calendar: calendarWith([{ id: "z", title: "x", startMs: NOON + 13 * MIN, location: "", cancelled: false }]) }, clock);
    const r = await poll(h, w, deps);
    assert.equal(r.delayMs, 3 * MIN);
});

function ghRun(id: number, conclusion: string, over: Record<string, unknown> = {}) {
    return { id, workflow_id: 1, name: "CI", head_branch: "main", head_sha: "abcdef123456", conclusion, html_url: `https://github.com/o/r/actions/runs/${id}`, updated_at: "2026-12-23T11:00:00Z", ...over };
}

test("github watcher: baseline, new failure, recovery, 304s and X-Poll-Interval", async () => {
    const h = harness();
    const w = make(h, "github", { repos: ["o/r"] });
    let replies: FetchResult[] = [res(200, { workflow_runs: [ghRun(5, "failure")] }, { etag: '"e1"' })];
    const seen: Array<Record<string, string>> = [];
    const deps = fakeDeps({
        env: { JARVIS_GITHUB_TOKEN: "ghp_secret_value" },
        fetch: async (_url, init) => { seen.push(init.headers ?? {}); return replies.shift()!; },
    });
    assert.equal((await poll(h, w, deps)).events.length, 0);
    assert.equal(seen[0].Authorization, "Bearer ghp_secret_value");
    replies = [res(304, {}, { "x-poll-interval": "60" })];
    const notModified = await poll(h, w, deps);
    assert.equal(notModified.events.length, 0);
    assert.equal(seen[1]["If-None-Match"], '"e1"');
    replies = [res(200, { workflow_runs: [ghRun(7, "failure", { head_branch: "fix/<b>x" }), ghRun(6, "success"), ghRun(5, "failure")] }, { etag: '"e2"', "x-poll-interval": "300" })];
    const failed = await poll(h, w, deps);
    assert.equal(failed.delayMs, 300_000);
    assert.deepEqual(failed.events.map(e => e.kind), ["ci.recovered", "ci.failed"]);
    assert.equal(failed.events[1].untrusted, true);
    assert.deepEqual(failed.events[1].taintSources, ["github"]);
    assert.equal(failed.events[1].facts.sha, "abcdef1");
    replies = [res(200, { workflow_runs: [ghRun(9, "success", { head_branch: "fix/<b>x" })] }, {})];
    const fixed = await poll(h, w, deps);
    assert.deepEqual(fixed.events.map(e => e.kind), ["ci.recovered"]);
    assert.equal(fixed.events[0].alertKey, failed.events[1].alertKey);
    replies = [res(200, { workflow_runs: [ghRun(11, "failure"), ghRun(12, "success")] }, {})];
    const mixed = await poll(h, w, deps);
    assert.deepEqual(mixed.events.map(e => e.kind), ["ci.failed", "ci.recovered"]);
    assert.equal(mixed.events[1].resolves, true);
});

test("github watcher needs a token and never echoes it in errors", async () => {
    const h = harness();
    const w = make(h, "github", { repos: ["o/r"] });
    await assert.rejects(() => poll(h, w, fakeDeps()), /JARVIS_GITHUB_TOKEN/);
    const deps = fakeDeps({ env: { JARVIS_GITHUB_TOKEN: "ghp_topsecret" }, fetch: async () => res(401) });
    await assert.rejects(() => poll(h, w, deps), (err: Error) => /rejected the token/.test(err.message) && !err.message.includes("ghp_topsecret"));
    const missing = fakeDeps({ env: { JARVIS_GITHUB_TOKEN: "x" }, fetch: async () => res(404) });
    await assert.rejects(() => poll(h, w, missing), /not found/);
});

test("runner persists cursors, backs off on errors, raises watcher.broken once and clears it", async () => {
    const h = harness();
    h.transport.add("c1", "desktop");
    const w = make(h, "port", { host: "10.0.0.5", port: 22, strikes: 1 }, { intervalMs: 30_000 });
    let boom = true;
    const deps = fakeDeps({ tcpConnect: async () => { if (boom) throw new Error("kaboom"); return true; } }, h.clock);
    const runner = new SourceRunner({ store: h.store, manager: h.manager, deps, now: () => h.clock.now, random: () => 0.5, adapters: ADAPTERS });
    const failing = { ...fakeDeps({}, h.clock), tcpConnect: async () => { throw new Error("kaboom"); } };
    const brokenRunner = new SourceRunner({ store: h.store, manager: h.manager, deps: failing, now: () => h.clock.now, random: () => 0.5, adapters: { port: async () => { throw new Error("kaboom"); } } });
    for (let i = 0; i < 3; i++) {
        await brokenRunner.tick();
        const row = h.store.getWatcher(w.id)!;
        assert.equal(row.consecutiveFailures, i + 1);
        assert.equal(row.status, "error");
        h.clock.now = row.nextRunAt + 1;
    }
    const broken = h.store.listOpen("owner").filter(a => a.alertKey === `broken:${w.id}`);
    assert.equal(broken.length, 1);
    assert.equal(broken[0].urgency, 1);
    assert.equal(h.transport.ofType("alert").length, 0);
    boom = false;
    await runner.tick();
    const healed = h.store.getWatcher(w.id)!;
    assert.equal(healed.consecutiveFailures, 0);
    assert.equal(healed.status, "ok");
    assert.equal(h.store.getAlert(broken[0].id)!.state, "resolved");
    assert.ok(healed.nextRunAt > h.clock.now);
});

test("runner skips disabled and not-yet-due watchers and disables expired ones", async () => {
    const h = harness();
    let calls = 0;
    const adapters = { port: async () => { calls++; return { events: [], cursor: { n: calls } }; } };
    const runner = new SourceRunner({ store: h.store, manager: h.manager, deps: fakeDeps({}, h.clock), now: () => h.clock.now, random: () => 0.5, adapters });
    const on = make(h, "port", { host: "h", port: 1 }, { id: "on" });
    make(h, "port", { host: "h", port: 1 }, { id: "off", enabled: false });
    make(h, "port", { host: "h", port: 1 }, { id: "gone", expiresAt: h.clock.now - 1 });
    await runner.tick();
    assert.equal(calls, 1);
    assert.equal(h.store.getWatcher("gone")!.enabled, false);
    assert.deepEqual(h.store.getWatcher(on.id)!.cursor, { n: 1 });
    await runner.tick();
    assert.equal(calls, 1);
    h.clock.now += 40_000;
    await runner.tick();
    assert.equal(calls, 2);
});

test("runner picks up watchers edited or added while the server runs", async () => {
    const h = harness();
    let calls = 0;
    const adapters = { port: async () => { calls++; return { events: [], cursor: null }; } };
    const runner = new SourceRunner({ store: h.store, manager: h.manager, deps: fakeDeps({}, h.clock), now: () => h.clock.now, random: () => 0.5, adapters });
    const w = make(h, "port", { host: "h", port: 1 });
    await runner.tick();
    assert.equal(calls, 1);
    h.store.updateWatcher(w.id, { intervalMs: 120_000 }, h.clock.now);
    await runner.tick();
    assert.equal(calls, 2);
    make(h, "port", { host: "h2", port: 2 }, { id: "added" });
    await runner.tick();
    assert.equal(calls, 3);
});

test("dry run evaluates a source once with single strikes and writes nothing", async () => {
    const h = harness();
    const w = make(h, "port", { host: "h", port: 1 });
    const runner = new SourceRunner({ store: h.store, manager: h.manager, deps: fakeDeps({ tcpConnect: async () => false }, h.clock), now: () => h.clock.now });
    const out = await runner.dryRun(w);
    assert.equal(out.events[0].kind, "service.down");
    assert.equal(h.store.listEvents().length, 0);
    assert.equal(h.store.getWatcher(w.id)!.cursor, null);
    const bad = await runner.dryRun({ ...w, spec: { host: "-bad", port: 1 } });
    assert.match(bad.error!, /invalid spec/);
});

test("built-in watchers: server health and disk are on, the VIP mail, leave-now and CI templates are off", () => {
    const h = harness();
    const created = seedBuiltins(h.store);
    assert.equal(created.length, 5);
    assert.deepEqual(seedBuiltins(h.store), []);
    const byId = Object.fromEntries(h.store.listWatchers().map(w => [w.id, w]));
    assert.equal(byId[SERVER_HEALTH_ID].enabled, true);
    assert.equal(byId[SERVER_HEALTH_ID].breakQuiet, true);
    assert.equal(byId[DISK_ID].enabled, true);
    assert.equal(byId[DISK_ID].breakQuiet, false);
    for (const id of [GMAIL_VIP_ID, CALENDAR_LEAVE_ID, GITHUB_CI_ID]) {
        assert.equal(byId[id].enabled, false, id);
        assert.equal(byId[id].origin, "builtin");
    }
    assert.equal(builtinWatchers().filter(w => w.breakQuiet).length, 1);
    h.store.updateWatcher(DISK_ID, { spec: { ...byId[DISK_ID].spec, warnAt: 70 } });
    seedBuiltins(h.store);
    assert.equal(h.store.getWatcher(DISK_ID)!.spec.warnAt, 70);
    for (const w of builtinWatchers()) assert.ok(parseSpec(w.kind, w.spec).ok, w.id);
});
