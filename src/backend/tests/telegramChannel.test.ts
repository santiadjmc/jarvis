import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import type { AlertRow } from "../awareness/types";
import type { AuthenticatedClient } from "../types/ws";
import { TelegramChannel, VoiceUnavailableError, type ChannelDeps } from "../telegram/channel";
import { MAX_PAIRING_ATTEMPTS, formatCode, memoryStore, resolveSettings, type StoredTelegram } from "../telegram/settings";
import { FakeTelegram, callbackUpdate, textUpdate, voiceUpdate } from "./telegramHarness";

const OWNER = 4242;
const STRANGER = 9001;
const ENV = { TELEGRAM_BOT_TOKEN: "123:abc" } as NodeJS.ProcessEnv;

interface Rig {
    api: FakeTelegram;
    channel: TelegramChannel;
    chats: Array<{ client: AuthenticatedClient; message: Record<string, any> }>;
    registered: string[];
    unregistered: string[];
    approvals: any[][];
    acks: any[][];
    cancels: any[][];
    script: { handler: (client: AuthenticatedClient, message: Record<string, any>) => Promise<void> | void };
    deps: ChannelDeps;
    store: ReturnType<typeof memoryStore>;
}

function rig(opts: { stored?: StoredTelegram; env?: NodeJS.ProcessEnv; now?: () => number } = {}): Rig {
    const api = new FakeTelegram();
    const store = memoryStore(opts.stored ?? { ownerChatId: String(OWNER) });
    const chats: Rig["chats"] = [];
    const registered: string[] = [];
    const unregistered: string[] = [];
    const approvals: any[][] = [];
    const acks: any[][] = [];
    const cancels: any[][] = [];
    const script: Rig["script"] = {
        handler: (client, message) => {
            client.ws.send(JSON.stringify({ type: "stream_end", id: "x", requestId: message.id, fullResponse: `echo: ${message.content}`, model: "m" }));
        },
    };
    const deps: ChannelDeps = {
        api,
        store,
        env: opts.env ?? ENV,
        now: opts.now,
        ownerKeyId: () => "owner-key",
        register: client => void registered.push(client.id),
        unregister: id => void unregistered.push(id),
        chat: async (client, message) => {
            chats.push({ client, message });
            await script.handler(client, message);
        },
        cancel: (...args) => void cancels.push(args),
        approve: (...args) => {
            approvals.push(args);
            return "accepted";
        },
        toPcm: async audio => audio,
        transcribe: async pcm => pcm.toString("utf8"),
        speak: async () => Buffer.from("ogg"),
        acknowledge: (...args) => void acks.push(args),
    };
    const channel = new TelegramChannel(deps);
    channel.setActive(true);
    return { api, channel, chats, registered, unregistered, approvals, acks, cancels, script, deps, store };
}

const send = async (r: Rig, update: object) => {
    await r.channel.dispatch(update as any);
    await r.channel.idle();
};

test("updates from any chat other than the owner are ignored and never reach the assistant", async () => {
    const r = rig();
    await send(r, textUpdate(STRANGER, "hello"));
    await send(r, textUpdate(STRANGER, "/start ABCD2345"));
    await send(r, voiceUpdate(STRANGER, "f1"));
    assert.equal(r.chats.length, 0);
    assert.equal(r.api.sent.length, 0);
    assert.equal(r.store.read().ownerChatId, String(OWNER));
});

test("a message in the owner chat sent by a different user is ignored", async () => {
    const r = rig();
    await send(r, textUpdate(OWNER, "hello", { fromId: STRANGER }));
    assert.equal(r.chats.length, 0);
});

test("callbacks from other chats cannot resolve approvals", async () => {
    const r = rig();
    r.script.handler = async client => {
        client.ws.send(JSON.stringify({ type: "tool_call", id: "t", requestId: r.chats[0].message.id, tool: "shell", callId: "c1", params: { cmd: "ls" }, approvalRequired: true }));
        await new Promise(resolve => setTimeout(resolve, 50));
    };
    const pending = send(r, textUpdate(OWNER, "run ls"));
    while (r.api.sent.filter(m => m.keyboard).length === 0) await new Promise(resolve => setTimeout(resolve, 5));
    const data = r.api.sent.find(m => m.keyboard)!.keyboard!.inline_keyboard[0][0].callback_data;
    await send(r, callbackUpdate(STRANGER, data));
    await send(r, callbackUpdate(OWNER, data, { fromId: STRANGER }));
    assert.equal(r.approvals.length, 0);
    await pending;
});

