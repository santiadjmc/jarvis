import { MASTER_KEY, configFile, dataDir } from "./serverTestEnv";
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import {
    ERROR_CODES,
    JarvisClient,
    ConnectionClosedError,
    ServerError,
    CLOSE_CODES,
    WS_SUBPROTOCOL,
    WS_BEARER_SUBPROTOCOL_PREFIX,
    encodeBearerSubprotocol,
    decodeBearerSubprotocol,
    ServerMessageSchema,
    validateServerMessage,
    type ConnectedMessage,
    type ServerMessage,
    type ServerMessageType,
} from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import llmClient from "../ai/LLMClient";
import modelManager from "../ai/ModelManager";
import { ProviderRegistry } from "../ai/providers/registry";
import { loadConfig } from "../config/jarvisConfig";
import authService from "../auth/AuthService";
import connectionManager from "../server/ws/ConnectionManager";

const toolFile = join(dataDir, "approved.txt");
const deniedFile = join(dataDir, "denied.txt");

interface Harness {
    url: string;
    stop(): Promise<void>;
}

let harness: Harness;
let slowAborted = 0;

function sse(events: unknown[]): Response {
    const body = events.map(e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function textChunks(parts: string[], thinking?: string): unknown[] {
    const out: unknown[] = [];
    if (thinking) out.push({ choices: [{ index: 0, delta: { reasoning_content: thinking } }] });
    for (const p of parts) out.push({ choices: [{ index: 0, delta: { content: p } }] });
    out.push({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 3 } });
    out.push("[DONE]");
    return out;
}

function toolChunks(name: string, args: Record<string, unknown>): unknown[] {
    return [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_fake_1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        "[DONE]",
    ];
}

function slowStream(signal: AbortSignal | undefined): Response {
    const encoder = new TextEncoder();
    let timer: ReturnType<typeof setInterval> | undefined;
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "slow " } }] })}\n\n`));
            timer = setInterval(() => {
                try { controller.enqueue(encoder.encode(": keepalive\n\n")); } catch { clearInterval(timer); }
            }, 20);
            signal?.addEventListener("abort", () => {
                slowAborted++;
                clearInterval(timer);
                try { controller.close(); } catch { clearInterval(timer); }
            }, { once: true });
        },
        cancel() { clearInterval(timer); },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function lastOf(messages: Array<{ role: string; content?: string }>, role: string): string {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === role) return String(messages[i].content ?? "");
    return "";
}

const fakeFetch = async (url: string, init: { method: string; body?: string; signal?: AbortSignal }): Promise<any> => {
    if (url.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-deep" }, { id: "fake-extra" }] }), { status: 200 });
    }
    if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(init.body ?? "{}");
        const messages = body.messages as Array<{ role: string; content?: string }>;
        const user = lastOf(messages, "user");
        const afterTool = messages[messages.length - 1]?.role === "tool";
        if (!body.stream) {
            return new Response(JSON.stringify({ choices: [{ message: { content: user.includes("plain") ? "Plain reply" : "ok" } }] }), { status: 200 });
        }
        if (user.includes("slow")) return slowStream(init.signal);
        if (user.includes("approve file")) {
            return afterTool ? sse(textChunks(["File handled."])) : sse(toolChunks("write_file", { path: toolFile, content: "approved" }));
        }
        if (user.includes("deny file")) {
            return afterTool ? sse(textChunks(["Skipped the file."])) : sse(toolChunks("write_file", { path: deniedFile, content: "denied" }));
        }
        if (user.includes("device time")) {
            return afterTool ? sse(textChunks(["Device answered."])) : sse(toolChunks("device_get_time", {}));
        }
        if (user.includes("hello")) return sse(textChunks(["Hello", " there"], "Considering a greeting."));
        return sse(textChunks(["ok"]));
    }
    return new Response(JSON.stringify({}), { status: 404 });
};

before(async () => {
    const rebuild = () => {
        (llmClient as any).registry = new ProviderRegistry(loadConfig().config, process.env, fakeFetch as any);
    };
    rebuild();
    llmClient.reload = () => rebuild();
    modelManager.loadFromConfig();

    registerMessageHandlers();
    const server = new Server(0, "127.0.0.1");
    await server.start();
    const address = server.getHttpServer()!.address();
    assert.ok(address && typeof address === "object");
    harness = { url: `ws://127.0.0.1:${address.port}/ws`, stop: () => server.stop() };
});

