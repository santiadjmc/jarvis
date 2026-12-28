import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { AlertManager } from "../awareness/manager";
import { EchoAnnouncer } from "../awareness/echo";
import { FcmSender } from "../awareness/fcm";
import { ladderPlan } from "../awareness/escalation";
import { buildRungs } from "../awareness/rungs";
import { DEFAULT_CRITICAL_CLASSES, loadSettings, quietEnd } from "../awareness/settings";
import { FakeTelephony } from "../awareness/telephony";
import { TelegramChannel, type ChannelDeps } from "../telegram/channel";
import { memoryStore } from "../telegram/settings";
import { FakeTelegram, callbackUpdate } from "./telegramHarness";
import { MIN, NOON, TWO_AM, event, harness, type Harness } from "./awarenessHarness";

interface Rig {
    h: Harness;
    telegram: string[];
    echoCalls: string[];
    telephony: FakeTelephony;
    manager: AlertManager;
}

function rig(opts: { now?: number; stored?: Record<string, unknown>; echo?: boolean; telegram?: boolean } = {}): Rig {
    const h = harness({ now: opts.now, stored: opts.stored });
    const telegram: string[] = [];
    if (opts.telegram !== false) h.router.addChannel({ name: "telegram", ready: () => true, send: alert => { telegram.push(alert.id); return Promise.resolve(true); } });
    const echoCalls: string[] = [];
    const echo = new EchoAnnouncer(opts.echo ? { token: "vm-token", device: "echo" } : null, async url => { echoCalls.push(url); return new Response("ok"); });
    const telephony = new FakeTelephony();
    const manager = new AlertManager({ store: h.store, router: h.router, settings: () => h.settings, now: () => h.clock.now, runAction: () => {}, rungs: buildRungs({ store: h.store, router: h.router, fcm: new FcmSender({ path: null }), echo, telephony }) });
    return { h, telegram, echoCalls, telephony, manager };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function advance(r: Rig, ms: number): Promise<void> {
    r.h.clock.now += ms;
    r.manager.tick();
    await flush();
}

function rungs(r: Rig, id: string): Array<{ channel: string; result: string | null; step: number }> {
    return r.h.store.listDeliveries(id).filter(d => d.channel === id || d.step >= 1).map(d => ({ channel: d.channel, result: d.result, step: d.step }));
}

function raise(r: Rig, over: Parameters<Harness["watcher"]>[0] = {}): string {
    r.h.transport.add("c-desktop", "desktop");
    r.h.transport.add("c-phone", "android");
    r.h.presence.set("c-desktop", { state: "active", focused: true, idleMs: 100, dnd: false, at: r.h.clock.now });
    return r.manager.ingest(r.h.watcher(over), [event()]).alerts[0];
}

function result(r: Rig, id: string, channel: string): string | undefined {
    return r.h.store.listDeliveries(id).find(d => d.channel === channel)?.result ?? undefined;
}

test("the ladder plan follows the configured timings in order", () => {
    const s = loadSettings({}, { ladder: { fcmAfterMs: 5000, telegramAfterMs: 1000 } });
    assert.deepEqual(ladderPlan(s.ladder).map(x => [x.id, x.at]), [["telegram", 1000], ["fcm", 5000], ["echo", 120_000], ["sms", 180_000], ["call", 300_000]]);
});

test("an urgency 3 alert walks the rungs at their configured times", async () => {
    const r = rig({ echo: true });
    const id = raise(r);
    assert.equal(r.h.transport.to("c-desktop", "alert").length, 1);
    assert.equal(r.h.transport.to("c-phone", "alert").length, 0);
    assert.deepEqual(r.telegram, []);
    await advance(r, 29_000);
    assert.equal(r.h.store.listDeliveries(id).filter(d => d.step >= 1).length, 0);
    await advance(r, 2_000);
    assert.equal(r.h.transport.to("c-phone", "alert").length, 1);
    assert.equal(result(r, id, "fcm"), "skipped");
    assert.deepEqual(r.telegram, []);
    await advance(r, 30_000);
    assert.deepEqual(r.telegram, [id]);
    assert.equal(result(r, id, "telegram"), "sent");
    assert.deepEqual(r.echoCalls, []);
    await advance(r, 60_000);
    assert.equal(r.echoCalls.length, 1);
    assert.match(r.echoCalls[0], /^https:\/\/api-v2\.voicemonkey\.io\/announcement\?/);
    assert.equal(result(r, id, "echo"), "sent");
    await advance(r, 8 * MIN);
    assert.equal(r.h.store.getAlert(id)!.state, "expired_unacked");
    assert.equal(r.h.store.getAlert(id)!.nextEscalationAt, null);
});

test("the Echo rung is skipped without a Voice Monkey token and the ladder carries on", async () => {
    const r = rig({ echo: false });
    const id = raise(r);
    await advance(r, 3 * MIN + 1000);
    assert.equal(result(r, id, "echo"), "skipped");
    assert.equal(result(r, id, "telegram"), "sent");
    assert.equal(r.h.store.getAlert(id)!.state, "delivered");
});

test("sms and voice call rungs are off by default and run through the provider interface when enabled", async () => {
    const off = rig();
    const offId = raise(off);
    await advance(off, 6 * MIN);
    assert.deepEqual([off.telephony.sms, off.telephony.calls], [[], []]);
    assert.equal(result(off, offId, "sms"), "skipped");
    const on = rig({ stored: { telephony: { smsEnabled: true, callEnabled: true } } });
    const onId = raise(on);
    await advance(on, 3 * MIN + 1000);
    assert.deepEqual([on.telephony.sms, on.telephony.calls], [[onId], []]);
    await advance(on, 2 * MIN);
    assert.deepEqual(on.telephony.calls, [onId]);
});

test("an ack anywhere stops the remaining rungs and tells every device", async () => {
    const r = rig({ echo: true });
    const id = raise(r);
    await advance(r, 31_000);
    r.manager.acknowledge([id], "ack", { deviceId: "dev-c-phone", via: "tap" });
    for (const c of ["c-desktop", "c-phone"]) {
        const update = r.h.transport.to(c, "alert_update").pop()!.frame;
        assert.deepEqual([update.state, update.action], ["acked", "ack"]);
    }
    await advance(r, 10 * MIN);
    assert.deepEqual(r.telegram, []);
    assert.deepEqual(r.echoCalls, []);
    assert.equal(r.h.store.getAlert(id)!.state, "acked");
});

test("a wrong ack token is rejected and the right one stops the ladder", async () => {
    const r = rig();
    const id = raise(r);
    const token = r.h.store.getAlert(id)!.ackToken!;
    assert.ok(token.length >= 16);
    r.manager.acknowledge([id], "ack", { via: "tap", ackToken: "nope" });
    assert.equal(r.h.store.getAlert(id)!.state, "delivered");
    r.manager.acknowledge([id], "ack", { via: "tap", ackToken: token });
    assert.equal(r.h.store.getAlert(id)!.state, "acked");
});

test("snooze pauses the ladder and re-arms it from the start when it wakes", async () => {
    const r = rig();
    const id = raise(r);
    await advance(r, 45_000);
    r.manager.acknowledge([id], "snooze", { via: "telegram" });
    assert.equal(r.h.store.getAlert(id)!.state, "snoozed");
    await advance(r, 14 * MIN);
    assert.deepEqual(r.telegram, []);
    await advance(r, 2 * MIN);
    const woke = r.h.store.getAlert(id)!;
    assert.equal(woke.state, "delivered");
    assert.equal(woke.escalationStep, 0);
    assert.equal(woke.ladderStartedAt, r.h.clock.now);
    await advance(r, 61_000);
    assert.deepEqual(r.telegram, [id]);
});

test("a restart resumes the ladder from the database", async () => {
    const r = rig();
    const id = raise(r);
    await advance(r, 31_000);
    const stored = r.h.store.getAlert(id)!;
    assert.equal(stored.escalationStep, 1);
    assert.ok(stored.nextEscalationAt! > r.h.clock.now);
    const resumed = new AlertManager({
        store: r.h.store, router: r.h.router, settings: () => r.h.settings, now: () => r.h.clock.now, runAction: () => {},
        rungs: buildRungs({ store: r.h.store, router: r.h.router, fcm: new FcmSender({ path: null }), echo: new EchoAnnouncer(null), telephony: r.telephony }),
    });
    r.h.clock.now += 30_000;
    resumed.tick();
    await flush();
    assert.deepEqual(r.telegram, [id]);
    assert.equal(r.h.store.getAlert(id)!.escalationStep, 2);
});

test("an interval driven by fake timers keeps climbing the ladder", async () => {
    mock.timers.enable({ apis: ["setInterval", "Date"], now: NOON });
    try {
        const r = rig();
        const live = new AlertManager({
            store: r.h.store, router: r.h.router, settings: () => r.h.settings, runAction: () => {},
            rungs: buildRungs({ store: r.h.store, router: r.h.router, fcm: new FcmSender({ path: null }), echo: new EchoAnnouncer(null), telephony: r.telephony }),
        });
        r.h.transport.add("c-desktop", "desktop");
        const id = live.ingest(r.h.watcher(), [event()]).alerts[0];
        const timer = setInterval(() => live.tick(), 1000);
        mock.timers.tick(59_000);
        await flush();
        assert.deepEqual(r.telegram, []);
        mock.timers.tick(2_000);
        await flush();
        assert.deepEqual(r.telegram, [id]);
        clearInterval(timer);
    } finally {
        mock.timers.reset();
    }
});

test("quiet hours: notifies and non-critical interrupts are held, critical breaks through with the whole ladder", async () => {
    const r = rig({ now: TWO_AM, stored: { criticalClasses: [] } });
    r.h.transport.add("c-phone", "android");
    const notify = r.manager.ingest(r.h.watcher({ id: "n", rules: { byKind: { "x.note": 2 } } }), [event({ kind: "x.note", alertKey: "note:1" })]).alerts[0];
    assert.equal(r.h.store.getAlert(notify)!.held, true);
    const plain = r.manager.ingest(r.h.watcher({ id: "p" }), [event({ alertKey: "svc:plain" })]).alerts[0];
    const held = r.h.store.getAlert(plain)!;
    assert.equal(held.held, true);
    assert.equal(held.deliverAfter, quietEnd(TWO_AM, r.h.settings.quietHours));
    assert.equal(held.nextEscalationAt, null);
    assert.equal(r.h.transport.to("c-phone", "alert").length, 0);
    const crit = r.manager.ingest(r.h.watcher({ id: "c", breakQuiet: true }), [event({ alertKey: "svc:crit" })]).alerts[0];
    assert.equal(r.h.transport.to("c-phone", "alert").length, 1);
    await advance(r, 61_000);
    assert.deepEqual(r.telegram, [crit]);
    await advance(r, 10 * MIN);
    assert.equal(r.h.store.getAlert(crit)!.state, "expired_unacked");
});

test("the default critical classes are server down, unusual login and smoke or leak", () => {
    assert.deepEqual(loadSettings({}, {}).criticalClasses, DEFAULT_CRITICAL_CLASSES);
    for (const c of ["service.down", "security.unusual_login", "sensor.smoke", "sensor.leak"]) assert.ok(DEFAULT_CRITICAL_CLASSES.includes(c), c);
    assert.deepEqual(loadSettings({}, { criticalClasses: ["Sensor.Water", "bad class!"] }).criticalClasses, ["sensor.water"]);
});

test("a critical class breaks quiet hours without the watcher flag, but never from untrusted or external sources", () => {
    const r = rig({ now: TWO_AM, stored: { criticalClasses: ["service.down"] } });
    r.h.transport.add("c-phone", "android");
    const trusted = r.manager.ingest(r.h.watcher({ id: "t" }), [event({ alertKey: "svc:t" })]).alerts[0];
    assert.equal(r.h.store.getAlert(trusted)!.breakQuiet, true);
    assert.equal(r.h.store.getAlert(trusted)!.held, false);
    const untrusted = r.manager.ingest(r.h.watcher({ id: "u" }), [event({ alertKey: "svc:u", untrusted: true })]).alerts[0];
    assert.equal(r.h.store.getAlert(untrusted)!.held, true);
    const external = r.manager.ingest(r.h.watcher({ id: "e", origin: "external" }), [event({ alertKey: "svc:e" })]).alerts[0];
    assert.equal(r.h.store.getAlert(external)!.held, true);
    const other = r.manager.ingest(r.h.watcher({ id: "o", rules: { byKind: { "x.note": 3 } } }), [event({ kind: "x.note", alertKey: "svc:o" })]).alerts[0];
    assert.equal(r.h.store.getAlert(other)!.held, true);
});

function telegramRig(ack: ChannelDeps["acknowledge"]) {
    const api = new FakeTelegram();
    const channel = new TelegramChannel({
        api, store: memoryStore({ ownerChatId: "42" }), env: { TELEGRAM_BOT_TOKEN: "t" }, ownerKeyId: () => "k",
        register: () => {}, unregister: () => {}, chat: async () => {}, cancel: () => {}, approve: () => "accepted",
        toPcm: async a => a, transcribe: async () => "", speak: async () => null, acknowledge: ack,
    });
    channel.setActive(true);
    return { api, channel };
}

test("the Telegram rung sends ACK and SNOOZE buttons and the callbacks drive the manager, even after a restart", async () => {
    const r = rig({ telegram: false });
    let id = "";
    const first = telegramRig((alertId, action) => void r.manager.acknowledge([alertId], action, { via: "telegram" }));
    r.h.router.addChannel({ name: "telegram", ready: () => first.channel.alertsReady(), send: alert => first.channel.sendAlert(alert) });
    id = raise(r);
    await advance(r, 61_000);
    assert.equal(result(r, id, "telegram"), "sent");
    const msg = first.api.sent[0];
    assert.deepEqual(msg.keyboard!.inline_keyboard[0].map(b => b.text), ["ACK", "SNOOZE 15m"]);
    const restarted = telegramRig((alertId, action) => void r.manager.acknowledge([alertId], action, { via: "telegram" }));
    const snooze = msg.keyboard!.inline_keyboard[0][1].callback_data;
    await restarted.channel.handle(callbackUpdate(42, snooze, { messageId: msg.id }) as any);
    const snoozed = r.h.store.getAlert(id)!;
    assert.equal(snoozed.state, "snoozed");
    assert.ok(snoozed.deliverAfter! - r.h.clock.now > 14 * MIN);
    assert.deepEqual(r.h.store.listAcks(id).map(a => [a.via, a.action]), [["telegram", "snooze"]]);
    r.h.router.addChannel({ name: "telegram", ready: () => restarted.channel.alertsReady(), send: alert => restarted.channel.sendAlert(alert) });
    await advance(r, 16 * MIN);
    await advance(r, 61_000);
    const again = restarted.api.sent[0];
    const ack = again.keyboard!.inline_keyboard[0][0].callback_data;
    await restarted.channel.handle(callbackUpdate(42, ack, { messageId: again.id }) as any);
    assert.equal(r.h.store.getAlert(id)!.state, "acked");
    assert.equal(r.h.transport.to("c-phone", "alert_update").pop()!.frame.state, "acked");
    await restarted.channel.handle(callbackUpdate(42, ack, { messageId: again.id }) as any);
    assert.equal(r.h.store.listAcks(id).length, 2);
});

test("an ack recorded by the CLI process is broadcast by the server on its next tick", async () => {
    const r = rig();
    const id = raise(r);
    r.h.store.updateAlert(id, { state: "acked", nextEscalationAt: null, expiresAt: null }, r.h.clock.now);
    r.h.store.insertAck({ alertId: id, deviceId: null, via: "cli", action: "ack", at: r.h.clock.now + 1 });
    r.h.clock.now += 1000;
    r.manager.tick();
    assert.equal(r.h.transport.to("c-phone", "alert_update").pop()!.frame.state, "acked");
    await advance(r, 10 * MIN);
    assert.deepEqual(r.telegram, []);
});
