import assert from "node:assert/strict";
import test from "node:test";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DigestService, renderDigest } from "../awareness/digest";
import { EchoAnnouncer } from "../awareness/echo";
import { FCM_CHANNEL_ID, FcmSender, credentialsPath, fcmPayload } from "../awareness/fcm";
import { AlertManager } from "../awareness/manager";
import { buildRungs } from "../awareness/rungs";
import { autoActAllowed, normalizeSuggestions } from "../awareness/suggestions";
import { FakeTelephony } from "../awareness/telephony";
import type { AlertRow } from "../awareness/types";
import { MIN, NOON, TWO_AM, event, harness, type Harness } from "./awarenessHarness";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function serviceAccount(): { path: string; publicKey: string } {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const dir = mkdtempSync(join(tmpdir(), "jarvis-fcm-"));
    const path = join(dir, "sa.json");
    writeFileSync(path, JSON.stringify({
        project_id: "jarvis-test", client_email: "push@jarvis-test.iam.gserviceaccount.com", token_uri: "https://oauth2.example/token",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    }));
    chmodSync(path, 0o600);
    return { path, publicKey: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

interface Call {
    url: string;
    init: RequestInit;
}

function mockFetch(status = 200, body = "{}") {
    const calls: Call[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
        calls.push({ url, init: init ?? {} });
        if (url.startsWith("https://oauth2.example")) return new Response(JSON.stringify({ access_token: "ya29.tok", expires_in: 3600 }), { status: 200 });
        return new Response(body, { status });
    };
    return { calls, fetchImpl };
}

function fakeAlert(over: Partial<AlertRow> = {}): AlertRow {
    return {
        id: "alert-1", owner: "owner", watcherId: "w", alertKey: "k", urgency: 3, breakQuiet: true, title: "Atlas is down", body: "secret body", spoken: null,
        eventIds: [], eventCount: 1, state: "pending", createdAt: NOON, updatedAt: NOON, deliverAfter: null, held: false, escalationStep: 0, nextEscalationAt: null,
        expiresAt: null, cooldownUntil: null, ladderStartedAt: NOON, ackToken: "tok123", suggestions: [], digestedAt: null, ...over,
    };
}

test("the FCM payload is a high priority data message for the critical channel with the alert id and ack token", () => {
    const { message } = fcmPayload(fakeAlert(), "device-token") as any;
    assert.equal(message.token, "device-token");
    assert.equal(message.android.priority, "HIGH");
    assert.equal(message.notification, undefined);
    assert.deepEqual(message.data, {
        type: "alert", alertId: "alert-1", ackToken: "tok123", channelId: FCM_CHANNEL_ID, urgency: "3", critical: "1", title: "Atlas is down", createdAt: String(NOON),
    });
    assert.equal(FCM_CHANNEL_ID, "jarvis_alerts_critical");
    assert.ok(!JSON.stringify(message).includes("secret body"));
});

test("FCM exchanges a signed service-account JWT, caches the token and posts to the v1 endpoint", async () => {
    const sa = serviceAccount();
    const { calls, fetchImpl } = mockFetch();
    const fcm = new FcmSender({ path: sa.path, fetchImpl: fetchImpl as any, now: () => NOON });
    assert.equal(fcm.configured(), true);
    assert.deepEqual(await fcm.send(fakeAlert(), "dev-a"), { result: "sent" });
    await fcm.send(fakeAlert(), "dev-b");
    assert.equal(calls.filter(c => c.url.includes("oauth2")).length, 1);
    const tokenCall = calls[0];
    const form = new URLSearchParams(String(tokenCall.init.body));
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [h, c, sig] = form.get("assertion")!.split(".");
    assert.equal(JSON.parse(Buffer.from(h, "base64url").toString()).alg, "RS256");
    const claims = JSON.parse(Buffer.from(c, "base64url").toString());
    assert.equal(claims.iss, "push@jarvis-test.iam.gserviceaccount.com");
    assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
    assert.equal(claims.aud, "https://oauth2.example/token");
    assert.ok(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(createPublicKey(sa.publicKey), Buffer.from(sig, "base64url")));
    const send = calls[1];
    assert.equal(send.url, "https://fcm.googleapis.com/v1/projects/jarvis-test/messages:send");
    assert.equal((send.init.headers as Record<string, string>).Authorization, "Bearer ya29.tok");
    assert.equal(JSON.parse(String(send.init.body)).message.data.alertId, "alert-1");
});

test("FCM reports dead tokens and other failures without throwing", async () => {
    const sa = serviceAccount();
    const dead = new FcmSender({ path: sa.path, fetchImpl: mockFetch(404, '{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}').fetchImpl as any });
    assert.equal((await dead.send(fakeAlert(), "x")).result, "invalid_token");
    const down = new FcmSender({ path: sa.path, fetchImpl: mockFetch(503).fetchImpl as any });
    assert.equal((await down.send(fakeAlert(), "x")).result, "failed");
    const bad = new FcmSender({ path: sa.path, fetchImpl: mockFetch(400, '{"error":{"status":"INVALID_ARGUMENT","message":"bad payload"}}').fetchImpl as any });
    assert.equal((await bad.send(fakeAlert(), "x")).result, "failed");
});

test("FCM is simply unconfigured without credentials, with a readable reason", async () => {
    assert.equal(credentialsPath({}, undefined), null);
    assert.equal(credentialsPath({ JARVIS_FCM_CREDENTIALS: "/a/b.json" }, "/other.json"), "/a/b.json");
    assert.equal(credentialsPath({}, "/other.json"), "/other.json");
    const none = new FcmSender({ path: null });
    assert.equal(none.configured(), false);
    assert.match(none.reason!, /JARVIS_FCM_CREDENTIALS is not set/);
    const missing = new FcmSender({ path: "/nonexistent/fcm.json" });
    assert.equal(missing.configured(), false);
    assert.equal((await missing.send(fakeAlert(), "x")).result, "failed");
});

function ladderRig(fcm: FcmSender) {
    const h = harness();
    h.transport.add("c-desktop", "desktop");
    h.transport.add("c-phone", "android");
    h.presence.set("c-desktop", { state: "active", focused: true, idleMs: 100, dnd: false, at: NOON });
    const manager = new AlertManager({
        store: h.store, router: h.router, settings: () => h.settings, now: () => h.clock.now, runAction: () => {},
        rungs: buildRungs({ store: h.store, router: h.router, fcm, echo: new EchoAnnouncer(null), telephony: new FakeTelephony() }),
    });
    return { h, manager };
}

test("the FCM rung pushes to every registered device at +30 s and drops tokens Google rejects", async () => {
    const sa = serviceAccount();
    const { calls, fetchImpl } = mockFetch();
    const { h, manager } = ladderRig(new FcmSender({ path: sa.path, fetchImpl: fetchImpl as any }));
    h.store.setPushToken("phone-1", "fcm", "tok-phone", NOON);
    h.store.setPushToken("tablet-1", "fcm", "tok-tablet", NOON);
    const id = manager.ingest(h.watcher({ breakQuiet: true }), [event()]).alerts[0];
    h.clock.now += 29_000;
    manager.tick();
    await flush();
    assert.equal(calls.length, 0);
    h.clock.now += 2_000;
    manager.tick();
    await flush();
    await flush();
    const sends = calls.filter(c => c.url.includes("fcm.googleapis.com"));
    assert.deepEqual(sends.map(c => JSON.parse(String(c.init.body)).message.token).sort(), ["tok-phone", "tok-tablet"]);
    assert.equal(JSON.parse(String(sends[0].init.body)).message.data.ackToken, h.store.getAlert(id)!.ackToken);
    assert.equal(h.store.listDeliveries(id).find(d => d.channel === "fcm")!.result, "sent");
});

test("without credentials or tokens the FCM rung is skipped and the ladder carries on", async () => {
    const off = ladderRig(new FcmSender({ path: null }));
    off.h.store.setPushToken("phone-1", "fcm", "tok", NOON);
    const a = off.manager.ingest(off.h.watcher(), [event()]).alerts[0];
    off.h.clock.now += 31_000;
    off.manager.tick();
    await flush();
    assert.equal(off.h.store.listDeliveries(a).find(d => d.channel === "fcm")!.result, "skipped");
    const sa = serviceAccount();
    const noTokens = ladderRig(new FcmSender({ path: sa.path, fetchImpl: mockFetch().fetchImpl as any }));
    const b = noTokens.manager.ingest(noTokens.h.watcher(), [event()]).alerts[0];
    noTokens.h.clock.now += 31_000;
    noTokens.manager.tick();
    await flush();
    assert.equal(noTokens.h.store.listDeliveries(b).find(d => d.channel === "fcm")!.result, "skipped");
    const dead = ladderRig(new FcmSender({ path: sa.path, fetchImpl: mockFetch(404, "UNREGISTERED").fetchImpl as any }));
    dead.h.store.setPushToken("phone-1", "fcm", "stale", NOON);
    const c = dead.manager.ingest(dead.h.watcher(), [event()]).alerts[0];
    dead.h.clock.now += 31_000;
    dead.manager.tick();
    await flush();
    await flush();
    assert.deepEqual(dead.h.store.listPushTokens(), []);
    assert.equal(dead.h.store.listDeliveries(c).find(d => d.channel === "fcm")!.result, "failed");
});

test("push tokens are stored per device and replaced when the device registers again", () => {
    const h = harness();
    h.store.setPushToken("d1", "fcm", "a", 1);
    h.store.setPushToken("d2", "fcm", "b", 2);
    h.store.setPushToken("d1", "fcm", "a2", 3);
    assert.deepEqual(h.store.listPushTokens().map(t => [t.deviceId, t.token]), [["d1", "a2"], ["d2", "b"]]);
});

function digestRig(over: { now?: number; stored?: Record<string, unknown>; summarize?: (input: string) => Promise<string | null> } = {}) {
    const h = harness({ now: over.now, stored: over.stored });
    h.transport.add("c-desktop", "desktop");
    const texts: string[] = [];
    h.router.addChannel({ name: "telegram", ready: () => true, send: () => Promise.resolve(true), sendText: text => { texts.push(text); return Promise.resolve(true); } });
    const service = new DigestService({ store: h.store, router: h.router, settings: () => h.settings, now: () => h.clock.now, summarize: over.summarize });
    return { h, service, texts };
}

test("notifies held overnight go into the digest instead of being released at quiet hours end", async () => {
    const { h, service, texts } = digestRig({ now: TWO_AM });
    const note = h.watcher({ rules: { byKind: { "x.note": 2 } } });
    const id = h.manager.ingest(note, [event({ kind: "x.note", alertKey: "note:1", subject: "Printer jammed" })]).alerts[0];
    const held = h.store.getAlert(id)!;
    assert.equal(held.held, true);
    assert.equal(held.deliverAfter, null);
    h.clock.now = new Date(2026, 11, 24, 7, 45).getTime();
    h.manager.tick();
    assert.equal(h.transport.ofType("alert").length, 0);
    assert.equal(h.store.getAlert(id)!.held, true);
    h.clock.now = new Date(2026, 11, 24, 8, 1).getTime();
    assert.equal(service.isDue(), true);
    assert.equal(await service.tick(), true);
    const frame = h.transport.ofType("digest")[0].frame;
    assert.deepEqual(frame.held.map((i: any) => i.id), [id]);
    assert.match(frame.text, /Printer jammed|Held overnight/);
    assert.equal(texts.length, 1);
    const after = h.store.getAlert(id)!;
    assert.equal(after.held, false);
    assert.equal(after.state, "delivered");
    assert.ok(after.digestedAt);
    assert.equal(service.isDue(), false);
});

test("with the digest turned off, held notifies are released when quiet hours end as before", () => {
    const h = harness({ now: TWO_AM, stored: { digest: { enabled: false } } });
    h.transport.add("c1", "desktop");
    const note = h.watcher({ rules: { byKind: { "x.note": 2 } } });
    const id = h.manager.ingest(note, [event({ kind: "x.note", alertKey: "note:1" })]).alerts[0];
    assert.ok(h.store.getAlert(id)!.deliverAfter);
    h.clock.now = new Date(2026, 11, 24, 7, 45).getTime();
    h.manager.tick();
    assert.equal(h.transport.to("c1", "alert").length, 1);
});

test("the digest covers held, unacknowledged, low priority alerts, watcher health and suggestions", () => {
    const { h, service } = digestRig({ now: TWO_AM });
    const w = h.watcher({ id: "w1", spec: { host: "x", port: 1, suggestions: [{ label: "Restart Atlas", tool: "restart_service", params: { name: "atlas" } }] } });
    const crit = h.watcher({ id: "w2", breakQuiet: true, name: "Crit" });
    const id = h.manager.ingest(crit, [event({ alertKey: "svc:c" })]).alerts[0];
    h.clock.now += 11 * MIN;
    h.manager.tick();
    assert.equal(h.store.getAlert(id)!.state, "expired_unacked");
    const digestLevel = h.watcher({ id: "w3", rules: { byKind: { "x.fyi": 1 } } });
    h.manager.ingest(digestLevel, [event({ kind: "x.fyi", alertKey: "fyi:1", subject: "Newsletter" })]);
    h.manager.ingest(w, [event({ kind: "x.note", alertKey: "note:s", severityHint: 2, subject: "Atlas slow" })]);
    h.store.recordFailure("w3", { error: "timeout talking to host", nextRunAt: h.clock.now, now: h.clock.now, failures: 3 });
    const d = service.build();
    assert.equal(d.expiredUnacked.length, 1);
    assert.equal(d.lowPriority.length, 1);
    assert.equal(d.watchers.failing[0].name, "Test watcher");
    assert.match(d.watchers.failing[0].error, /timeout/);
    assert.ok(d.watchers.alerts >= 3);
    assert.match(d.text, /Critical alerts nobody acknowledged \(1\)/);
    assert.match(d.text, /For your information \(1\)/);
    assert.match(d.text, /Watchers that are failing/);
    assert.match(renderDigest({ ...d }, { ...h.settings, language: "es" }), /Alertas críticas sin confirmar/);
});

test("the digest runs once a day at the configured time, never inside quiet hours, and retries when nothing is reachable", async () => {
    const early = digestRig({ now: new Date(2026, 11, 24, 7, 59).getTime() });
    assert.equal(early.service.isDue(), false);
    const quiet = digestRig({ now: new Date(2026, 11, 24, 6, 0).getTime(), stored: { digest: { time: "06:00" } } });
    assert.equal(quiet.service.isDue(), false);
    const custom = digestRig({ now: new Date(2026, 11, 24, 9, 31).getTime(), stored: { digest: { time: "09:30" } } });
    assert.equal(custom.service.isDue(), true);
    const off = digestRig({ now: new Date(2026, 11, 24, 9, 0).getTime(), stored: { digest: { enabled: false } } });
    assert.equal(off.service.isDue(), false);
    const lonely = harness({ now: new Date(2026, 11, 24, 8, 5).getTime() });
    const service = new DigestService({ store: lonely.store, router: lonely.router, settings: () => lonely.settings, now: () => lonely.clock.now });
    assert.equal(await service.tick(), true);
    assert.equal(service.isDue(), false);
    lonely.clock.now += 11 * MIN;
    assert.equal(service.isDue(), true);
    lonely.transport.add("c1", "desktop");
    assert.equal(await service.tick(), true);
    lonely.clock.now += 11 * MIN;
    assert.equal(service.isDue(), false);
});

test("an on-demand request delivers right away, and the CLI request flag is consumed once", async () => {
    const { h, service } = digestRig({ now: new Date(2026, 11, 24, 7, 50).getTime() });
    assert.equal(await service.tick(), false);
    service.requestSend();
    assert.equal(await service.tick(), true);
    assert.equal(h.transport.ofType("digest").length, 1);
    assert.equal(await service.tick(), false);
});

test("the LLM summary is off by default, opt-in, capped per day, and failures never block the digest", async () => {
    const calls: string[] = [];
    const summarize = async (input: string) => { calls.push(input); return "Atlas was down overnight."; };
    const off = digestRig({ summarize });
    assert.equal((await off.service.generate()).summary, undefined);
    assert.equal(calls.length, 0);
    const on = digestRig({ summarize, stored: { digest: { summary: true } } });
    for (let i = 0; i < 5; i++) await on.service.generate();
    assert.equal(calls.length, 3);
    assert.match((await digestRig({ summarize, stored: { digest: { summary: true } } }).service.generate()).text, /Atlas was down overnight/);
    const broken = digestRig({ summarize: async () => { throw new Error("llm down"); }, stored: { digest: { summary: true } } });
    const data = await broken.service.generate();
    assert.equal(data.summary, undefined);
    assert.ok(data.text.length > 0);
});

function suggestionRig(over: { stored?: Record<string, unknown> } = {}) {
    const h = harness({ now: NOON, stored: over.stored });
    h.transport.add("c1", "desktop");
    const ran: Array<{ tool: string; params: Record<string, unknown> }> = [];
    const manager = new AlertManager({
        store: h.store, router: h.router, settings: () => h.settings, now: () => h.clock.now,
        runAction: (_w, action) => { ran.push({ tool: action.tool, params: action.params }); },
    });
    const suggestion = { label: "Restart Atlas", tool: "restart_service", params: { name: "atlas" } };
    return { h, manager, ran, suggestion };
}

const flushAll = async () => { await flush(); await flush(); };

test("alerts carry suggestions, the wire payload hides tool and params, and nothing runs until the owner acks with the action", async () => {
    const { h, manager, ran, suggestion } = suggestionRig();
    const w = h.watcher({ spec: { host: "x", port: 1, suggestions: [suggestion] }, breakQuiet: true });
    const id = manager.ingest(w, [event()]).alerts[0];
    const stored = h.store.getAlert(id)!;
    assert.deepEqual(stored.suggestions, [{ id: "s1", label: "Restart Atlas", tool: "restart_service", params: { name: "atlas" } }]);
    const frame = h.transport.to("c1", "alert")[0].frame;
    assert.deepEqual(frame.suggestions, [{ id: "s1", label: "Restart Atlas" }]);
    await flushAll();
    assert.deepEqual(ran, []);
    manager.acknowledge([id], "ack", { via: "tap", suggestionId: "s1" });
    await flushAll();
    assert.deepEqual(ran, [{ tool: "restart_service", params: { name: "atlas" } }]);
    const [row] = h.store.listActions(id);
    assert.deepEqual([row.mode, row.status, row.suggestionId], ["owner", "done", "s1"]);
    manager.acknowledge([id], "ack", { via: "tap", suggestionId: "s1" });
    await flushAll();
    assert.equal(ran.length, 1);
});

test("a suggestion only runs on an ack of an open alert, never on snooze, dismiss, a closed alert or an unknown id", async () => {
    const { h, manager, ran, suggestion } = suggestionRig();
    const w = h.watcher({ spec: { host: "x", port: 1, suggestions: [suggestion] } });
    const a = manager.ingest(w, [event({ alertKey: "svc:a" })]).alerts[0];
    manager.acknowledge([a], "snooze", { via: "tap", suggestionId: "s1" });
    manager.acknowledge([a], "dismiss", { via: "tap", suggestionId: "s1" });
    manager.acknowledge([a], "ack", { via: "tap", suggestionId: "s1" });
    await flushAll();
    assert.equal(ran.length, 0);
    const b = manager.ingest(w, [event({ alertKey: "svc:b" })]).alerts[0];
    manager.acknowledge([b], "ack", { via: "tap", suggestionId: "s9" });
    await flushAll();
    assert.equal(ran.length, 0);
    assert.deepEqual(h.store.listActions(b), []);
});

test("suggestions from untrusted events and external watchers are dropped; malformed ones are ignored", () => {
    const { h, manager, suggestion } = suggestionRig();
    const trusted = h.watcher({ id: "t" });
    const id = manager.ingest(trusted, [event({ alertKey: "svc:t", suggestions: [{ id: "x", ...suggestion }] })]).alerts[0];
    assert.equal(h.store.getAlert(id)!.suggestions.length, 1);
    const untrusted = manager.ingest(h.watcher({ id: "u" }), [event({ alertKey: "svc:u", untrusted: true, suggestions: [{ id: "x", ...suggestion }] })]).alerts[0];
    assert.deepEqual(h.store.getAlert(untrusted)!.suggestions, []);
    const external = manager.ingest(h.watcher({ id: "e", origin: "external", spec: { host: "x", port: 1, suggestions: [suggestion] } }), [event({ alertKey: "svc:e" })]).alerts[0];
    assert.deepEqual(h.store.getAlert(external)!.suggestions, []);
    assert.deepEqual(normalizeSuggestions([{ label: "", tool: "x" }, { label: "ok", tool: "bad tool!" }, "str", null, { label: "fine", tool: "t_1", params: [1] }]).map(s => s.params), [{}]);
});

test("auto-act is off and empty by default, so critical alerts only suggest", async () => {
    const { h, manager, ran, suggestion } = suggestionRig();
    assert.deepEqual(h.settings.autoAct, { enabled: false, allow: [] });
    manager.ingest(h.watcher({ breakQuiet: true, spec: { host: "x", port: 1, suggestions: [suggestion] } }), [event()]);
    await flushAll();
    assert.deepEqual(ran, []);
});

const RULE = { kind: "service.down", tool: "restart_service", params: { name: "atlas" } };

test("an allow-listed auto-act runs for a trusted critical alert, is audited and is announced on the alert", async () => {
    const { h, manager, ran, suggestion } = suggestionRig({ stored: { autoAct: { enabled: true, allow: [RULE] } } });
    const w = h.watcher({ breakQuiet: true, spec: { host: "x", port: 1, suggestions: [suggestion] } });
    const id = manager.ingest(w, [event()]).alerts[0];
    await flushAll();
    assert.deepEqual(ran, [{ tool: "restart_service", params: { name: "atlas" } }]);
    const [row] = h.store.listActions(id);
    assert.deepEqual([row.mode, row.status, row.tool], ["auto", "done", "restart_service"]);
    assert.match(h.store.getAlert(id)!.body, /Auto-action done: Restart Atlas/);
    assert.equal(h.transport.to("c1", "alert_update").pop()!.frame.action, "updated");
});

test("auto-act is refused for non-critical, untrusted, mismatching or switched-off cases and is rate limited", async () => {
    const on = { autoAct: { enabled: true, allow: [RULE] } };
    const guard = async (watcher: Parameters<Harness["watcher"]>[0], ev: Parameters<typeof event>[0], stored: Record<string, unknown> = on) => {
        const r = suggestionRig({ stored });
        manager_ran.length = 0;
        r.manager.ingest(r.h.watcher({ spec: { host: "x", port: 1, suggestions: [r.suggestion] }, ...watcher }), [event(ev)]);
        await flushAll();
        return r.ran.length;
    };
    const manager_ran: unknown[] = [];
    assert.equal(await guard({ breakQuiet: false }, {}, { ...on, criticalClasses: [] }), 0);
    assert.equal(await guard({ breakQuiet: true }, { untrusted: true }), 0);
    assert.equal(await guard({ breakQuiet: true }, { taintSources: ["email"] }), 0);
    assert.equal(await guard({ breakQuiet: true }, {}, { autoAct: { enabled: false, allow: [RULE] } }), 0);
    assert.equal(await guard({ breakQuiet: true }, {}, { autoAct: { enabled: true, allow: [{ ...RULE, params: { name: "other" } }] } }), 0);
    assert.equal(await guard({ breakQuiet: true }, {}, { autoAct: { enabled: true, allow: [{ ...RULE, kind: "x.other" }] } }), 0);
    assert.equal(await guard({ breakQuiet: true, id: "wx" }, {}, { autoAct: { enabled: true, allow: [{ ...RULE, watcherId: "someone-else" }] } }), 0);
    const r = suggestionRig({ stored: on });
    const w = r.h.watcher({ breakQuiet: true, spec: { host: "x", port: 1, suggestions: [r.suggestion] } });
    r.manager.ingest(w, [event({ alertKey: "svc:1" })]);
    await flushAll();
    r.manager.ingest(w, [event({ alertKey: "svc:2" })]);
    await flushAll();
    assert.equal(r.ran.length, 1);
    r.h.clock.now += 61 * MIN;
    r.manager.ingest(w, [event({ alertKey: "svc:3" })]);
    await flushAll();
    assert.equal(r.ran.length, 2);
});

test("a failing auto-act is audited as failed and the alert still escalates", async () => {
    const r = suggestionRig({ stored: { autoAct: { enabled: true, allow: [RULE] } } });
    const manager = new AlertManager({
        store: r.h.store, router: r.h.router, settings: () => r.h.settings, now: () => r.h.clock.now,
        runAction: () => { throw new Error("tool refused"); },
    });
    const w = r.h.watcher({ breakQuiet: true, spec: { host: "x", port: 1, suggestions: [r.suggestion] } });
    const id = manager.ingest(w, [event()]).alerts[0];
    await flushAll();
    const [row] = r.h.store.listActions(id);
    assert.deepEqual([row.mode, row.status, row.error], ["auto", "failed", "tool refused"]);
    assert.match(r.h.store.getAlert(id)!.body, /Auto-action failed/);
    assert.ok(r.h.store.getAlert(id)!.nextEscalationAt);
});

test("autoActAllowed needs every condition at once", () => {
    const s = { enabled: true, allow: [RULE] };
    const ctx = { critical: true, trusted: true, watcherId: "w", kind: "service.down" };
    const sug = { id: "s1", label: "x", tool: "restart_service", params: { name: "atlas" } };
    assert.equal(autoActAllowed(s, ctx, sug), true);
    assert.equal(autoActAllowed(s, { ...ctx, critical: false }, sug), false);
    assert.equal(autoActAllowed(s, { ...ctx, trusted: false }, sug), false);
    assert.equal(autoActAllowed({ ...s, enabled: false }, ctx, sug), false);
    assert.equal(autoActAllowed(s, ctx, { ...sug, tool: "other" }), false);
    assert.equal(autoActAllowed({ enabled: true, allow: [] }, ctx, sug), false);
});