after(async () => {
    await harness?.stop();
});

interface Session {
    client: JarvisClient;
    frames: ServerMessage[];
    invalid: string[];
    connected: ConnectedMessage;
    waitFor<T extends ServerMessageType>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs?: number): Promise<Extract<ServerMessage, { type: T }>>;
    close(): void;
}

async function open(apiKey: string = MASTER_KEY): Promise<Session> {
    const client = new JarvisClient({ url: harness.url, apiKey, reconnect: false, requestTimeoutMs: 15000 });
    const frames: ServerMessage[] = [];
    const invalid: string[] = [];
    client.on("message", m => { frames.push(m); });
    client.on("invalid", i => { invalid.push(`${i.error}: ${i.raw}`); });
    const connected = await client.connect();
    return {
        client,
        frames,
        invalid,
        connected,
        waitFor(type, predicate, timeoutMs = 15000) {
            return new Promise((resolve, reject) => {
                const existing = frames.find(f => f.type === type && (!predicate || predicate(f as any)));
                if (existing) return resolve(existing as any);
                const timer = setTimeout(() => { off(); reject(new Error(`timed out waiting for ${type}`)); }, timeoutMs);
                const off = client.on("message", (m) => {
                    if (m.type === type && (!predicate || predicate(m as any))) {
                        clearTimeout(timer);
                        off();
                        resolve(m as any);
                    }
                });
            });
        },
        close() {
            assert.deepEqual(invalid, [], "every server frame must match the shared schemas");
            client.close();
        },
    };
}