test("plain text goes through the chat pipeline as the owner key with a stable device id", async () => {
    const r = rig();
    await send(r, textUpdate(OWNER, "what time is it"));
    assert.equal(r.chats.length, 1);
    const { client, message } = r.chats[0];
    assert.equal(message.type, "chat");
    assert.equal(message.content, "what time is it");
    assert.equal(client.apiKeyId, "owner-key");
    assert.equal(client.metadata.deviceId, "telegram");
    assert.equal(client.ws.readyState, 1);
    assert.deepEqual(r.api.texts(String(OWNER)), ["echo: what time is it"]);
    assert.deepEqual(r.registered, [client.id]);
    assert.deepEqual(r.unregistered, [client.id]);
    assert.ok(r.api.actions.includes("typing"));
});

test("long replies are split into several messages", async () => {
    const r = rig();
    r.script.handler = (client, message) => {
        client.ws.send(JSON.stringify({ type: "stream_end", id: "x", requestId: message.id, fullResponse: `${"a".repeat(3000)}\n\n${"b".repeat(3000)}`, model: "m" }));
    };
    await send(r, textUpdate(OWNER, "long"));
    const parts = r.api.texts(String(OWNER));
    assert.equal(parts.length, 2);
    assert.ok(parts.every(p => p.length <= 4096));
});

test("assistant errors are reported and frames for other requests are not mixed in", async () => {
    const r = rig();
    r.script.handler = (client, message) => {
        client.ws.send(JSON.stringify({ type: "stream_end", id: "x", requestId: "someone-else", fullResponse: "wrong", model: "m" }));
        client.ws.send(JSON.stringify({ type: "error", id: "e", code: "UNKNOWN_MODEL", message: "No such model", requestId: message.id }));
    };
    await send(r, textUpdate(OWNER, "hi"));
    assert.deepEqual(r.api.texts(), ["Something went wrong: No such model"]);
});

test("a chat that throws is reported without crashing the channel", async () => {
    const r = rig();
    r.script.handler = () => {
        throw new Error("boom");
    };
    await send(r, textUpdate(OWNER, "hi"));
    assert.deepEqual(r.api.texts(), ["Something went wrong: The request failed."]);
    assert.equal(r.unregistered.length, 1);
});

test("approval requests arrive with Approve and Deny buttons that resolve the broker", async () => {
    const r = rig();
    let release: () => void = () => {};
    r.script.handler = async (client, message) => {
        client.ws.send(JSON.stringify({ type: "tool_call", id: "t", requestId: message.id, tool: "run_shell", callId: "call-1", params: { command: "rm -rf /tmp/x" }, approvalRequired: true }));
        await new Promise<void>(resolve => { release = resolve; });
        client.ws.send(JSON.stringify({ type: "stream_end", id: "x", requestId: message.id, fullResponse: "done", model: "m" }));
    };
    const turn = send(r, textUpdate(OWNER, "clean up"));
    while (r.api.sent.filter(m => m.keyboard).length === 0) await new Promise(resolve => setTimeout(resolve, 5));
    const prompt = r.api.sent.find(m => m.keyboard)!;
    assert.match(prompt.text, /run_shell/);
    assert.match(prompt.text, /rm -rf/);
    const [approve, deny] = prompt.keyboard!.inline_keyboard[0];
    assert.equal(approve.text, "Approve");
    assert.equal(deny.text, "Deny");
    assert.ok(approve.callback_data.length <= 64);

    await r.channel.dispatch(callbackUpdate(OWNER, approve.callback_data, { messageId: prompt.id }) as any);
    assert.equal(r.approvals.length, 1);
    const [requestId, callId, action, clientId, apiKeyId] = r.approvals[0];
    assert.equal(requestId, r.chats[0].message.id);
    assert.equal(callId, "call-1");
    assert.equal(action, "approve");
    assert.equal(clientId, r.chats[0].client.id);
    assert.equal(apiKeyId, "owner-key");
    assert.deepEqual(r.api.edits.at(-1), { chatId: String(OWNER), messageId: prompt.id, text: "Approved: run_shell" });
    assert.equal(r.api.answers.at(-1)?.text, "Approved");

    await r.channel.dispatch(callbackUpdate(OWNER, approve.callback_data, { messageId: prompt.id }) as any);
    assert.equal(r.approvals.length, 1);
    assert.equal(r.api.answers.at(-1)?.text, "This request is no longer active.");

    release();
    await turn;
    assert.equal(r.api.texts().at(-1), "done");
});

