import { openClient, startRig, type Rig } from "./awarenessWsHarness";
import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { awareness, resetAwarenessForTests } from "../awareness/engine";
import { event } from "./awarenessHarness";
import { testKey } from "./authHelpers";
import { getDb } from "../db/connection";

process.env.JARVIS_QUIET_HOURS = "off";

let rig: Rig;

before(async () => {
    rig = await startRig();
});

after(async () => {
    resetAwarenessForTests();
    await rig?.stop();
});

afterEach(() => {
    getDb().exec("DELETE FROM alerts; DELETE FROM events; DELETE FROM watchers;");
});

const open = (opts: Parameters<typeof openClient>[1] = {}) => openClient(rig.url, opts);

function raise(urgency: 2 | 3 = 3) {
    const engine = awareness();
    const w = engine.store.insertWatcher({
        name: "Atlas", kind: "port", spec: { host: "127.0.0.1", port: 1 }, intervalMs: 30_000, defaultUrgency: urgency, maxUrgency: 3,
        rules: { byKind: { "service.down": urgency } }, breakQuiet: true,
    });
    const result = engine.manager.ingest(w, [event({ alertKey: `svc:${w.id}`, facts: { name: "Atlas", port: 1, failures: 3 } })]);
    return { engine, watcher: w, alertId: result.alerts[0] };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 100));

test("the server advertises the alerts feature", async () => {
    const s = await open({ hello: false });
    assert.ok(s.connected.features.includes("alerts"));
    s.client.close();
});

test("device_presence is accepted and malformed presence is rejected", async () => {
    const s = await open({ features: ["alerts"] });
    s.client.send({ type: "device_presence", state: "active", focused: true, idleMs: 1200, dnd: false, screenOn: true });
    await s.client.request({ type: "ping" });
    assert.equal(s.frames.filter(f => f.type === "error").length, 0);
    const ws = (s.client as any).socket;
    ws.send(JSON.stringify({ type: "device_presence", id: crypto.randomUUID(), state: "sleeping", focused: true, idleMs: -1, dnd: false }));
    const err = await s.waitFor("error");
    assert.equal(err.code, "VALIDATION_ERROR");
    s.client.close();
});

test("an alert reaches the best device, is acknowledged from another, and the first one is told", async () => {
    const desktop = await open({ type: "desktop", features: ["alerts"] });
    const phone = await open({ type: "android", features: ["alerts"] });
    desktop.client.send({ type: "device_presence", state: "active", focused: true, idleMs: 100, dnd: false });
    await desktop.client.request({ type: "ping" });
    const { alertId } = raise(3);
    const alert = await desktop.waitFor("alert");
    assert.equal(alert.id, alertId);
    assert.equal(alert.urgency, 3);
    assert.equal(alert.route.overlay, true);
    assert.equal(alert.route.speak, true);
    assert.match(alert.spoken ?? "", /^Sir, Atlas/);
    await settle();
    assert.equal(phone.frames.filter(f => f.type === "alert").length, 0);
    phone.client.send({ type: "alert_ack", ids: [alertId], action: "ack" });
    const update = await desktop.waitFor("alert_update", m => m.id === alertId && m.state === "acked");
    assert.equal(update.action, "ack");
    assert.ok(update.deviceId);
    await phone.waitFor("alert_update", m => m.id === alertId && m.state === "acked");
    desktop.client.send({ type: "alert_shown", alertId });
    await desktop.client.request({ type: "ping" });
    assert.deepEqual(desktop.invalid, []);
    assert.deepEqual(phone.invalid, []);
    desktop.client.close();
    phone.client.close();
});

test("escalation sends the alert to every device, and an ack stops it", async () => {
    const desktop = await open({ type: "desktop", features: ["alerts"] });
    const phone = await open({ type: "android", features: ["alerts"] });
    desktop.client.send({ type: "device_presence", state: "active", focused: true, idleMs: 100, dnd: false });
    await desktop.client.request({ type: "ping" });
    const { engine, alertId } = raise(3);
    await desktop.waitFor("alert");
    engine.store.updateAlert(alertId, { ladderStartedAt: Date.now() - 31_000, nextEscalationAt: Date.now() - 1 }, Date.now());
    engine.manager.tick();
    const escalated = await phone.waitFor("alert", m => m.id === alertId);
    assert.equal(escalated.route.speak, true);
    assert.equal(escalated.step, 1);
    desktop.client.send({ type: "alert_ack", ids: [alertId], action: "snooze", snoozeMs: 120_000 });
    await phone.waitFor("alert_update", m => m.id === alertId && m.state === "snoozed");
    assert.ok(engine.store.getAlert(alertId)!.deliverAfter! > Date.now());
    desktop.client.close();
    phone.client.close();
});