function rawConnect(headers: Record<string, string> = {}, path = ""): Promise<{ frames: unknown[]; code: number; reason: string }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${harness.url}${path}`, { headers });
        const frames: unknown[] = [];
        ws.on("message", d => frames.push(JSON.parse(d.toString())));
        ws.on("close", (code, reason) => resolve({ frames, code, reason: reason.toString() }));
        ws.on("error", reject);
        setTimeout(() => ws.close(), 600).unref();
    });
}

function rawSession(): Promise<{ ws: WebSocket; next: () => Promise<unknown> }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(harness.url, { headers: { Authorization: `Bearer ${MASTER_KEY}` } });
        const queue: unknown[] = [];
        const waiters: Array<(v: unknown) => void> = [];
        ws.on("message", (d, isBinary) => {
            if (isBinary) return;
            const parsed = JSON.parse(d.toString());
            const w = waiters.shift();
            if (w) w(parsed); else queue.push(parsed);
        });
        const next = () => new Promise<unknown>((res, rej) => {
            if (queue.length) return res(queue.shift());
            waiters.push(res);
            setTimeout(() => rej(new Error("timed out waiting for a frame")), 5000).unref();
        });
        ws.on("error", reject);
        next().then(() => resolve({ ws, next }), reject);
    });
}

function assertValid(frame: unknown): ServerMessage {
    const result = validateServerMessage(frame);
    assert.ok(result.success, result.success ? "" : result.error);
    return result.data;
}

test("handshake: a valid key receives a schema-valid connected message", async () => {
    const s = await open();
    assert.equal(s.connected.type, "connected");
    assert.match(s.connected.clientId, /^[0-9a-f-]{36}$/);
    assert.equal(s.connected.deviceId, null);
    assert.deepEqual(s.connected.features, ["models", "subagents"]);
    assert.ok(Math.abs(s.connected.serverTime - Date.now()) < 60000);
    assert.equal(s.client.state, "open");
    s.close();
});

test("handshake: missing key closes with 4001", async () => {
    const r = await rawConnect();
    assert.equal(r.code, CLOSE_CODES.MISSING_KEY);
    assert.match(r.reason, /Missing API key/);
    assert.deepEqual(r.frames, []);
});

test("handshake: key in the query string is rejected with 4001 and an update hint", async () => {
    const r = await rawConnect({}, `?key=${MASTER_KEY}`);
    assert.equal(r.code, 4001);
    assert.match(r.reason, /Outdated client/);
});

test("handshake: an unknown key closes with 4003", async () => {
    const client = new JarvisClient({ url: harness.url, apiKey: "jvs_not_a_real_key", reconnect: false });
    await assert.rejects(client.connect(), (err: unknown) => err instanceof ConnectionClosedError && err.code === CLOSE_CODES.FORBIDDEN && /Invalid API key/.test(err.reason));
    assert.equal(client.state, "closed");
});

test("handshake: a disallowed origin closes with 4003 before authentication", async () => {
    const r = await rawConnect({ Authorization: `Bearer ${MASTER_KEY}`, Origin: "http://evil.example" });
    assert.equal(r.code, CLOSE_CODES.FORBIDDEN);
    assert.equal(r.reason, "Origin not allowed");
    assert.deepEqual(r.frames, []);
});

test("handshake: localhost origins are accepted", async () => {
    const r = await rawConnect({ Authorization: `Bearer ${MASTER_KEY}`, Origin: "http://localhost:5173" });
    assert.equal(r.frames.length, 1);
    assert.equal(assertValid(r.frames[0]).type, "connected");
});

test("ping returns a pong that echoes the request id and timestamp", async () => {
    const s = await open();
    const sent = Date.now();
    const pong = await s.client.request({ type: "ping", timestamp: sent });
    assert.equal(pong.type, "pong");
    assert.equal(pong.timestamp, sent);
    assert.ok(pong.serverTime >= sent - 1000);
    s.close();
});

test("chat (streaming): status, thinking and assistant tokens, then stream_end", async () => {
    const s = await open();
    const seen: ServerMessage[] = [];
    const end = await s.client.request({ type: "chat", content: "hello there friend" }, { onEvent: m => { seen.push(m); } });
    assert.equal(end.type, "stream_end");
    assert.equal(end.fullResponse, "Hello there");
    assert.equal(end.model.length > 0, true);
    const all = s.frames.filter(f => "requestId" in f && f.requestId === end.requestId);
    const order = all.map(f => f.type);
    assert.equal(order[0], "status");
    assert.equal(order[order.length - 1], "stream_end");
    assert.equal(order.filter(t => t === "stream_end").length, 1);
    const tokens = all.filter(f => f.type === "token");
    assert.deepEqual(tokens.filter(t => t.kind === "thinking").map(t => t.content), ["Considering a greeting."]);
    assert.deepEqual(tokens.filter(t => t.kind === "assistant").map(t => t.content), ["Hello", " there"]);
    const firstToken = order.indexOf("token");
    assert.ok(order.indexOf("status") < firstToken);
    assert.ok(seen.length >= 3);
    s.close();
});

test("chat (stream:false): one stream_end carrying the full response", async () => {
    const s = await open();
    const end = await s.client.request({ type: "chat", content: "give a plain answer", stream: false });
    assert.equal(end.fullResponse, "Plain reply");
    assert.equal(s.frames.filter(f => f.type === "token").length, 0);
    s.close();
});

test("chat: an invalid request id never reaches a handler and yields VALIDATION_ERROR", async () => {
    const { ws, next } = await rawSession();
    ws.send(JSON.stringify({ type: "chat", id: "not-a-uuid", content: "hi", timestamp: Date.now() }));
    const reply = assertValid(await next());
    assert.equal(reply.type, "error");
    assert.equal(reply.type === "error" && reply.code, "VALIDATION_ERROR");
    assert.equal(reply.type === "error" && reply.requestId, "not-a-uuid");
    ws.close();
});

test("chat: tool_call requiring approval is resolved by tool_response approve", async () => {
    const s = await open();
    const pending = s.client.request({ type: "chat", content: "please approve file write" });
    const call = await s.waitFor("tool_call");
    assert.equal(call.tool, "write_file");
    assert.equal(call.approvalRequired, true);
    assert.equal(call.callId, "call_fake_1");
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "approve" });
    const result = await s.waitFor("tool_result");
    assert.equal(result.success, true);
    assert.equal(result.tool, "write_file");
    const end = await pending;
    assert.equal(end.fullResponse, "File handled.");
    assert.equal(readFileSync(toolFile, "utf-8"), "approved");
    const order = s.frames.filter(f => "requestId" in f && f.requestId === end.requestId).map(f => f.type);
    assert.ok(order.indexOf("tool_call") < order.indexOf("tool_result"));
    assert.ok(order.indexOf("tool_result") < order.indexOf("stream_end"));
    s.close();
});

test("chat: tool_response deny reports a failed tool_result and runs nothing", async () => {
    const s = await open();
    const pending = s.client.request({ type: "chat", content: "please deny file write" });
    const call = await s.waitFor("tool_call");
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "deny" });
    const result = await s.waitFor("tool_result");
    assert.equal(result.success, false);
    const end = await pending;
    assert.equal(end.fullResponse, "Skipped the file.");
    assert.equal(existsSync(deniedFile), false);
    s.close();
});

test("device_hello registers capabilities and tool_execute_result completes a device tool call", async () => {
    const s = await open();
    s.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, deviceName: "Test rig", deviceType: "test", capabilities: ["device:time"] });
    await s.client.request({ type: "ping" });
    const pending = s.client.request({ type: "chat", content: "what is the device time" });
    const call = await s.waitFor("tool_call");
    assert.equal(call.executor, "device");
    assert.equal(call.tool, "device_get_time");
    assert.equal(call.approvalRequired, false);
    s.client.send({ type: "tool_execute_result", requestId: call.requestId, callId: call.callId, success: true, data: { iso: new Date().toISOString() }, executionTimeMs: 3 });
    const result = await s.waitFor("tool_result");
    assert.equal(result.success, true);
    const end = await pending;
    assert.equal(end.fullResponse, "Device answered.");
    s.close();
});

test("device_hello with a device id owned by another key is refused with DEVICE_ID_CONFLICT", async () => {
    const other = authService.generateKey("itest-other", "user", ["chat:send"]);
    const deviceId = `dev-${crypto.randomUUID()}`;
    const a = await open();
    a.client.send({ type: "device_hello", deviceId, capabilities: [] });
    await a.client.request({ type: "ping" });
    const b = await open(other.key!);
    const sent = b.client.send({ type: "device_hello", deviceId, capabilities: [] });
    const err = await b.waitFor("error");
    assert.equal(err.code, "DEVICE_ID_CONFLICT");
    assert.equal(err.requestId, sent.id);
    a.close();
    b.close();
});

test("cancel aborts a running stream and the connection stays usable", async () => {
    const s = await open();
    const before = slowAborted;
    const sent = s.client.send({ type: "chat", content: "go slow for a while" });
    await s.waitFor("token", t => t.requestId === sent.id);
    s.client.send({ type: "cancel", requestId: sent.id });
    const deadline = Date.now() + 5000;
    while (slowAborted === before && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.equal(slowAborted, before + 1);
    const pong = await s.client.request({ type: "ping" });
    assert.equal(pong.type, "pong");
    assert.equal(s.frames.some(f => f.type === "stream_end" && f.requestId === sent.id), false);
    s.close();
});

test("a second chat with an id that is already running yields DUPLICATE_REQUEST", async () => {
    const s = await open();
    const id = crypto.randomUUID();
    s.client.send({ type: "chat", id, content: "go slow once more" });
    await s.waitFor("token", t => t.requestId === id);
    s.client.send({ type: "chat", id, content: "go slow once more" });
    const err = await s.waitFor("error", e => e.requestId === id);
    assert.equal(err.code, "DUPLICATE_REQUEST");
    s.client.send({ type: "cancel", requestId: id });
    s.close();
});

test("speak without a TTS engine answers TTS_UNAVAILABLE for the same request", async () => {
    const s = await open();
    await assert.rejects(s.client.request({ type: "speak", text: "Good evening." }), (err: unknown) => err instanceof ServerError && err.code === "TTS_UNAVAILABLE");
    const err = s.frames.find(f => f.type === "error")!;
    assert.equal(err.type === "error" && err.message, "Text-to-speech is not available.");
    s.close();
});

test("the voice client message is accepted by the schema but has no handler yet", async () => {
    const s = await open();
    const sent = s.client.send({ type: "voice" });
    const err = await s.waitFor("error");
    assert.equal(err.code, "UNKNOWN_TYPE");
    assert.equal(err.requestId, sent.id);
    s.close();
});

test("config: get model, models, sessions and autoApprove", async () => {
    const s = await open();
    const model = await s.client.request({ type: "config", action: "get", key: "model" });
    assert.equal(model.key, "model");
    assert.equal(typeof model.value, "string");
    const models = await s.client.request({ type: "config", action: "get", key: "models" });
    assert.ok(Array.isArray(models.value));
    const sessions = await s.client.request({ type: "config", action: "get", key: "sessions" });
    assert.equal(typeof sessions.value, "object");
    const auto = await s.client.request({ type: "config", action: "get", key: "autoApprove" });
    assert.equal(auto.value, false);
    s.close();
});

test("config: unknown key and wrong value type are reported as errors correlated to the request", async () => {
    const s = await open();
    await assert.rejects(s.client.request({ type: "config", action: "get", key: "nope" }), (e: unknown) => e instanceof ServerError && e.code === "UNKNOWN_CONFIG");
    await assert.rejects(s.client.request({ type: "config", action: "set", key: "autoApprove", value: "yes" }), (e: unknown) => e instanceof ServerError && e.code === "INVALID_VALUE");
    s.close();
});

test("config: set autoApprove is broadcast to every connected client", async () => {
    const a = await open();
    const b = await open();
    const reply = await a.client.request({ type: "config", action: "set", key: "autoApprove", value: true });
    assert.equal(reply.value, true);
    const seen = await b.waitFor("config_response", m => m.key === "autoApprove");
    assert.equal(seen.value, true);
    await a.client.request({ type: "config", action: "set", key: "autoApprove", value: false });
    a.close();
    b.close();
});

test("config: a key without config permissions gets PERMISSION_DENIED", async () => {
    const limited = authService.generateKey("itest-limited", "user", ["chat:send"]);
    const s = await open(limited.key!);
    await assert.rejects(s.client.request({ type: "config", action: "get", key: "model" }), (e: unknown) => e instanceof ServerError && e.code === "PERMISSION_DENIED");
    await assert.rejects(s.client.request({ type: "config", action: "set", key: "model", value: "x" }), (e: unknown) => e instanceof ServerError && e.code === "PERMISSION_DENIED");
    s.close();
});

test("subagent_list answers with subagent_list_response and subagent_cancel is silent", async () => {
    const s = await open();
    const list = await s.client.request({ type: "subagent_list", limit: 5 });
    assert.equal(list.type, "subagent_list_response");
    assert.ok(Array.isArray(list.runs));
    const filtered = await s.client.request({ type: "subagent_list", status: "running" });
    assert.deepEqual(filtered.runs, []);
    s.client.send({ type: "subagent_cancel", runId: "run-that-does-not-exist" });
    const pong = await s.client.request({ type: "ping" });
    assert.equal(pong.type, "pong");
    assert.equal(s.frames.some(f => f.type === "error"), false);
    s.close();
});

test("models: providers, list, roles, select and set_role round-trip", async () => {
    const s = await open();
    const providers = await s.client.request({ type: "models_providers", refresh: true });
    assert.equal(providers.providers[0].id, "fake");
    assert.equal(providers.providers[0].health.state, "ok");

    const list = await s.client.request({ type: "models_list", provider: "fake", refresh: true });
    const refs = list.models.map(m => m.ref);
    assert.ok(refs.includes("fake/fake-fast"));
    assert.ok(refs.includes("fake/fake-extra"));
    assert.equal(list.refreshed, true);

    const roles = await s.client.request({ type: "models_roles" });
    assert.equal(roles.roles.fast, "fake/fake-fast");
    assert.equal(roles.canEdit, true);

    const select = await s.client.request({ type: "model_select", sessionId: "itest-session", model: "fake/fake-deep" });
    assert.equal(select.ok, true);
    assert.equal(select.model, "fake/fake-deep");
    const unknown = await s.client.request({ type: "model_select", model: "fake/not-a-model" });
    assert.equal(unknown.ok, false);

    const set = await s.client.request({ type: "models_set_role", role: "subagent", model: "fake/fake-deep" });
    assert.equal(set.ok, true);
    assert.equal(set.roles?.subagent, "fake/fake-deep");
    assert.equal(JSON.parse(readFileSync(configFile, "utf-8")).roles.subagent, "fake/fake-deep");
    const cleared = await s.client.request({ type: "models_set_role", role: "subagent", model: null });
    assert.equal(cleared.ok, true);
    const required = await s.client.request({ type: "models_set_role", role: "fast", model: null });
    assert.equal(required.ok, false);
    assert.equal(required.code, "INVALID");
    s.close();
});

test("models: a key without models permissions gets PERMISSION_DENIED and cannot edit roles", async () => {
    const limited = authService.generateKey("itest-models", "user", ["chat:send"]);
    const s = await open(limited.key!);
    const roles = await s.client.request({ type: "models_roles" });
    assert.equal(roles.canEdit, false);
    const set = await s.client.request({ type: "models_set_role", role: "deep", model: "fake/fake-fast" });
    assert.equal(set.ok, false);
    assert.equal(set.code, "PERMISSION_DENIED");
    s.close();
});

test("malformed input: bad JSON, unknown type and short binary frames get typed errors", async () => {
    const { ws, next } = await rawSession();
    ws.send("{not json");
    let reply = assertValid(await next());
    assert.equal(reply.type === "error" && reply.code, "PARSE_ERROR");
    const unknownId = crypto.randomUUID();
    ws.send(JSON.stringify({ type: "definitely_unknown", id: unknownId }));
    reply = assertValid(await next());
    assert.equal(reply.type === "error" && reply.code, "VALIDATION_ERROR");
    assert.equal(reply.type === "error" && reply.requestId, unknownId);
    ws.send(JSON.stringify({ type: "ping" }));
    reply = assertValid(await next());
    assert.equal(reply.type === "error" && reply.code, "VALIDATION_ERROR");
    assert.equal(reply.type === "error" && reply.requestId, undefined);
    ws.send(Buffer.from("short"));
    reply = assertValid(await next());
    assert.equal(reply.type === "error" && reply.code, "INVALID_BINARY");
    ws.close();
});

test("google_account_status broadcasts validate against the shared schema", async () => {
    const s = await open();
    connectionManager.broadcast(JSON.stringify({ type: "google_account_status", connected: true }));
    const status = await s.waitFor("google_account_status");
    assert.equal(status.connected, true);
    s.close();
});

test("ERROR_CODES lists every code asserted in this file", () => {
    const known = new Set<string>(ERROR_CODES);
    for (const code of ["PARSE_ERROR", "VALIDATION_ERROR", "INVALID_BINARY", "UNKNOWN_TYPE", "PERMISSION_DENIED", "TTS_UNAVAILABLE", "DEVICE_ID_CONFLICT", "UNKNOWN_CONFIG", "INVALID_VALUE", "DUPLICATE_REQUEST"]) {
        assert.ok(known.has(code), code);
    }
});

test("the server schema rejects an incomplete connected frame", () => {
    assert.equal(ServerMessageSchema.safeParse({ type: "connected" }).success, false);
});

test("the typed client reconnects with backoff after the server drops the socket", async () => {
    const client = new JarvisClient({ url: harness.url, apiKey: MASTER_KEY, reconnect: { initialDelayMs: 20, maxDelayMs: 50, jitter: 0 } });
    const first = await client.connect();
    const reconnecting = new Promise<number>(resolve => client.on("reconnecting", info => resolve(info.attempt)));
    const reopened = new Promise<ConnectedMessage>(resolve => client.on("open", resolve));
    connectionManager.get(first.clientId)!.ws.terminate();
    assert.equal(await reconnecting, 1);
    const second = await reopened;
    assert.notEqual(second.clientId, first.clientId);
    const pong = await client.request({ type: "ping" });
    assert.equal(pong.type, "pong");
    client.close();
});

const TAURI_ORIGINS = ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];

function subprotocolConnect(key: string, origin?: string): Promise<{ frames: unknown[]; code: number; reason: string; protocol: string }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(harness.url, [WS_SUBPROTOCOL, encodeBearerSubprotocol(key)], origin ? { headers: { Origin: origin } } : undefined);
        const frames: unknown[] = [];
        let protocol = "";
        ws.on("open", () => { protocol = ws.protocol; });
        ws.on("message", d => frames.push(JSON.parse(d.toString())));
        ws.on("close", (code, reason) => resolve({ frames, code, reason: reason.toString(), protocol }));
        ws.on("error", reject);
        setTimeout(() => ws.close(), 600).unref();
    });
}

for (const origin of TAURI_ORIGINS) {
    test(`subprotocol auth: succeeds from ${origin} and the server picks jarvis.v1`, async () => {
        const r = await subprotocolConnect(MASTER_KEY, origin);
        assert.equal(r.protocol, WS_SUBPROTOCOL);
        assert.equal(assertValid(r.frames[0]).type, "connected");
    });
}

test("subprotocol auth: a bad key is closed with 4003", async () => {
    const r = await subprotocolConnect("jvs_wrong_subprotocol_key", TAURI_ORIGINS[0]);
    assert.equal(r.code, CLOSE_CODES.FORBIDDEN);
    assert.equal(r.frames.length, 0);
});

test("subprotocol auth: a key without jarvis.v1 is not accepted", async () => {
    const r = await new Promise<number>((resolve) => {
        const ws = new WebSocket(harness.url, [encodeBearerSubprotocol(MASTER_KEY)]);
        ws.on("close", code => resolve(code));
        ws.on("error", () => resolve(-1));
    });
    assert.notEqual(r, 1000);
});

test("subprotocol auth: the key never reaches the logs", async () => {
    const captured: string[] = [];
    const out = process.stdout.write.bind(process.stdout);
    const err = process.stderr.write.bind(process.stderr);
    const grab = (orig: typeof out) => ((chunk: any, ...rest: any[]) => { captured.push(String(chunk)); return (orig as any)(chunk, ...rest); }) as typeof out;
    process.stdout.write = grab(out);
    process.stderr.write = grab(err);
    const badKey = "jvs_leak_probe_bad_key";
    try {
        await subprotocolConnect(MASTER_KEY, TAURI_ORIGINS[0]);
        await subprotocolConnect(badKey, TAURI_ORIGINS[0]);
        await subprotocolConnect(MASTER_KEY, "https://evil.example");
        await new Promise(r => setTimeout(r, 50));
    } finally {
        process.stdout.write = out;
        process.stderr.write = err;
    }
    const logs = captured.join("");
    assert.ok(logs.length > 0, "expected the server to log the rejected attempts");
    assert.ok(!logs.includes(MASTER_KEY));
    assert.ok(!logs.includes(badKey));
});

test("header auth still works from a Tauri origin", async () => {
    const r = await rawConnect({ Authorization: `Bearer ${MASTER_KEY}`, Origin: TAURI_ORIGINS[1] });
    assert.equal(assertValid(r.frames[0]).type, "connected");
});

test("JarvisClient authenticates with the subprotocol auth mode", async () => {
    const client = new JarvisClient({ url: harness.url, apiKey: MASTER_KEY, authMode: "subprotocol", reconnect: false });
    const connected = await client.connect();
    assert.ok(connected.clientId);
    const pong = await client.request({ type: "ping" });
    assert.equal(pong.type, "pong");
    client.close();
});

test("JarvisClient subprotocol mode with a bad key reports a 4003 close", async () => {
    const client = new JarvisClient({ url: harness.url, apiKey: "jvs_wrong_client_key", authMode: "subprotocol", reconnect: false });
    await assert.rejects(client.connect(), (e: unknown) => e instanceof ConnectionClosedError && e.code === CLOSE_CODES.FORBIDDEN);
});

test("JarvisClient.request() rejects immediately on an error frame for its request", async () => {
    const s = await open();
    const started = Date.now();
    await assert.rejects(
        s.client.request({ type: "chat", id: "not-a-uuid", content: "hi" } as any, { timeoutMs: 10000 }),
        (e: unknown) => e instanceof ServerError && e.frame.code === "VALIDATION_ERROR" && e.frame.requestId === "not-a-uuid",
    );
    assert.ok(Date.now() - started < 2000);
    s.close();
});

test("subprotocol auth: a key shaped like openssl base64 output authenticates and every offered protocol is a valid token", async () => {
    const key = "Zm9v+YmFy/YmF6cXV4+cXV1eA/Zm9vYmFyYmF6cXV4cXV1eA==";
    assert.match(key, /[+/=]/);
    (authService as any).registerKey({ name: "itest-b64", key, role: "user", permissions: ["chat:send"] });
    const token = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
    const offered = [WS_SUBPROTOCOL, encodeBearerSubprotocol(key)];
    for (const p of offered) assert.match(p, token);
    assert.equal(decodeBearerSubprotocol(offered[1]), key);
    const r = await subprotocolConnect(key, TAURI_ORIGINS[0]);
    assert.equal(r.protocol, WS_SUBPROTOCOL);
    assert.equal(assertValid(r.frames[0]).type, "connected");
    const client = new JarvisClient({ url: harness.url, apiKey: key, authMode: "subprotocol", reconnect: false });
    assert.ok((await client.connect()).clientId);
    client.close();
});

test("subprotocol auth: an undecodable bearer value is closed with 4003 and never logged", async () => {
    const captured: string[] = [];
    const out = process.stdout.write.bind(process.stdout);
    const grab = ((chunk: any, ...rest: any[]) => { captured.push(String(chunk)); return (out as any)(chunk, ...rest); }) as typeof out;
    process.stdout.write = grab;
    const junk = "!!not*base64!!";
    try {
        const r = await new Promise<{ code: number; protocol: string }>((resolve, reject) => {
            const ws = new WebSocket(harness.url, [WS_SUBPROTOCOL, `${WS_BEARER_SUBPROTOCOL_PREFIX}${junk}`]);
            let protocol = "";
            ws.on("open", () => { protocol = ws.protocol; });
            ws.on("close", code => resolve({ code, protocol }));
            ws.on("error", reject);
        });
        assert.equal(r.code, CLOSE_CODES.FORBIDDEN);
    } finally {
        process.stdout.write = out;
    }
    assert.ok(!captured.join("").includes(junk));
});

test("bearer subprotocol encoding round-trips arbitrary keys", () => {
    for (const key of ["plain", "a+b/c==", "ключ-ü-密钥", "x".repeat(300)]) {
        assert.equal(decodeBearerSubprotocol(encodeBearerSubprotocol(key)), key);
    }
    assert.equal(decodeBearerSubprotocol(`${WS_BEARER_SUBPROTOCOL_PREFIX}`), null);
    assert.equal(decodeBearerSubprotocol(`${WS_BEARER_SUBPROTOCOL_PREFIX}a`), null);
    assert.equal(decodeBearerSubprotocol(`${WS_BEARER_SUBPROTOCOL_PREFIX}a/b=`), null);
});

test("lockout: repeated bad keys end in close code 4002", async () => {
    let code = 0;
    for (let i = 0; i < 12 && code !== 4002; i++) {
        const r = await rawConnect({ Authorization: "Bearer jvs_wrong_key" });
        code = r.code;
    }
    assert.equal(code, CLOSE_CODES.TOO_MANY_ATTEMPTS);
});