test("deny resolves the broker with deny", async () => {
    const r = rig();
    let release: () => void = () => {};
    r.script.handler = async (client, message) => {
        client.ws.send(JSON.stringify({ type: "tool_call", id: "t", requestId: message.id, tool: "write_file", callId: "call-2", params: {}, approvalRequired: true }));
        await new Promise<void>(resolve => { release = resolve; });
    };
    const turn = send(r, textUpdate(OWNER, "write it"));
    while (r.api.sent.filter(m => m.keyboard).length === 0) await new Promise(resolve => setTimeout(resolve, 5));
    const prompt = r.api.sent.find(m => m.keyboard)!;
    await r.channel.dispatch(callbackUpdate(OWNER, prompt.keyboard!.inline_keyboard[0][1].callback_data, { messageId: prompt.id }) as any);
    assert.equal(r.approvals[0][2], "deny");
    assert.equal(r.api.edits.at(-1)?.text, "Denied: write_file");
    release();
    await turn;
});

test("tool calls that need no approval do not produce a prompt", async () => {
    const r = rig();
    r.script.handler = (client, message) => {
        client.ws.send(JSON.stringify({ type: "tool_call", id: "t", requestId: message.id, tool: "get_time", callId: "c", params: {}, approvalRequired: false }));
        client.ws.send(JSON.stringify({ type: "stream_end", id: "x", requestId: message.id, fullResponse: "noon", model: "m" }));
    };
    await send(r, textUpdate(OWNER, "time?"));
    assert.equal(r.api.sent.filter(m => m.keyboard).length, 0);
    assert.deepEqual(r.api.texts(), ["noon"]);
});

test("a prompt whose request finished is closed so stale buttons stop working", async () => {
    const r = rig();
    r.script.handler = (client, message) => {
        client.ws.send(JSON.stringify({ type: "tool_call", id: "t", requestId: message.id, tool: "run_shell", callId: "c", params: {}, approvalRequired: true }));
        client.ws.send(JSON.stringify({ type: "stream_end", id: "x", requestId: message.id, fullResponse: "timed out", model: "m" }));
    };
    await send(r, textUpdate(OWNER, "go"));
    const prompt = r.api.sent.find(m => m.keyboard)!;
    assert.equal(r.api.edits.at(-1)?.text, "No longer waiting: run_shell");
    await send(r, callbackUpdate(OWNER, prompt.keyboard!.inline_keyboard[0][0].callback_data));
    assert.equal(r.approvals.length, 0);
});

test("/cancel stops the running turn and suppresses its reply", async () => {
    const r = rig();
    let release: () => void = () => {};
    r.script.handler = async (client, message) => {
        await new Promise<void>(resolve => { release = resolve; });
        client.ws.send(JSON.stringify({ type: "stream_end", id: "x", requestId: message.id, fullResponse: "late", model: "m" }));
    };
    const turn = send(r, textUpdate(OWNER, "slow"));
    while (r.chats.length === 0) await new Promise(resolve => setTimeout(resolve, 5));
    await r.channel.dispatch(textUpdate(OWNER, "/cancel") as any);
    assert.equal(r.cancels.length, 1);
    assert.equal(r.cancels[0][0], r.chats[0].message.id);
    release();
    await turn;
    assert.deepEqual(r.api.texts(), ["Cancelled."]);
    await send(r, textUpdate(OWNER, "/cancel"));
    assert.equal(r.api.texts().at(-1), "Nothing is running.");
});

test("/start in an already paired chat does not reach the assistant", async () => {
    const r = rig();
    await send(r, textUpdate(OWNER, "/start"));
    assert.equal(r.chats.length, 0);
    assert.match(r.api.texts()[0], /Already paired/);
});

test("pairing: the right code registers the chat once and clears the code", async () => {
    const r = rig({ stored: {} });
    assert.equal(r.channel.settings().paired, false);
    const issued = r.channel.ensurePairingCode()!;
    assert.equal(r.channel.ensurePairingCode()!.code, issued.code);
    await send(r, textUpdate(OWNER, `/start ${formatCode(issued.code).toLowerCase()}`));
    assert.equal(r.store.read().ownerChatId, String(OWNER));
    assert.equal(r.store.read().pairingCode, undefined);
    assert.equal(r.channel.settings().paired, true);
    assert.match(r.api.texts(String(OWNER))[0], /Paired/);
    await send(r, textUpdate(STRANGER, `/start ${issued.code}`));
    assert.equal(r.store.read().ownerChatId, String(OWNER));
    assert.equal(r.api.texts(String(STRANGER)).length, 0);
});

