import { MASTER_KEY } from "./claudeCliEnv";
import assert from "node:assert/strict";
import test, { after, afterEach, before } from "node:test";
import { setAutonomy } from "../agent/autonomy";
import { awareness, resetAwarenessForTests } from "../awareness/engine";
import { saveSettings } from "../awareness/settings";
import { getDb } from "../db/connection";
import connectionManager from "../server/ws/ConnectionManager";
import { TelegramService } from "../telegram/service";
import { memoryStore } from "../telegram/settings";
import { FakeTelegram, callbackUpdate, textUpdate, until } from "./telegramHarness";
import { NOON, event, harness, TWO_AM } from "./awarenessHarness";
import { quietEnd } from "../awareness/settings";

const OWNER = 777;
const ENV = { TELEGRAM_BOT_TOKEN: "1:token" } as NodeJS.ProcessEnv;

let api: FakeTelegram;
let service: TelegramService;

async function boot(env: NodeJS.ProcessEnv = ENV, stored = {}): Promise<void> {
    api = new FakeTelegram();
    service = new TelegramService({ api, store: memoryStore(stored), env });
    await service.start();
}

before(() => {
    assert.ok(MASTER_KEY);
    saveSettings({ quietHours: { enabled: false, start: "23:00", end: "07:30" } });
});

afterEach(async () => {
    await service?.stop();
    setAutonomy("ask", "test");
    getDb().exec("DELETE FROM alerts; DELETE FROM events; DELETE FROM watchers;");
});

after(() => {
    resetAwarenessForTests();
});

async function pair(): Promise<void> {
    await until(() => service.status().pairingCode !== null);
    api.push(textUpdate(OWNER, `/start ${service.status().pairingCode}`));
    await until(() => service.status().paired);
}

test("without a token the channel stays off and reports it", async () => {
    await boot({});
    const status = service.status();
    assert.equal(status.tokenSet, false);
    assert.equal(status.enabled, false);
    assert.equal(status.running, false);
    assert.equal(service.running(), false);
});

test("starting polls the bot, issues a pairing code and pairs the first chat that sends it", async () => {
    await boot();
    await until(() => service.status().running && service.status().pairingCode !== null);
    assert.equal(service.status().botUsername, "jarvis_test_bot");
    assert.equal(service.status().paired, false);
    api.push(textUpdate(555, "/start WRONGONE"));
    api.push(textUpdate(OWNER, "hello?"));
    await pair();
    assert.equal(service.status().ownerChatId, String(OWNER));
    assert.equal(service.status().pairingCode, null);
    await until(() => api.texts(String(OWNER)).some(t => /Paired/.test(t)));
    assert.equal(api.texts("555").length, 0);
});

test("a paired owner gets answers from the real chat pipeline in a stable conversation", async () => {
    await boot();
    await pair();
    api.push(textUpdate(OWNER, "good morning"));
    await until(() => api.sent.filter(m => m.chatId === String(OWNER)).length >= 2);
    const reply = api.sent.at(-1)!;
    assert.ok(reply.text.length > 0);
    assert.equal(connectionManager.getAll().filter(c => c.metadata.channel === "telegram").length, 0);
});

test("an action that needs approval asks with buttons; approving runs it and denying does not", async () => {
    await boot();
    await pair();
    setAutonomy("full", "test");
    const args = { name: "Docs site", kind: "http", spec: { url: "https://docs.example/health" } };
    const store = awareness().store;

    api.push(textUpdate(OWNER, `@@tool ${JSON.stringify({ tool: "watcher_create", args })}@@`));
    await until(() => api.sent.some(m => m.keyboard));
    const first = api.sent.find(m => m.keyboard)!;
    assert.match(first.text, /watcher_create/);
    api.push(callbackUpdate(OWNER, first.keyboard!.inline_keyboard[0][1].callback_data, { messageId: first.id }));
    await until(() => api.edits.some(e => /Denied/.test(e.text)));
    await until(() => api.sent.length >= 3);
    assert.equal(store.listWatchers().length, 0);

    const before = api.sent.length;
    api.push(textUpdate(OWNER, `@@tool ${JSON.stringify({ tool: "watcher_create", args })}@@`));
    await until(() => api.sent.slice(before).some(m => m.keyboard));
    const second = api.sent.slice(before).find(m => m.keyboard)!;
    api.push(callbackUpdate(OWNER, second.keyboard!.inline_keyboard[0][0].callback_data, { messageId: second.id }));
    await until(() => api.edits.some(e => /Approved/.test(e.text)));
    await until(() => store.listWatchers().length === 1);
    assert.equal(store.listWatchers()[0].origin, "user");
});

test("a stranger cannot approve the owner's pending action", async () => {
    await boot();
    await pair();
    setAutonomy("full", "test");
    const args = { name: "Docs site", kind: "http", spec: { url: "https://docs.example/health" } };
    api.push(textUpdate(OWNER, `@@tool ${JSON.stringify({ tool: "watcher_create", args })}@@`));
    await until(() => api.sent.some(m => m.keyboard));
    const prompt = api.sent.find(m => m.keyboard)!;
    api.push(callbackUpdate(31337, prompt.keyboard!.inline_keyboard[0][0].callback_data, { messageId: prompt.id }));
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(awareness().store.listWatchers().length, 0);
    assert.equal(api.edits.length, 0);
    api.push(callbackUpdate(OWNER, prompt.keyboard!.inline_keyboard[0][1].callback_data, { messageId: prompt.id }));
    await until(() => api.edits.some(e => /Denied/.test(e.text)));
});