test("a client without the alerts feature gets a proactive_message copy instead", async () => {
    const legacy = await open({ type: "android" });
    const modern = await open({ type: "desktop", features: ["alerts"] });
    const { alertId } = raise(3);
    const copy = await legacy.waitFor("proactive_message");
    assert.equal(copy.message.id, alertId);
    assert.match(copy.message.content, /failed 3 checks/);
    assert.equal(legacy.frames.filter(f => f.type === "alert").length, 0);
    await modern.waitFor("alert");
    assert.equal(modern.frames.filter(f => f.type === "proactive_message").length, 0);
    legacy.client.close();
    modern.client.close();
});

test("open alerts are replayed as alert_pending when a device connects", async () => {
    const { alertId } = raise(3);
    const late = await open({ type: "desktop", features: ["alerts"], hello: false });
    late.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, deviceName: "Late", deviceType: "desktop", capabilities: [], features: ["alerts"] });
    const pending = await late.waitFor("alert_pending");
    assert.ok(pending.alerts.some(a => a.id === alertId));
    assert.deepEqual(late.invalid, []);
    late.client.close();
});

test("only the admin key can acknowledge alerts", async () => {
    const { alertId, engine } = raise(2);
    const weak = testKey("alerts-weak", "user", ["chat:send"]);
    const s = await open({ key: weak.key, type: "desktop", features: ["alerts"] });
    s.client.send({ type: "alert_ack", ids: [alertId], action: "ack" });
    const err = await s.waitFor("error");
    assert.equal(err.code, "PERMISSION_DENIED");
    assert.notEqual(engine.store.getAlert(alertId)!.state, "acked");
    s.client.close();
});


test("a device registers its push token and only the owner key may", async () => {
    const phone = await open({ type: "android", features: ["alerts"] });
    phone.client.send({ type: "device_push_token", token: "fcm-token-1" });
    await phone.client.request({ type: "ping" });
    const stored = awareness().store.listPushTokens();
    assert.ok(stored.some(t => t.token === "fcm-token-1" && t.deviceId === phone.deviceId));
    phone.client.send({ type: "device_push_token", token: "fcm-token-2" });
    await phone.client.request({ type: "ping" });
    assert.deepEqual(awareness().store.listPushTokens().filter(t => t.deviceId === phone.deviceId).map(t => t.token), ["fcm-token-2"]);
    const weak = testKey("push-weak", "user", ["chat:send"]);
    const s = await open({ key: weak.key, type: "android", features: ["alerts"] });
    s.client.send({ type: "device_push_token", token: "evil" });
    assert.equal((await s.waitFor("error")).code, "PERMISSION_DENIED");
    assert.ok(!awareness().store.listPushTokens().some(t => t.token === "evil"));
    phone.client.close();
    s.client.close();
});

test("digest_request answers the asking device with a digest frame", async () => {
    const s = await open({ type: "desktop", features: ["alerts"] });
    s.client.send({ type: "digest_request" });
    const reply = await s.waitFor("digest");
    assert.ok(Array.isArray(reply.held));
    assert.equal(typeof reply.text, "string");
    s.client.close();
});

test("an ack with a suggestion id runs the suggested action once, and the owner key is required", async () => {
    const engine = awareness();
    const s = await open({ type: "desktop", features: ["alerts"] });
    const w = engine.store.insertWatcher({
        name: "Atlas", kind: "port", spec: { host: "127.0.0.1", port: 1, suggestions: [{ label: "Restart", tool: "restart_service", params: { name: "atlas" } }] }, intervalMs: 30_000,
        defaultUrgency: 2, maxUrgency: 3, rules: { byKind: { "service.down": 2 } },
    });
    const id = engine.manager.ingest(w, [event({ alertKey: `svc:${w.id}`, facts: { name: "Atlas", port: 1, failures: 3 } })]).alerts[0];
    const alert = await s.waitFor("alert", m => m.id === id);
    assert.deepEqual(alert.suggestions, [{ id: "s1", label: "Restart" }]);
    s.client.send({ type: "alert_ack", ids: [id], action: "ack", suggestionId: "s1", ackToken: alert.ackToken });
    await s.waitFor("alert_update", m => m.id === id && m.state === "acked");
    await settle();
    const actions = engine.store.listActions(id);
    assert.equal(actions.length, 1);
    assert.deepEqual([actions[0].mode, actions[0].suggestionId], ["owner", "s1"]);
    s.client.close();
});