test("pairing: wrong codes never pair and the code rotates after too many attempts", async () => {
    const r = rig({ stored: {} });
    const issued = r.channel.ensurePairingCode()!;
    for (let i = 0; i < MAX_PAIRING_ATTEMPTS - 1; i++) await send(r, textUpdate(STRANGER, "/start WRONGCODE"));
    assert.equal(r.store.read().ownerChatId, undefined);
    assert.equal(r.store.read().pairingCode, issued.code);
    await send(r, textUpdate(STRANGER, "/start WRONGCODE"));
    assert.notEqual(r.store.read().pairingCode, issued.code);
    await send(r, textUpdate(OWNER, `/start ${issued.code}`));
    assert.equal(r.store.read().ownerChatId, undefined);
    assert.equal(r.api.sent.length, 0);
});

test("pairing: expired codes, group chats, bare /start and a stopped channel do not pair", async () => {
    let now = 1_000_000;
    const r = rig({ stored: {}, now: () => now });
    const issued = r.channel.ensurePairingCode()!;
    await send(r, textUpdate(OWNER, "/start"));
    await send(r, textUpdate(OWNER, `/start ${issued.code}`, { type: "group" }));
    r.channel.setActive(false);
    await send(r, textUpdate(OWNER, `/start ${issued.code}`));
    r.channel.setActive(true);
    now += 31 * 60_000;
    await send(r, textUpdate(OWNER, `/start ${issued.code}`));
    assert.equal(r.channel.settings().paired, false);
    assert.equal(r.chats.length, 0);
    const fresh = r.channel.ensurePairingCode()!;
    assert.notEqual(fresh.code, issued.code);
    await send(r, textUpdate(OWNER, `/start ${fresh.code}`));
    assert.equal(r.channel.settings().paired, true);
});

test("an owner configured by env wins, cannot be re-paired, and unpair clears only the stored one", async () => {
    const r = rig({ stored: { ownerChatId: "1" }, env: { ...ENV, TELEGRAM_OWNER_CHAT_ID: String(OWNER) } });
    assert.equal(r.channel.settings().ownerChatId, String(OWNER));
    assert.equal(r.channel.ensurePairingCode(), null);
    await send(r, textUpdate(1, "hi"));
    assert.equal(r.chats.length, 0);
    await send(r, textUpdate(OWNER, "hi"));
    assert.equal(r.chats.length, 1);
    r.channel.unpair();
    assert.equal(r.channel.settings().ownerChatId, String(OWNER));
});

test("unpair forgets the stored owner so pairing can start over", async () => {
    const r = rig();
    r.channel.unpair();
    assert.equal(r.channel.settings().paired, false);
    await send(r, textUpdate(OWNER, "hi"));
    assert.equal(r.chats.length, 0);
    assert.ok(r.channel.ensurePairingCode());
});

test("voice notes are transcribed and routed like typed text", async () => {
    const r = rig();
    r.api.files.set("v1", Buffer.from("turn the lights off"));
    await send(r, voiceUpdate(OWNER, "v1"));
    assert.equal(r.chats[0].message.content, "turn the lights off");
    assert.deepEqual(r.api.texts(), ["Heard: turn the lights off", "echo: turn the lights off"]);
    assert.equal(r.api.voices.length, 0);
});

test("voice replies come back as a voice note only for voice input and only when enabled", async () => {
    const r = rig({ stored: { ownerChatId: String(OWNER), voiceReplies: true } });
    r.api.files.set("v1", Buffer.from("hello there"));
    await send(r, voiceUpdate(OWNER, "v1"));
    assert.equal(r.api.voices.length, 1);
    await send(r, textUpdate(OWNER, "typed"));
    assert.equal(r.api.voices.length, 1);
    r.store.write({ voiceReplies: false });
    await send(r, voiceUpdate(OWNER, "v1"));
    assert.equal(r.api.voices.length, 1);
});

test("a failing voice reply still delivers the text answer", async () => {
    const r = rig({ stored: { ownerChatId: String(OWNER), voiceReplies: true } });
    r.deps.speak = async () => {
        throw new Error("tts down");
    };
    r.api.files.set("v1", Buffer.from("hi"));
    await send(r, voiceUpdate(OWNER, "v1"));
    assert.equal(r.api.texts().at(-1), "echo: hi");
    assert.equal(r.api.voices.length, 0);
});