test("alerts reach Telegram as a channel and the buttons acknowledge them", async () => {
    await boot();
    await pair();
    const manager = awareness().manager;
    const watcher = awareness().store.insertWatcher({
        name: "Atlas", kind: "port", spec: { host: "127.0.0.1", port: 80 }, intervalMs: 30_000, defaultUrgency: 2, maxUrgency: 3,
        rules: { byKind: { "service.down": 2 } }, cooldownMs: 0,
    });
    const before = api.sent.length;
    const result = manager.ingest(watcher, [event({ occurredAt: Date.now() })]);
    assert.equal(result.alerts.length, 1);
    await until(() => api.sent.length > before);
    const msg = api.sent.at(-1)!;
    assert.ok(msg.keyboard);
    assert.equal(awareness().store.listDeliveries(result.alerts[0]).some(d => d.channel === "telegram"), true);
    api.push(callbackUpdate(OWNER, msg.keyboard!.inline_keyboard[0][0].callback_data, { messageId: msg.id }));
    await until(() => awareness().store.getAlert(result.alerts[0])!.state === "acked");
});

test("turning alerts off or disabling the channel stops delivery", async () => {
    await boot();
    await pair();
    await service.update({ alerts: false });
    const watcher = awareness().store.insertWatcher({
        name: "Atlas", kind: "port", spec: { host: "127.0.0.1", port: 80 }, intervalMs: 30_000, defaultUrgency: 2, maxUrgency: 3,
        rules: { byKind: { "service.down": 2 } }, cooldownMs: 0,
    });
    const before = api.sent.length;
    awareness().manager.ingest(watcher, [event({ occurredAt: Date.now() })]);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(api.sent.length, before);
});

test("alerts held for quiet hours reach the channel only once they are released", () => {
    const h = harness({ now: TWO_AM, stored: { digest: { enabled: false } } });
    const delivered: string[] = [];
    h.router.addChannel({ name: "telegram", ready: () => true, send: alert => void delivered.push(alert.title) });
    const watcher = h.watcher();
    const result = h.manager.ingest(watcher, [event({ occurredAt: TWO_AM, kind: "service.recovered", severityHint: 2 })]);
    assert.equal(result.alerts.length, 1);
    assert.deepEqual(delivered, []);
    h.clock.now = quietEnd(TWO_AM, h.settings.quietHours) + 1000;
    h.manager.tick();
    assert.equal(delivered.length, 1);
    assert.ok(h.store.listDeliveries(result.alerts[0]).some(d => d.channel === "telegram"));
});

test("outside quiet hours the channel gets the alert immediately, and an unready channel is skipped", () => {
    const h = harness({ now: NOON });
    const delivered: string[] = [];
    let ready = true;
    h.router.addChannel({ name: "telegram", ready: () => ready, send: alert => void delivered.push(alert.title) });
    const w = h.watcher();
    const note = () => event({ kind: "service.recovered", severityHint: 2 });
    h.manager.ingest(w, [note()]);
    assert.equal(delivered.length, 1);
    ready = false;
    h.manager.ingest(w, [{ ...note(), alertKey: "svc:other" }]);
    assert.equal(delivered.length, 1);
    h.router.removeChannel("telegram");
    ready = true;
    h.manager.ingest(w, [{ ...note(), alertKey: "svc:third" }]);
    assert.equal(delivered.length, 1);
});

test("settings can be changed and reloaded at runtime", async () => {
    await boot();
    await pair();
    let status = await service.update({ voiceReplies: true });
    assert.equal(status.voiceReplies, true);
    assert.equal(status.running, true);
    status = await service.update({ enabled: false });
    assert.equal(status.enabled, false);
    assert.equal(status.running, false);
    status = await service.update({ enabled: true });
    await until(() => service.status().running);
    assert.equal(service.status().paired, true);
    status = await service.update({ action: "unpair" });
    assert.equal(status.paired, false);
    assert.ok(status.pairingCode);
    const first = status.pairingCode;
    status = await service.update({ action: "pair" });
    assert.notEqual(status.pairingCode, first);
    await assert.rejects(service.update({ ownerChatId: "abc" }), /numeric/);
    status = await service.update({ ownerChatId: "42" });
    assert.equal(status.ownerChatId, "42");
    assert.equal(status.paired, true);
});

test("a rejected bot token reports the problem instead of crashing", async () => {
    api = new FakeTelegram();
    api.getMe = async () => {
        throw new Error("Unauthorized");
    };
    service = new TelegramService({ api, store: memoryStore(), env: ENV });
    await service.start();
    await until(() => service.status().lastError !== null);
    assert.equal(service.status().lastError, "Unauthorized");
    assert.equal(service.status().running, false);
});
