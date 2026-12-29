import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { AlertAckMessageSchema, AlertMessageSchema, AlertStateSchema, DevicePushTokenMessageSchema, DigestMessageSchema, DigestRequestMessageSchema, ERROR_CODES } from "../../shared/protocol";
import { StreamEndMessageSchema } from "../../shared/protocol/server.schemas";
import { ChatMessageSchema } from "../../shared/protocol/client.schemas";
import type { ChatMessage } from "../../shared/protocol/types";

function sources(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (name === "tests" || name === "logs" || name === "node_modules") continue;
        if (statSync(path).isDirectory()) out.push(...sources(path));
        else if (name.endsWith(".ts")) out.push(readFileSync(path, "utf8"));
    }
    return out;
}

const backend = sources(join(__dirname, ".."));
const text = backend.join("\n");

test("every error code the server sends over the socket is part of the shared ERROR_CODES list", () => {
    const known = new Set<string>(ERROR_CODES);
    const sent = new Set<string>();
    for (const m of text.matchAll(/sendError\(\s*[^,()]+(?:\([^)]*\))?,\s*"([A-Z][A-Z_]+)"/g)) sent.add(m[1]);
    for (const m of text.matchAll(/type:\s*"error",\s*id:[^,]+,\s*code:\s*"([A-Z][A-Z_]+)"/g)) sent.add(m[1]);
    assert.ok(sent.size >= 15, `only found ${sent.size} codes`);
    assert.deepEqual([...sent].filter(c => !known.has(c)), []);
});

test("no code in ERROR_CODES is stale: each one still appears in the server source", () => {
    const missing = ERROR_CODES.filter(code => !text.includes(`"${code}"`));
    assert.deepEqual(missing, []);
});

test("every WebSocket close code the server uses is declared in the shared constants", () => {
    const server = readFileSync(join(__dirname, "..", "server", "ws", "WebSocketServer.ts"), "utf8");
    for (const m of server.matchAll(/ws\.close\((\d{4})/g)) {
        assert.ok(Object.values({ a: 4001, b: 4002, c: 4003, d: 4008 }).includes(Number(m[1])), `close code ${m[1]} is not in CLOSE_CODES`);
    }
    const constants = readFileSync(join(__dirname, "..", "..", "shared", "protocol", "constants.ts"), "utf8");
    for (const code of [4001, 4002, 4003, 4008]) assert.match(constants, new RegExp(`: ${code},`));
});

test("the alert states the backend can store match the shared AlertState schema", () => {
    const types = readFileSync(join(__dirname, "..", "awareness", "types.ts"), "utf8");
    const union = /export type AlertState =([^;]+);/.exec(types)![1];
    const backend = [...union.matchAll(/"([a-z_]+)"/g)].map(m => m[1]).sort();
    assert.deepEqual([...AlertStateSchema.options].sort(), backend);
});

test("alert frames carry the ack token and an ack may present it", () => {
    const frame = AlertMessageSchema.parse({
        type: "alert", id: "a1", alertKey: "k", urgency: 3, title: "t", body: "b", eventCount: 1, createdAt: 1, state: "expired_unacked",
        critical: true, requireAck: true, ackToken: "abc123", actions: ["ack", "snooze", "open"], route: { speak: false, overlay: true, fullScreen: false },
    });
    assert.equal(frame.ackToken, "abc123");
    const ack = AlertAckMessageSchema.parse({ type: "alert_ack", id: crypto.randomUUID(), ids: ["a1"], action: "ack", ackToken: "abc123" });
    assert.equal(ack.ackToken, "abc123");
    assert.equal(AlertAckMessageSchema.safeParse({ type: "alert_ack", id: crypto.randomUUID(), ids: ["a1"], action: "ack", ackToken: "" }).success, false);
});

test("the push token, digest request and digest frames validate and every backend digest field is in the schema", () => {
    const id = crypto.randomUUID();
    assert.equal(DevicePushTokenMessageSchema.parse({ type: "device_push_token", id, token: "abc" }).provider, "fcm");
    assert.equal(DevicePushTokenMessageSchema.safeParse({ type: "device_push_token", id, token: "" }).success, false);
    assert.equal(DevicePushTokenMessageSchema.safeParse({ type: "device_push_token", id, token: "x", provider: "apns" }).success, false);
    assert.equal(DigestRequestMessageSchema.safeParse({ type: "digest_request", id }).success, true);
    const frame = {
        type: "digest", id, generatedAt: 1, since: 0, held: [], expiredUnacked: [{ id: "a", title: "t", urgency: 3, createdAt: 1, state: "expired_unacked" }], lowPriority: [],
        watchers: { total: 2, enabled: 1, failing: [{ name: "n", error: "e" }], events: { alerted: 2 }, alerts: 1 }, suggestions: [{ alertId: "a", alertTitle: "t", suggestionId: "s1", label: "l" }], text: "hi",
    };
    assert.equal(DigestMessageSchema.safeParse(frame).success, true);
    const digest = readFileSync(join(__dirname, "..", "awareness", "digest.ts"), "utf8");
    const built = /frame\(data[^)]*\)[^{]*\{\s*return \{([\s\S]*?)\};/.exec(digest)![1];
    for (const key of Object.keys(DigestMessageSchema.shape)) {
        if (key === "summary" || key === "type" || key === "id") continue;
        assert.match(built, new RegExp(`\\b${key}\\b`), key);
    }
});

test("the chat message carries an optional language that the schema bounds", () => {
    const base = { type: "chat", id: crypto.randomUUID(), content: "hola", timestamp: 1 };
    assert.equal(ChatMessageSchema.parse({ ...base, language: "es" }).language, "es");
    assert.equal(ChatMessageSchema.parse(base).language, undefined);
    assert.equal(ChatMessageSchema.safeParse({ ...base, language: "e" }).success, false);
    assert.equal(ChatMessageSchema.safeParse({ ...base, language: "x".repeat(17) }).success, false);
    const typed: ChatMessage = { ...base, language: "en" } as ChatMessage;
    assert.equal(typed.language, "en");
});

test("the server reads the chat language from the shared schema field", () => {
    const handler = readFileSync(join(__dirname, "..", "ai", "index.ts"), "utf8");
    assert.match(handler, /chatLanguage\(message\.language\)/);
});

test("stream_end may carry the optional expectsReply flag and stays valid without it", () => {
    const base = { type: "stream_end", id: "s1", requestId: "r1", fullResponse: "Which one?", model: "m" };
    assert.equal(StreamEndMessageSchema.parse({ ...base, expectsReply: true }).expectsReply, true);
    assert.equal(StreamEndMessageSchema.parse({ ...base, expectsReply: false }).expectsReply, false);
    assert.equal(StreamEndMessageSchema.parse(base).expectsReply, undefined);
    assert.equal(StreamEndMessageSchema.safeParse({ ...base, expectsReply: "yes" }).success, false);
});