test("voice failures explain themselves and never start a chat turn", async () => {
    const r = rig();
    await send(r, voiceUpdate(OWNER, "missing"));
    assert.deepEqual(r.api.texts(), ["I couldn't process that voice note."]);
    r.deps.transcribe = async () => {
        throw new VoiceUnavailableError("Voice notes aren't available: speech recognition is not set up on the server.");
    };
    r.api.files.set("v2", Buffer.from("x"));
    await send(r, voiceUpdate(OWNER, "v2"));
    assert.match(r.api.texts().at(-1)!, /speech recognition is not set up/);
    r.deps.transcribe = async () => "   ";
    await send(r, voiceUpdate(OWNER, "v2"));
    assert.match(r.api.texts().at(-1)!, /couldn't make out/);
    await send(r, voiceUpdate(OWNER, "v2", 9999));
    assert.match(r.api.texts().at(-1)!, /too long/);
    assert.equal(r.chats.length, 0);
});

const alert = (over: Partial<AlertRow> = {}): AlertRow => ({ id: "11111111-2222-3333-4444-555555555555", title: "Disk almost full", body: "The root volume is at 95%.", urgency: 2, ...over } as AlertRow);

test("alerts go to the owner chat with acknowledge and snooze buttons", async () => {
    const r = rig();
    assert.equal(r.channel.alertsReady(), true);
    assert.equal(await r.channel.sendAlert(alert()), true);
    const msg = r.api.sent[0];
    assert.equal(msg.chatId, String(OWNER));
    assert.match(msg.text, /Disk almost full/);
    assert.match(msg.text, /95%/);
    const [ack, snooze] = msg.keyboard!.inline_keyboard[0];
    await send(r, callbackUpdate(OWNER, ack.callback_data, { messageId: msg.id }));
    assert.deepEqual(r.acks, [["11111111-2222-3333-4444-555555555555", "ack"]]);
    assert.match(r.api.edits.at(-1)!.text, /Acknowledged/);
    await send(r, callbackUpdate(OWNER, snooze.callback_data, { messageId: msg.id }));
    assert.equal(r.acks.length, 1);
});

test("snoozing from Telegram is forwarded", async () => {
    const r = rig();
    await r.channel.sendAlert(alert());
    const snooze = r.api.sent[0].keyboard!.inline_keyboard[0][1];
    await send(r, callbackUpdate(OWNER, snooze.callback_data, { messageId: r.api.sent[0].id }));
    assert.deepEqual(r.acks, [["11111111-2222-3333-4444-555555555555", "snooze"]]);
});

test("alerts are not delivered when the channel is stopped, unpaired or has alerts turned off", async () => {
    const stopped = rig();
    stopped.channel.setActive(false);
    assert.equal(await stopped.channel.sendAlert(alert()), false);
    const unpaired = rig({ stored: {} });
    assert.equal(await unpaired.channel.sendAlert(alert()), false);
    const off = rig({ stored: { ownerChatId: String(OWNER), alerts: false } });
    assert.equal(off.channel.alertsReady(), false);
    assert.equal(await off.channel.sendAlert(alert()), false);
    const failing = rig();
    failing.api.failSend = true;
    assert.equal(await failing.channel.sendAlert(alert()), false);
});

test("settings resolve from env and stored values with the token as the master switch", () => {
    const off = resolveSettings({}, { enabled: true, ownerChatId: "5" });
    assert.equal(off.tokenSet, false);
    assert.equal(off.enabled, false);
    assert.equal(off.paired, true);
    const on = resolveSettings(ENV, {});
    assert.equal(on.enabled, true);
    assert.equal(on.paired, false);
    assert.equal(on.alerts, true);
    assert.equal(on.voiceReplies, false);
    assert.equal(resolveSettings({ ...ENV, TELEGRAM_VOICE_REPLIES: "true" }, {}).voiceReplies, true);
    assert.equal(resolveSettings({ ...ENV, TELEGRAM_VOICE_REPLIES: "true" }, { voiceReplies: false }).voiceReplies, false);
    assert.equal(resolveSettings({ ...ENV, TELEGRAM_ENABLED: "0" }, {}).enabled, false);
    assert.equal(resolveSettings(ENV, { enabled: false }).enabled, false);
    assert.equal(resolveSettings({ ...ENV, TELEGRAM_OWNER_CHAT_ID: "not-a-number" }, {}).paired, false);
    assert.equal(resolveSettings({ ...ENV, TELEGRAM_OWNER_CHAT_ID: "-100123" }, {}).ownerChatId, "-100123");
});
