import { MASTER_KEY, configFile, dataDir } from "./serverTestEnv";
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { readFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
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
import { testKey } from "./authHelpers";
import ttsService from "../voice/TtsService";
import connectionManager from "../server/ws/ConnectionManager";
import conversationManager from "../ai/ConversationManager";
import aiOrchestrator from "../ai";
import { closeDb } from "../db/connection";
import { repos } from "../db/repositories";
import { ProactiveScheduler } from "../agent/Scheduler/scheduler";
import { listDueTasks } from "../agent/Scheduler/taskStore";
import scheduleTools from "../tools/implementations/schedule";
import { execFileSync } from "node:child_process";

const toolFile = join(dataDir, "approved.txt");
const deniedFile = join(dataDir, "denied.txt");

interface Harness {
    url: string;
    stop(): Promise<void>;
}

let harness: Harness;
let slowAborted = 0;
let hangAborted = 0;
const proactiveCalls: string[] = [];
const chatRequests: Array<Array<{ role: string; content?: string }>> = [];
const requestLog: Array<{ model: string; stream: boolean; tools: boolean; classifier: boolean }> = [];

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

function breakingStream(): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Partial " } }] })}\n\n`));
            setTimeout(() => controller.error(new Error("socket reset")), 20);
        },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function hangingStream(signal: AbortSignal | undefined): Response {
    signal?.addEventListener("abort", () => { hangAborted++; }, { once: true });
    return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function pacedStream(tag: string, signal: AbortSignal | undefined): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            for (let i = 0; i < 5; i++) {
                if (signal?.aborted) break;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `${tag}-${i} ` } }] })}\n\n`));
                await new Promise(r => setTimeout(r, 40));
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
            controller.close();
        },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function lastOf(messages: Array<{ role: string; content?: string }>, role: string): string {
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === role) return String(messages[i].content ?? "");
    return "";
}

const fakeFetch = async (url: string, init: { method: string; body?: string; signal?: AbortSignal }): Promise<any> => {
    if (url.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-deep" }, { id: "fake-extra" }, { id: "fake-notools" }] }), { status: 200 });
    }
    if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(init.body ?? "{}");
        const messages = body.messages as Array<{ role: string; content?: string }>;
        const user = lastOf(messages, "user");
        const afterTool = messages[messages.length - 1]?.role === "tool";
        const classifier = lastOf(messages, "system").includes("routing classifier");
        requestLog.push({ model: body.model, stream: !!body.stream, tools: Array.isArray(body.tools) && body.tools.length > 0, classifier });
        if (!body.stream) {
            const verdict = user.includes("deepthink") ? "YES" : "NO";
            return new Response(JSON.stringify({ choices: [{ message: { content: classifier ? verdict : "ok" } }] }), { status: 200 });
        }
        chatRequests.push(messages);
        if (user.includes("plain")) return sse(textChunks(["Plain reply"]));
        if (user.includes("clock")) {
            return afterTool ? sse(textChunks(["Clock read."])) : sse(toolChunks("get_time", {}));
        }
        if (user.includes("proactive-")) {
            proactiveCalls.push(user);
            if (user.includes("proactive-boom")) return breakingStream();
            if (user.includes("proactive-fail")) return new Response("upstream down", { status: 500 });
            if (user.includes("proactive-hang")) return hangingStream(init.signal);
            return sse(textChunks(["Reminder: ", "drink water"]));
        }
        const paced = /paced (\w+)/.exec(user);
        if (paced) return pacedStream(paced[1], init.signal);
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

    harness = await startServer();
});

async function startServer(): Promise<Harness> {
    registerMessageHandlers();
    const server = new Server(0, "127.0.0.1");
    await server.start();
    const address = server.getHttpServer()!.address();
    assert.ok(address && typeof address === "object");
    return { url: `ws://127.0.0.1:${address.port}/ws`, stop: () => server.stop() };
}

async function restartServer(): Promise<void> {
    await harness.stop();
    const manager = conversationManager as any;
    manager.conversations.clear();
    manager.sessionIndex.clear();
    manager.compacting.clear();
    manager.compactedAt.clear();
    closeDb();
    harness = await startServer();
}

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
    assert.deepEqual(s.connected.features, ["history", "models", "subagents", "proactive", "alerts"]);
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
    const other = testKey("itest-other", "user", ["chat:send"]);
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

test("speak: a key without voice:receive is refused with PERMISSION_DENIED for that request", async () => {
    const limited = testKey("itest-nospeak", "user", ["chat:send"]);
    const s = await open(limited.key);
    await assert.rejects(s.client.request({ type: "speak", text: "Hello." }), (err: unknown) => err instanceof ServerError && err.code === "PERMISSION_DENIED" && !!err.requestId);
    s.close();
});

test("speak: a synthesis failure is reported to the client instead of leaving it waiting", async () => {
    const tts = ttsService;
    const original = tts.synthesize;
    (tts as any).synthesize = async () => { throw new Error("piper crashed"); };
    try {
        const s = await open();
        await assert.rejects(s.client.request({ type: "speak", text: "Hello." }), (err: unknown) => err instanceof ServerError && err.code === "VOICE_ERROR" && !!err.requestId && !/piper crashed/.test(err.message));
        s.close();
    } finally {
        (tts as any).synthesize = original;
    }
});

test("the removed voice client message is rejected by validation", async () => {
    const s = await open();
    const id = crypto.randomUUID();
    (s.client as any).socket.send(JSON.stringify({ type: "voice", id, timestamp: Date.now() }));
    const err = await s.waitFor("error", e => e.requestId === id);
    assert.equal(err.code, "VALIDATION_ERROR");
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
    const limited = testKey("itest-limited", "user", ["chat:send"]);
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
    const limited = testKey("itest-models", "user", ["chat:send"]);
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
    for (const code of ["RATE_LIMITED", "TOO_MANY_TURNS", "PARSE_ERROR", "VALIDATION_ERROR", "INVALID_BINARY", "UNKNOWN_TYPE", "PERMISSION_DENIED", "TTS_UNAVAILABLE", "DEVICE_ID_CONFLICT", "UNKNOWN_CONFIG", "INVALID_VALUE", "DUPLICATE_REQUEST"]) {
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

function sessionRows(sessionId: string) {
    return repos().conversations.listConversations({ limit: 1000 }).filter(c => c.sessionId === sessionId);
}

function say(s: Session, sessionId: string, content: string) {
    return s.client.request({ type: "chat", content, sessionId });
}

function grantKey(name: string, permissions: string[]): string {
    const key = `jvs_itest_${name}_${crypto.randomUUID().replace(/-/g, "")}`;
    (authService as any).registerKey({ name, key, role: "user", permissions });
    return key;
}

test("history: a session resumes after a restart on the same row with prior context", async () => {
    const sessionId = "sess-restart";
    const first = await open();
    await say(first, sessionId, "remember the codeword pineapple");
    await say(first, sessionId, "second note about kiwi");
    assert.equal(sessionRows(sessionId).length, 1);
    const rowId = sessionRows(sessionId)[0].id;
    first.close();

    await restartServer();
    assert.equal(conversationManager.getBySession(sessionId), undefined);

    const second = await open();
    await say(second, sessionId, "what was the codeword");
    const sent = chatRequests[chatRequests.length - 1];
    const userTexts = sent.filter(m => m.role === "user").map(m => m.content);
    assert.deepEqual(userTexts, ["remember the codeword pineapple", "second note about kiwi", "what was the codeword"]);
    assert.equal(sent.filter(m => m.role === "assistant").length, 2);

    const rows = sessionRows(sessionId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, rowId);
    assert.equal(rows[0].messageCount, 6);

    const history = await second.client.request({ type: "history_get", sessionId });
    assert.deepEqual(history.messages.map(m => m.role), ["user", "assistant", "user", "assistant", "user", "assistant"]);
    assert.equal(history.messages[0].content, "remember the codeword pineapple");
    second.close();
});

test("history: an evicted conversation reloads from the database on next use", async () => {
    const s = await open();
    await say(s, "sess-evict", "evict me please");
    const live = conversationManager.getBySession("sess-evict")!;
    conversationManager.delete(live.id);
    assert.equal(conversationManager.getBySession("sess-evict"), undefined);
    await say(s, "sess-evict", "and again");
    assert.equal(conversationManager.getBySession("sess-evict")!.id, live.id);
    assert.equal(sessionRows("sess-evict").length, 1);
    assert.equal(sessionRows("sess-evict")[0].messageCount, 4);
    s.close();
});

test("sessions_list: newest first, cursor paginated and filterable", async () => {
    const s = await open();
    for (const n of ["alpha", "bravo", "charlie", "delta", "echo"]) {
        await say(s, `pg-${n}`, `pgtopic ${n}`);
        await new Promise(r => setTimeout(r, 5));
    }
    const p1 = await s.client.request({ type: "sessions_list", limit: 2, query: "pgtopic" });
    assert.deepEqual(p1.sessions.map(x => x.sessionId), ["pg-echo", "pg-delta"]);
    assert.ok(p1.nextCursor);
    const p2 = await s.client.request({ type: "sessions_list", limit: 2, query: "pgtopic", before: p1.nextCursor });
    assert.deepEqual(p2.sessions.map(x => x.sessionId), ["pg-charlie", "pg-bravo"]);
    assert.ok(p2.nextCursor);
    const p3 = await s.client.request({ type: "sessions_list", limit: 2, query: "pgtopic", before: p2.nextCursor });
    assert.deepEqual(p3.sessions.map(x => x.sessionId), ["pg-alpha"]);
    assert.equal(p3.nextCursor, undefined);
    const first = p1.sessions[0];
    assert.equal(first.title, "pgtopic echo");
    assert.equal(first.messageCount, 2);
    assert.equal(first.preview, "ok");
    assert.ok(first.updatedAt >= first.createdAt);
    await assert.rejects(
        s.client.request({ type: "sessions_list", before: "not-a-cursor" }),
        (e: unknown) => e instanceof ServerError && e.code === "INVALID_VALUE" && !!e.requestId,
    );
    s.close();
});

test("history_get: scrollback pages backwards with tool-call summaries", async () => {
    const s = await open();
    const sessionId = "hist-pages";
    for (const n of ["one", "two", "three"]) await say(s, sessionId, `scroll ${n}`);
    const newest = await s.client.request({ type: "history_get", sessionId, limit: 4 });
    assert.equal(newest.sessionId, sessionId);
    assert.deepEqual(newest.messages.map(m => m.content), ["scroll two", "ok", "scroll three", "ok"]);
    assert.ok(newest.nextCursor);
    const older = await s.client.request({ type: "history_get", sessionId, limit: 4, before: newest.nextCursor });
    assert.deepEqual(older.messages.map(m => m.content), ["scroll one", "ok"]);
    assert.equal(older.nextCursor, undefined);
    const seqs = [...older.messages, ...newest.messages].map(m => m.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    assert.ok(older.messages[0].createdAt > 0);

    const pending = s.client.request({ type: "chat", content: "please approve file write", sessionId: "hist-tools" });
    const call = await s.waitFor("tool_call", m => m.callId === "call_fake_1");
    s.client.send({ type: "tool_response", requestId: call.requestId, callId: call.callId, action: "approve" });
    await pending;
    const tools = await s.client.request({ type: "history_get", sessionId: "hist-tools" });
    const assistant = tools.messages.find(m => m.toolCalls?.length);
    assert.equal(assistant?.toolCalls?.[0].name, "write_file");
    assert.equal(assistant?.toolCalls?.[0].id, "call_fake_1");
    const result = tools.messages.find(m => m.role === "tool");
    assert.equal(result?.toolName, "write_file");

    await assert.rejects(
        s.client.request({ type: "history_get", sessionId, before: "abc" }),
        (e: unknown) => e instanceof ServerError && e.code === "INVALID_VALUE" && !!e.requestId,
    );
    s.close();
});

test("sessions: the first user message becomes a short cleaned title", async () => {
    const s = await open();
    await say(s, "title-long", "  **Plan** my trip to Lisbon next spring and also book all of the hotels and flights for it");
    const list = await s.client.request({ type: "sessions_list", query: "lisbon" });
    const entry = list.sessions.find(x => x.sessionId === "title-long")!;
    assert.ok(entry.title.startsWith("Plan my trip to Lisbon"));
    assert.ok(entry.title.endsWith("…"));
    assert.ok(entry.title.length <= 61);
    await say(s, "title-long", "a different follow up");
    const again = await s.client.request({ type: "sessions_list", query: "lisbon" });
    assert.equal(again.sessions.find(x => x.sessionId === "title-long")!.title, entry.title);
    s.close();
});

test("session_updated is pushed to every socket of the owner as a session changes", async () => {
    const a = await open();
    const b = await open();
    await say(a, "push-1", "push topic alpha");
    const update = await b.waitFor("session_updated", m => m.sessionId === "push-1" && m.messageCount === 2);
    assert.equal(update.title, "push topic alpha");
    assert.ok(update.updatedAt > 0);
    const rename = await a.client.request({ type: "session_rename", sessionId: "push-1", title: "Renamed push" });
    assert.equal(rename.title, "Renamed push");
    const renamed = await b.waitFor("session_updated", m => m.sessionId === "push-1" && m.title === "Renamed push");
    assert.equal(renamed.messageCount, 2);
    a.close();
    b.close();
});

test("session_rename: persists the title, trims it and fails cleanly for unknown sessions", async () => {
    const s = await open();
    await say(s, "rename-1", "rename candidate");
    const res = await s.client.request({ type: "session_rename", sessionId: "rename-1", title: "  My title  " });
    assert.equal(res.title, "My title");
    const list = await s.client.request({ type: "sessions_list", query: "rename candidate" });
    assert.equal(list.sessions.find(x => x.sessionId === "rename-1")!.title, "My title");
    await restartServer();
    const again = await open();
    const after = await again.client.request({ type: "sessions_list", query: "rename candidate" });
    assert.equal(after.sessions.find(x => x.sessionId === "rename-1")!.title, "My title");
    await assert.rejects(
        again.client.request({ type: "session_rename", sessionId: "missing-session", title: "x" }),
        (e: unknown) => e instanceof ServerError && e.code === "CONVERSATION_NOT_FOUND" && !!e.requestId,
    );
    again.close();
});

test("session_delete: removes the session from the database and memory and ends a live stream", async () => {
    const s = await open();
    await say(s, "del-done", "delete me later");
    assert.equal(sessionRows("del-done").length, 1);
    const ack = await s.client.request({ type: "session_delete", sessionId: "del-done" });
    assert.equal(ack.deleted, true);
    assert.equal(sessionRows("del-done").length, 0);
    assert.equal(conversationManager.getBySession("del-done"), undefined);
    await assert.rejects(
        s.client.request({ type: "history_get", sessionId: "del-done" }),
        (e: unknown) => e instanceof ServerError && e.code === "CONVERSATION_NOT_FOUND" && !!e.requestId,
    );
    await assert.rejects(
        s.client.request({ type: "session_delete", sessionId: "del-done" }),
        (e: unknown) => e instanceof ServerError && e.code === "CONVERSATION_NOT_FOUND" && !!e.requestId,
    );
    const list = await s.client.request({ type: "sessions_list", query: "delete me later" });
    assert.equal(list.sessions.some(x => x.sessionId === "del-done"), false);

    const abortedBefore = slowAborted;
    const live = s.client.request({ type: "chat", content: "slow reply please", sessionId: "del-live" });
    const ended = assert.rejects(live, (e: unknown) => e instanceof ServerError && e.code === "CONVERSATION_NOT_FOUND" && !!e.requestId);
    await s.waitFor("token", m => m.content === "slow ");
    await s.client.request({ type: "session_delete", sessionId: "del-live" });
    await ended;
    const deadline = Date.now() + 3000;
    while (slowAborted === abortedBefore && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.equal(slowAborted, abortedBefore + 1);
    assert.equal(sessionRows("del-live").length, 0);
    s.close();
});

test("validation errors on the history messages carry the request id", async () => {
    const { ws, next } = await rawSession();
    const cases: Array<Record<string, unknown>> = [
        { type: "sessions_list", limit: 0 },
        { type: "sessions_list", limit: 1000 },
        { type: "history_get" },
        { type: "history_get", sessionId: "x", limit: 500 },
        { type: "session_rename", sessionId: "x", title: "   " },
        { type: "session_rename", sessionId: "x" },
        { type: "session_delete" },
    ];
    for (const body of cases) {
        const id = crypto.randomUUID();
        ws.send(JSON.stringify({ ...body, id }));
        const reply = assertValid(await next());
        assert.equal(reply.type, "error", JSON.stringify(body));
        assert.equal(reply.type === "error" && reply.code, "VALIDATION_ERROR");
        assert.equal(reply.type === "error" && reply.requestId, id);
    }
    ws.close();
});

test("history permissions: chat:history guards list and get, sessions:manage guards rename and delete", async () => {
    const chatOnly = await open(grantKey("chat-only", ["chat:send"]));
    for (const request of [
        { type: "sessions_list" },
        { type: "history_get", sessionId: "sess-restart" },
        { type: "session_rename", sessionId: "sess-restart", title: "nope" },
        { type: "session_delete", sessionId: "sess-restart" },
    ] as const) {
        await assert.rejects(
            chatOnly.client.request(request as any),
            (e: unknown) => e instanceof ServerError && e.code === "PERMISSION_DENIED" && !!e.requestId,
            request.type,
        );
    }
    chatOnly.close();

    const reader = await open(grantKey("reader", ["chat:send", "chat:history"]));
    const list = await reader.client.request({ type: "sessions_list" });
    assert.deepEqual(list.sessions, []);
    await assert.rejects(
        reader.client.request({ type: "history_get", sessionId: "sess-restart" }),
        (e: unknown) => e instanceof ServerError && e.code === "CONVERSATION_NOT_FOUND",
    );
    await assert.rejects(
        reader.client.request({ type: "session_delete", sessionId: "sess-restart" }),
        (e: unknown) => e instanceof ServerError && e.code === "PERMISSION_DENIED",
    );
    await say(reader, "reader-own", "reader topic");
    const own = await reader.client.request({ type: "sessions_list" });
    assert.deepEqual(own.sessions.map(x => x.sessionId), ["reader-own"]);
    reader.close();

    const owner = await open();
    assert.equal((await owner.client.request({ type: "history_get", sessionId: "sess-restart" })).messages.length, 6);
    owner.close();
});

test("autoApprove set over the websocket survives a restart", async () => {
    const probe = () => execFileSync(process.execPath, [
        "--import", "tsx", "--eval",
        `import(${JSON.stringify(resolve(__dirname, "../agent/runtimeConfig.ts"))}).then(m => process.stdout.write("AUTO=" + m.isAutoApproveEnabled()))`,
    ], { env: { ...process.env }, encoding: "utf-8" }).match(/AUTO=(true|false)/)?.[1];
    const s = await open();
    assert.equal(probe(), "false");
    await s.client.request({ type: "config", action: "set", key: "autoApprove", value: true });
    s.close();
    await restartServer();
    assert.equal(probe(), "true");
    const again = await open();
    const value = await again.client.request({ type: "config", action: "get", key: "autoApprove" });
    assert.equal(value.value, true);
    await again.client.request({ type: "config", action: "set", key: "autoApprove", value: false });
    assert.equal(probe(), "false");
    again.close();
});

function laneWaiting(owner: Session, sessionId: string): number {
    const apiKeyId = connectionManager.get(owner.connected.clientId)!.apiKeyId;
    return (aiOrchestrator as any).chatQueue.waitingCount(`${apiKeyId}\u0000${sessionId}`);
}

test("chat: two sockets on one session run strictly one turn at a time in arrival order", async () => {
    const phone = await open();
    const desktop = await open();
    const events: string[] = [];
    phone.client.on("message", m => { if ("requestId" in m) events.push(`phone:${m.type}`); });
    desktop.client.on("message", m => { if ("requestId" in m) events.push(`desktop:${m.type}`); });
    const sessionId = "shared-lane";
    const first = say(phone, sessionId, "paced first");
    await phone.waitFor("token", m => m.content.startsWith("first-"));
    const second = say(desktop, sessionId, "paced second");
    const queued = await desktop.waitFor("status", m => !!m.detail?.startsWith("Queued"));
    assert.equal(queued.status, "thinking");
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.fullResponse, "first-0 first-1 first-2 first-3 first-4 ");
    assert.equal(b.fullResponse, "second-0 second-1 second-2 second-3 second-4 ");

    const lastPhone = events.lastIndexOf("phone:stream_end");
    const firstDesktopToken = events.indexOf("desktop:token");
    assert.ok(lastPhone !== -1 && firstDesktopToken > lastPhone, "desktop tokens must start after the phone turn ended");
    assert.equal(events.filter(e => e === "phone:token").length, 5);
    assert.equal(events.filter(e => e === "desktop:token").length, 5);

    const history = await phone.client.request({ type: "history_get", sessionId });
    assert.deepEqual(history.messages.map(m => [m.role, m.content]), [
        ["user", "paced first"],
        ["assistant", a.fullResponse],
        ["user", "paced second"],
        ["assistant", b.fullResponse],
    ]);
    assert.equal(sessionRows(sessionId).length, 1);
    phone.close();
    desktop.close();
});

test("chat: a socket that disconnects while queued leaves the queue and the lane keeps working", async () => {
    const holder = await open();
    const waiter = await open();
    const sessionId = "lane-disconnect";
    const running = say(holder, sessionId, "paced hold");
    await holder.waitFor("token", m => m.content.startsWith("hold-"));
    const abandoned = waiter.client.request({ type: "chat", content: "paced abandoned", sessionId }).catch(() => undefined);
    await waiter.waitFor("status", m => !!m.detail?.startsWith("Queued"));
    assert.equal(laneWaiting(holder, sessionId), 1);
    waiter.client.close();
    await abandoned;
    const deadline = Date.now() + 2000;
    while (laneWaiting(holder, sessionId) !== 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.equal(laneWaiting(holder, sessionId), 0);
    await running;
    const next = await say(holder, sessionId, "paced after");
    assert.equal(next.fullResponse, "after-0 after-1 after-2 after-3 after-4 ");
    const history = await holder.client.request({ type: "history_get", sessionId });
    assert.deepEqual(history.messages.filter(m => m.role === "user").map(m => m.content), ["paced hold", "paced after"]);
    holder.close();
});

test("session_deleted is pushed to the owner's other sockets", async () => {
    const a = await open();
    const b = await open();
    await say(a, "gone-everywhere", "to be removed");
    await b.waitFor("session_updated", m => m.sessionId === "gone-everywhere");
    await a.client.request({ type: "session_delete", sessionId: "gone-everywhere" });
    const pushed = await b.waitFor("session_deleted", m => m.sessionId === "gone-everywhere");
    assert.ok(pushed.id);
    const other = await open(grantKey("bystander", ["chat:send", "chat:history"]));
    await a.client.request({ type: "ping" });
    assert.equal(other.frames.some(f => f.type === "session_deleted"), false);
    other.close();
    a.close();
    b.close();
});

test("session_delete fails queued and running turns with CONVERSATION_NOT_FOUND and never recreates the session", async () => {
    const owner = await open();
    const other = await open();
    const sessionId = "lane-deleted";
    const running = say(owner, sessionId, "paced running");
    const runningEnded = assert.rejects(running, (e: unknown) => e instanceof ServerError && e.code === "CONVERSATION_NOT_FOUND" && !!e.requestId);
    await owner.waitFor("token", m => m.content.startsWith("running-"));
    const queued = other.client.request({ type: "chat", content: "paced queued", sessionId });
    const queuedEnded = assert.rejects(queued, (e: unknown) => e instanceof ServerError && e.code === "CONVERSATION_NOT_FOUND" && !!e.requestId);
    await other.waitFor("status", m => !!m.detail?.startsWith("Queued"));
    await owner.client.request({ type: "session_delete", sessionId });
    await runningEnded;
    await queuedEnded;
    await new Promise(r => setTimeout(r, 300));
    assert.equal(sessionRows(sessionId).length, 0);
    assert.equal(conversationManager.getBySession(sessionId), undefined);
    assert.equal(laneWaiting(owner, sessionId), 0);
    const fresh = await say(owner, sessionId, "paced fresh");
    assert.equal(fresh.fullResponse, "fresh-0 fresh-1 fresh-2 fresh-3 fresh-4 ");
    owner.close();
    other.close();
});

const ownerId = () => authService.defaultOwnerId();

function resetProactive(): void {
    repos().tasks.deleteAll();
    repos().db.exec("DELETE FROM proactive_messages");
    proactiveCalls.length = 0;
}

function schedulerAt(clock: { now: number }, timeoutMs = 5000, concurrency = 2): ProactiveScheduler {
    return new ProactiveScheduler({
        listDue: now => listDueTasks(now),
        run: task => aiOrchestrator.runProactiveTask(task, { timeoutMs, now: () => clock.now }),
        now: () => clock.now,
        concurrency: () => concurrency,
    });
}

async function noSockets(): Promise<void> {
    const deadline = Date.now() + 3000;
    while (connectionManager.getCount() > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.equal(connectionManager.getCount(), 0);
}

function addDueTask(instructions: string, extra: Record<string, unknown> = {}) {
    return repos().tasks.insert({ instructions, dueAt: 0, recurringEveryMs: null, owner: ownerId(), ...extra });
}

test("proactive: a task that fires with nobody connected is stored and replayed once, then acknowledged", async () => {
    resetProactive();
    await noSockets();
    const clock = { now: Date.now() };
    const task = addDueTask("proactive-ok water reminder");
    await schedulerAt(clock).tick();

    assert.equal(repos().tasks.get(task.id), null);
    assert.equal(repos().conversations.listConversations({ clientId: "proactive-scheduler", limit: 100 }).length, 0);
    const unread = repos().proactive.listUnread(ownerId(), 10);
    assert.equal(unread.length, 1);
    assert.equal(unread[0].status, "ok");
    assert.equal(unread[0].content, "Reminder: drink water");
    assert.equal(unread[0].taskId, task.id);
    assert.equal(unread[0].firedAt, clock.now);
    const sessions = repos().conversations.listSessions(ownerId(), { limit: 50 }).sessions;
    const jarvis = sessions.find(x => x.sessionId === "jarvis-proactive");
    assert.ok(jarvis);
    assert.equal(jarvis.title, "Jarvis");
    assert.equal(jarvis.messageCount, 1);

    const s = await open();
    s.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, capabilities: [] });
    const pending = await s.waitFor("proactive_pending");
    assert.equal(pending.messages.length, 1);
    assert.equal(pending.messages[0].id, unread[0].id);
    assert.equal(pending.messages[0].title, "proactive-ok water reminder");
    assert.equal(pending.messages[0].status, "ok");
    assert.equal(pending.messages[0].content, "Reminder: drink water");
    s.client.send({ type: "proactive_ack", ids: [pending.messages[0].id] });
    await s.client.request({ type: "ping" });
    assert.equal(repos().proactive.listUnread(ownerId(), 10).length, 0);
    s.close();

    const again = await open();
    again.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, capabilities: [] });
    await again.client.request({ type: "ping" });
    assert.equal(again.frames.filter(f => f.type === "proactive_pending").length, 0);
    again.close();
});

test("proactive: a connected client gets the stream, a final message and a session update, and the entry stays unread until acked", async () => {
    resetProactive();
    await noSockets();
    const s = await open();
    addDueTask("proactive-ok stretch reminder");
    await schedulerAt({ now: Date.now() }).tick();
    const end = await s.waitFor("stream_end", m => m.proactive === true);
    assert.equal(end.fullResponse, "Reminder: drink water");
    const tokens = s.frames.filter(f => f.type === "token" && f.requestId === end.requestId);
    assert.ok(tokens.length >= 1);
    const final = await s.waitFor("proactive_message");
    assert.equal(final.requestId, end.requestId);
    assert.equal(final.message.status, "ok");
    assert.equal(final.message.content, "Reminder: drink water");
    const updated = await s.waitFor("session_updated", m => m.sessionId === "jarvis-proactive");
    assert.equal(updated.title, "Jarvis");
    assert.ok(updated.messageCount >= 1);
    const stored = repos().proactive.listUnread(ownerId(), 10);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].id, final.message.id);
    s.close();

    const again = await open();
    again.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, capabilities: [] });
    const replay = await again.waitFor("proactive_pending");
    assert.deepEqual(replay.messages.map(m => m.id), [final.message.id]);
    again.client.send({ type: "proactive_ack", ids: [final.message.id] });
    await again.client.request({ type: "ping" });
    assert.equal(repos().proactive.listUnread(ownerId(), 10).length, 0);
    again.close();

    const last = await open();
    last.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, capabilities: [] });
    await last.client.request({ type: "ping" });
    assert.equal(last.frames.filter(f => f.type === "proactive_pending").length, 0);
    last.close();
});

test("proactive: unread entries past the retention window are dropped and never replayed", async () => {
    resetProactive();
    await noSockets();
    const day = 24 * 3600000;
    const old = repos().proactive.insert({ owner: ownerId(), taskId: null, title: "old", firedAt: 1, status: "ok", content: "stale", createdAt: Date.now() - 31 * day });
    const recent = repos().proactive.insert({ owner: ownerId(), taskId: null, title: "recent", firedAt: 2, status: "ok", content: "fresh", createdAt: Date.now() - 2 * day });
    const s = await open();
    s.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, capabilities: [] });
    const pending = await s.waitFor("proactive_pending");
    assert.deepEqual(pending.messages.map(m => m.id), [recent.id]);
    assert.equal(repos().proactive.get(old.id), null);
    s.close();

    process.env.JARVIS_PROACTIVE_RETENTION_DAYS = "1";
    try {
        const t = await open();
        t.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, capabilities: [] });
        await t.client.request({ type: "ping" });
        assert.equal(t.frames.filter(f => f.type === "proactive_pending").length, 0);
        assert.equal(repos().proactive.get(recent.id), null);
        t.close();
    } finally {
        delete process.env.JARVIS_PROACTIVE_RETENTION_DAYS;
    }
});

test("proactive: a stream that breaks midway ends with PROACTIVE_FAILED under the same request id", async () => {
    resetProactive();
    await noSockets();
    const s = await open();
    const task = addDueTask("proactive-boom broken stream");
    const clock = { now: Date.now() };
    await schedulerAt(clock).tick();
    const err = await s.waitFor("error", m => m.code === "PROACTIVE_FAILED");
    assert.match(err.message, /socket reset|terminated|aborted/i);
    const tokens = s.frames.filter(f => f.type === "token" && f.requestId === err.requestId);
    assert.deepEqual(tokens.map(t => t.type === "token" ? t.content : ""), ["Partial "]);
    assert.equal(s.frames.filter(f => f.type === "stream_end" && f.requestId === err.requestId).length, 0);
    const after = repos().tasks.get(task.id)!;
    assert.equal(after.attempts, 1);
    assert.equal(after.status, "pending");
    assert.equal(after.dueAt, clock.now + 60000);
    assert.ok(after.lastError);
    assert.equal(repos().proactive.listUnread(ownerId(), 10).length, 0);
    s.close();
});

test("proactive: a failing one-shot task is kept, retried with backoff and marked failed with a visible entry", async () => {
    resetProactive();
    await noSockets();
    const clock = { now: Date.now() };
    const scheduler = schedulerAt(clock);
    const task = addDueTask("proactive-fail flaky reminder");

    await scheduler.tick();
    assert.equal(proactiveCalls.length, 1);
    let current = repos().tasks.get(task.id)!;
    assert.equal(current.attempts, 1);
    assert.equal(current.dueAt, clock.now + 60000);
    assert.match(current.lastError ?? "", /500/);

    await scheduler.tick();
    assert.equal(proactiveCalls.length, 1);

    clock.now += 60000;
    await scheduler.tick();
    assert.equal(proactiveCalls.length, 2);
    current = repos().tasks.get(task.id)!;
    assert.equal(current.attempts, 2);
    assert.equal(current.dueAt, clock.now + 300000);
    assert.equal(repos().proactive.listUnread(ownerId(), 10).length, 0);

    clock.now += 300000;
    await scheduler.tick();
    assert.equal(proactiveCalls.length, 3);
    current = repos().tasks.get(task.id)!;
    assert.equal(current.status, "failed");
    assert.equal(current.attempts, 3);
    assert.equal(repos().conversations.listConversations({ clientId: "proactive-scheduler", limit: 100 }).length, 0);

    clock.now += 24 * 3600000;
    await scheduler.tick();
    assert.equal(proactiveCalls.length, 3);

    const unread = repos().proactive.listUnread(ownerId(), 10);
    assert.equal(unread.length, 1);
    assert.equal(unread[0].status, "failed");
    assert.match(unread[0].content, /3 attempts/);
    assert.equal(unread[0].taskId, task.id);

    const listed = await scheduleTools.find(t => t.name === "list_scheduled_tasks")!.execute({}, { clientId: "t", requestId: "r" });
    const row = (listed.data as any[]).find(x => x.id === task.id);
    assert.equal(row.status, "failed");
    assert.equal(row.attempts, 3);
    assert.match(row.lastError, /500/);
    assert.equal(row.nextRunAt, null);
    assert.ok(row.lastRunAt);

    const s = await open();
    s.client.send({ type: "device_hello", deviceId: `dev-${crypto.randomUUID()}`, capabilities: [] });
    const pending = await s.waitFor("proactive_pending");
    assert.equal(pending.messages[0].status, "failed");
    s.close();
});

test("proactive: a hung provider times out, its task is retried later and other tasks still run", async () => {
    resetProactive();
    await noSockets();
    const clock = { now: Date.now() };
    const hung = addDueTask("proactive-hang stuck provider");
    const fine = addDueTask("proactive-ok independent reminder");
    const scheduler = schedulerAt(clock, 250);
    const started = Date.now();
    await scheduler.tick();
    assert.ok(Date.now() - started < 4000);
    assert.deepEqual(scheduler.running(), []);
    assert.equal(repos().tasks.get(fine.id), null);
    const stuck = repos().tasks.get(hung.id)!;
    assert.equal(stuck.attempts, 1);
    assert.match(stuck.lastError ?? "", /Timed out after 250ms/);
    assert.equal(repos().proactive.listUnread(ownerId(), 10).filter(m => m.status === "ok").length, 1);
    const deadline = Date.now() + 2000;
    while (hangAborted === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.ok(hangAborted >= 1);
});

test("proactive: a hung task does not block the scheduler even with a single slot", async () => {
    resetProactive();
    await noSockets();
    const clock = { now: Date.now() };
    const hung = addDueTask("proactive-hang first in line");
    const fine = addDueTask("proactive-ok second in line", { dueAt: 1 });
    const scheduler = schedulerAt(clock, 200, 1);
    await scheduler.tick();
    assert.equal(repos().tasks.get(hung.id)!.attempts, 1);
    assert.ok(repos().tasks.get(fine.id));
    await scheduler.tick();
    assert.equal(repos().tasks.get(fine.id), null);
    assert.deepEqual(scheduler.running(), []);
});

test("proactive: success marks the task ran exactly once", async () => {
    resetProactive();
    await noSockets();
    const clock = { now: Date.now() };
    const scheduler = schedulerAt(clock);
    const recurring = addDueTask("proactive-ok daily water", { recurringEveryMs: 3600000 });
    await scheduler.tick();
    await scheduler.tick();
    assert.equal(proactiveCalls.length, 1);
    const after = repos().tasks.get(recurring.id)!;
    assert.equal(after.lastRunAt, clock.now);
    assert.equal(after.dueAt, clock.now + 3600000);
    assert.equal(after.attempts, 0);
    assert.equal(after.lastError, null);
    assert.equal(repos().proactive.listUnread(ownerId(), 10).length, 1);

    clock.now += 3600000;
    await scheduler.tick();
    assert.equal(proactiveCalls.length, 2);
});

function lastModel(): string {
    return requestLog.filter(r => !r.classifier)[requestLog.filter(r => !r.classifier).length - 1].model;
}

function classifierCalls(): number {
    return requestLog.filter(r => r.classifier).length;
}

function withRouting<T>(mode: string, fn: () => Promise<T>): Promise<T> {
    const previous = process.env.JARVIS_ROUTING;
    process.env.JARVIS_ROUTING = mode;
    return fn().finally(() => { process.env.JARVIS_ROUTING = previous; });
}

function statusFor(s: Session, requestId: string) {
    return s.frames.find((f): f is Extract<ServerMessage, { type: "status" }> => f.type === "status" && f.requestId === requestId && !!f.tier);
}

test("model_select: a session override persists across a restart, loses to a per-message model and can be cleared", async () => {
    const sessionId = `sess-model-${crypto.randomUUID()}`;
    const s = await open();
    const select = await s.client.request({ type: "model_select", sessionId, model: "fake/fake-extra" });
    assert.equal(select.ok, true);
    assert.equal(select.model, "fake/fake-extra");
    const first = await s.client.request({ type: "chat", content: "first note", sessionId });
    assert.equal(first.model, "fake-extra");
    assert.equal(lastModel(), "fake-extra");
    s.close();

    await restartServer();
    const again = await open();
    const list = await again.client.request({ type: "sessions_list", query: sessionId });
    assert.equal(list.sessions.find(x => x.sessionId === sessionId)?.model, "fake/fake-extra");
    const history = await again.client.request({ type: "history_get", sessionId });
    assert.equal(history.model, "fake/fake-extra");

    const second = await again.client.request({ type: "chat", content: "second note", sessionId });
    assert.equal(second.model, "fake-extra");

    const explicit = await again.client.request({ type: "chat", content: "third note", sessionId, model: "fake/fake-deep" });
    assert.equal(explicit.model, "fake-deep");
    assert.equal(lastModel(), "fake-deep");
    const stillSession = await again.client.request({ type: "chat", content: "fourth note", sessionId });
    assert.equal(stillSession.model, "fake-extra");

    const cleared = await again.client.request({ type: "model_select", sessionId, model: null });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.model, undefined);
    const routed = await again.client.request({ type: "chat", content: "fifth note", sessionId });
    assert.equal(routed.model, "fake-fast");
    const afterClear = await again.client.request({ type: "history_get", sessionId });
    assert.equal(afterClear.model, undefined);

    const rejected = await again.client.request({ type: "model_select", sessionId, model: "fake/not-a-model" });
    assert.equal(rejected.ok, false);
    again.close();
});

test("chat: an unknown per-message model fails with UNKNOWN_MODEL and the request id, without calling a provider", async () => {
    const s = await open();
    const before = requestLog.length;
    const id = crypto.randomUUID();
    await assert.rejects(
        s.client.request({ type: "chat", id, content: "hello there friend", model: "fake/not-a-model" } as any),
        (e: unknown) => e instanceof ServerError && e.code === "UNKNOWN_MODEL" && e.requestId === id,
    );
    await assert.rejects(
        s.client.request({ type: "chat", content: "hello there friend", model: "nowhere/anything" }),
        (e: unknown) => e instanceof ServerError && e.code === "UNKNOWN_MODEL" && !!e.requestId,
    );
    assert.equal(requestLog.length, before);
    s.close();
});

test("config set model is a validated, persisted alias of the fast role", async () => {
    const s = await open();
    const set = await s.client.request({ type: "config", action: "set", key: "model", value: "fake/fake-extra" });
    assert.equal(set.value, "fake/fake-extra");
    assert.equal(JSON.parse(readFileSync(configFile, "utf-8")).roles.fast, "fake/fake-extra");
    const roles = await s.client.request({ type: "models_roles" });
    assert.equal(roles.roles.fast, "fake/fake-extra");
    const current = await s.client.request({ type: "config", action: "get", key: "model" });
    assert.equal(current.value, "fake-extra");

    await assert.rejects(
        s.client.request({ type: "config", action: "set", key: "model", value: "fake/not-a-model" }),
        (e: unknown) => e instanceof ServerError && e.code === "INVALID_VALUE" && !!e.requestId,
    );
    await assert.rejects(
        s.client.request({ type: "config", action: "set", key: "model", value: "nowhere/anything" }),
        (e: unknown) => e instanceof ServerError && e.code === "INVALID_VALUE" && !!e.requestId,
    );
    assert.equal(JSON.parse(readFileSync(configFile, "utf-8")).roles.fast, "fake/fake-extra");

    const models = await s.client.request({ type: "config", action: "get", key: "models" });
    const listed = await s.client.request({ type: "models_list" });
    assert.deepEqual(models.value, listed.models);

    await s.client.request({ type: "config", action: "set", key: "model", value: "fake/fake-fast" });
    assert.equal(JSON.parse(readFileSync(configFile, "utf-8")).roles.fast, "fake/fake-fast");
    s.close();
});

test("models_list exposes capabilities so the UI can grey out options", async () => {
    const s = await open();
    const list = await s.client.request({ type: "models_list" });
    assert.deepEqual(list.models.find(m => m.ref === "fake/fake-notools")?.capabilities, ["chat"]);
    assert.ok(list.models.find(m => m.ref === "fake/fake-fast")?.capabilities?.includes("tools"));
    s.close();
});

test("chat: a model marked without tools runs a no-tools turn", async () => {
    const s = await open();
    await s.client.request({ type: "chat", content: "hello there friend", model: "fake/fake-notools" });
    const noTools = requestLog.filter(r => !r.classifier).pop()!;
    assert.equal(noTools.model, "fake-notools");
    assert.equal(noTools.tools, false);
    await s.client.request({ type: "chat", content: "hello there friend", model: "fake/fake-fast" });
    assert.equal(requestLog.filter(r => !r.classifier).pop()!.tools, true);
    s.close();
});

test("routing: heuristic mode never calls a classifier and ignores plan, compare and evaluate on their own", () => withRouting("heuristic", async () => {
    const s = await open();
    const before = classifierCalls();
    const calm = ["please plan my weekend a little", "can you compare these two phones for me", "evaluate this sentence for me please"];
    for (const content of calm) {
        const end = await s.client.request({ type: "chat", content });
        assert.equal(statusFor(s, end.requestId)?.tier, "fast", content);
    }
    const hard = await s.client.request({ type: "chat", content: "prove that the square root of two is irrational" });
    assert.equal(statusFor(s, hard.requestId)?.tier, "deep");
    assert.equal(hard.model, "fake-deep");
    const combined = await s.client.request({ type: "chat", content: "compare the trade-offs of these two options for me" });
    assert.equal(statusFor(s, combined.requestId)?.tier, "deep");
    assert.equal(classifierCalls(), before);
    s.close();
}));

test("routing: classifier mode asks the fast model once and caches the answer per session", () => withRouting("classifier", async () => {
    const s = await open();
    const sessionId = `sess-classifier-${crypto.randomUUID()}`;
    const before = classifierCalls();
    const first = await s.client.request({ type: "chat", content: "deepthink about the meaning of this please", sessionId });
    assert.equal(statusFor(s, first.requestId)?.tier, "deep");
    assert.equal(classifierCalls(), before + 1);
    const second = await s.client.request({ type: "chat", content: "and another reasonably long follow up message", sessionId });
    assert.equal(statusFor(s, second.requestId)?.tier, "deep");
    assert.equal(classifierCalls(), before + 1);
    const other = await s.client.request({ type: "chat", content: "a plain chatty message of some length" });
    assert.equal(statusFor(s, other.requestId)?.tier, "fast");
    assert.equal(classifierCalls(), before + 2);
    s.close();
}));

test("routing: a per-message tier overrides the routing mode and an explicit model overrides the tier", () => withRouting("heuristic", async () => {
    const s = await open();
    const deep = await s.client.request({ type: "chat", content: "hello there friend", tier: "deep" });
    assert.equal(deep.model, "fake-deep");
    assert.deepEqual([statusFor(s, deep.requestId)?.tier, statusFor(s, deep.requestId)?.model], ["deep", "fake-deep"]);
    const fast = await s.client.request({ type: "chat", content: "prove that the square root of two is irrational", tier: "fast" });
    assert.equal(fast.model, "fake-fast");
    assert.equal(statusFor(s, fast.requestId)?.tier, "fast");
    const auto = await s.client.request({ type: "chat", content: "prove that the square root of two is irrational", tier: "auto" });
    assert.equal(auto.model, "fake-deep");
    const pinned = await s.client.request({ type: "chat", content: "hello there friend", tier: "deep", model: "fake/fake-extra" });
    assert.equal(pinned.model, "fake-extra");
    s.close();
}));

test("chat (stream:false): runs the same agent loop with tools and sends no tokens", async () => {
    const s = await open();
    const end = await s.client.request({ type: "chat", content: "what does the clock say", stream: false });
    assert.equal(end.fullResponse, "Clock read.");
    const forRequest = s.frames.filter(f => "requestId" in f && f.requestId === end.requestId);
    assert.ok(forRequest.some(f => f.type === "tool_result"));
    assert.equal(forRequest.filter(f => f.type === "token").length, 0);
    assert.equal(forRequest.filter(f => f.type === "stream_end").length, 1);
    assert.equal(requestLog.filter(r => !r.classifier).slice(-2).every(r => r.tools && r.stream), true);
    s.close();
});

test("chat: a client systemPrompt is appended to the Jarvis prompt and updated when it changes", async () => {
    const s = await open();
    const sessionId = `sess-prompt-${crypto.randomUUID()}`;
    const systemOf = () => String(chatRequests[chatRequests.length - 1].find(m => m.role === "system")?.content);
    await s.client.request({ type: "chat", content: "first line", sessionId, systemPrompt: "Answer like a pirate." });
    assert.match(systemOf(), /You are Jarvis/);
    assert.match(systemOf(), /Answer like a pirate\./);
    await s.client.request({ type: "chat", content: "second line", sessionId });
    assert.match(systemOf(), /Answer like a pirate\./);
    await s.client.request({ type: "chat", content: "third line", sessionId, systemPrompt: "Answer in French." });
    assert.match(systemOf(), /You are Jarvis/);
    assert.match(systemOf(), /Answer in French\./);
    assert.doesNotMatch(systemOf(), /pirate/);
    s.close();

    await restartServer();
    const again = await open();
    await again.client.request({ type: "chat", content: "fourth line", sessionId });
    assert.match(systemOf(), /Answer in French\./);
    again.close();
});

test("chat: the persona name is configurable through the environment", async () => {
    const previous = process.env.JARVIS_PERSONA_NAME;
    process.env.JARVIS_PERSONA_NAME = "Friday";
    try {
        const s = await open();
        await s.client.request({ type: "chat", content: "hello", sessionId: `sess-persona-${crypto.randomUUID()}` });
        const system = String(chatRequests[chatRequests.length - 1].find(m => m.role === "system")?.content);
        assert.match(system, /You are Friday/);
        assert.doesNotMatch(system, /You are Jarvis/);
        s.close();
    } finally {
        if (previous === undefined) delete process.env.JARVIS_PERSONA_NAME;
        else process.env.JARVIS_PERSONA_NAME = previous;
    }
});

async function withEnv<T>(env: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.assign(process.env, env);
    try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

function floodSocket(): Promise<{ ws: WebSocket; frames: any[]; closed: Promise<number> }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(harness.url, { headers: { Authorization: `Bearer ${MASTER_KEY}` } });
        const frames: any[] = [];
        const closed = new Promise<number>(r => ws.on("close", code => r(code)));
        ws.on("message", d => frames.push(JSON.parse(d.toString())));
        ws.on("open", () => resolve({ ws, frames, closed }));
        ws.on("error", reject);
    });
}

test("flood control: frames over the per-connection rate get RATE_LIMITED with a retry hint, pings still work", () => withEnv({ JARVIS_WS_RATE_PER_SEC: "2", JARVIS_WS_RATE_BURST: "10" }, async () => {
    const { ws, frames, closed } = await floodSocket();
    for (let i = 0; i < 15; i++) ws.send(JSON.stringify({ type: "models_roles", id: `flood-${i}` }));
    await new Promise(r => setTimeout(r, 300));
    const limited = frames.filter(f => f.type === "error" && f.code === "RATE_LIMITED");
    assert.ok(limited.length >= 1, "at least one rate limit error");
    assert.equal(validateServerMessage(limited[0]).success, true);
    assert.ok(limited[0].retryAfterMs > 0);
    assert.match(limited[0].requestId, /^flood-/);
    assert.ok(limited.length <= 2, "errors are throttled, not one per dropped frame");
    ws.send(JSON.stringify({ type: "ping", id: crypto.randomUUID(), timestamp: Date.now() }));
    await new Promise(r => setTimeout(r, 200));
    assert.ok(frames.some(f => f.type === "pong"));
    ws.close();
    await closed;
}));

test("flood control: a sustained flood closes the socket with 4008 and other sockets are unaffected", () => withEnv({ JARVIS_WS_RATE_PER_SEC: "2", JARVIS_WS_RATE_BURST: "5" }, async () => {
    const bystander = await open();
    const { ws, closed } = await floodSocket();
    for (let i = 0; i < 40; i++) ws.send(JSON.stringify({ type: "models_roles", id: `storm-${i}` }));
    assert.equal(await closed, CLOSE_CODES.RATE_LIMITED);
    const roles = await bystander.client.request({ type: "models_roles" });
    assert.equal(roles.type, "models_roles_response");
    bystander.close();
}));

test("flood control: concurrent chat turns per socket are capped with TOO_MANY_TURNS and free up again", () => withEnv({ JARVIS_WS_MAX_TURNS: "2" }, async () => {
    const s = await open();
    const first = s.client.request({ type: "chat", content: "slow one", sessionId: `cap-a-${crypto.randomUUID()}` }).catch(() => undefined);
    const second = s.client.request({ type: "chat", content: "slow two", sessionId: `cap-b-${crypto.randomUUID()}` }).catch(() => undefined);
    await new Promise(r => setTimeout(r, 300));
    await assert.rejects(
        s.client.request({ type: "chat", content: "slow three", sessionId: `cap-c-${crypto.randomUUID()}` }),
        (e: unknown) => e instanceof ServerError && e.code === "TOO_MANY_TURNS",
    );
    const other = await open();
    const ok = await other.client.request({ type: "chat", content: "hello from another socket", sessionId: `cap-d-${crypto.randomUUID()}` });
    assert.equal(ok.type, "stream_end");
    other.close();
    s.client.close();
    await Promise.all([first, second]);
}));

test("data api: stats, memory list, search and delete need admin", async () => {
    const owner = await open();
    const a = repos().memories.insert({ content: "dashboard zebra fact", type: "fact", source: "test" });
    repos().memories.insert({ content: "dashboard giraffe note", type: "note", source: "test" });
    const stats = await owner.client.request({ type: "data_stats" });
    assert.ok(stats.stats.memories.total >= 2);
    assert.equal(typeof stats.stats.conversations.messages, "number");
    assert.ok(!("dbPath" in stats.stats));
    const page = await owner.client.request({ type: "memories_list", limit: 1 });
    assert.equal(page.memories.length, 1);
    assert.equal(page.hasMore, true);
    const found = await owner.client.request({ type: "memories_list", query: "zebra" });
    assert.deepEqual(found.memories.map(m => m.id), [a.id]);
    const gone = await owner.client.request({ type: "memory_delete", memoryId: a.id });
    assert.equal(gone.deleted, true);
    const again = await owner.client.request({ type: "memory_delete", memoryId: a.id });
    assert.equal(again.deleted, false);
    assert.deepEqual((await owner.client.request({ type: "memories_list", query: "zebra" })).memories, []);
    owner.close();

    const reader = await open(grantKey("data-reader", ["chat:send", "chat:history"]));
    for (const request of [{ type: "data_stats" }, { type: "memories_list" }, { type: "memory_delete", memoryId: "x" }] as const) {
        await assert.rejects(
            reader.client.request(request as any),
            (e: unknown) => e instanceof ServerError && e.code === "PERMISSION_DENIED" && !!e.requestId,
            request.type,
        );
    }
    reader.close();
});

test("agenda: upcoming tasks and events, history permission required", async () => {
    const owner = await open();
    const now = Date.now();
    const soon = repos().tasks.insert({ instructions: "agenda soon task", dueAt: now + 3_600_000, recurringEveryMs: null, owner: null });
    repos().tasks.insert({ instructions: "agenda far task", dueAt: now + 90 * 86_400_000, recurringEveryMs: null, owner: null });
    const event = repos().calendar.insert({ title: "agenda standup", description: null, location: null, startAt: now + 7_200_000, endAt: now + 9_000_000 });
    const agenda = await owner.client.request({ type: "agenda_get" });
    assert.ok(agenda.tasks.some(t => t.id === soon.id));
    assert.ok(!agenda.tasks.some(t => t.instructions === "agenda far task"));
    assert.ok(agenda.events.some(e => e.id === event.id && e.title === "agenda standup"));
    owner.close();

    const chatOnly = await open(grantKey("agenda-chat-only", ["chat:send"]));
    await assert.rejects(
        chatOnly.client.request({ type: "agenda_get" }),
        (e: unknown) => e instanceof ServerError && e.code === "PERMISSION_DENIED",
    );
    chatOnly.close();
});

test("weather: answers from the lookup, history permission required", async () => {
    const original = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = String(input);
        if (!url.startsWith("https://wttr.in/")) return original(input, init);
        asked.push(url);
        return new Response(
            JSON.stringify({
                current_condition: [{ temp_C: "3", temp_F: "37", FeelsLikeC: "0", humidity: "70", windspeedKmph: "9", weatherDesc: [{ value: "Overcast" }], observation_time: "07:00 AM" }],
                nearest_area: [{ areaName: [{ value: "Hamburg" }], region: [{ value: "Hamburg" }], country: [{ value: "Germany" }] }],
            }),
            { status: 200 },
        );
    }) as typeof fetch;
    try {
        const owner = await open();
        const weather = await owner.client.request({ type: "weather_get", location: "Hamburg weather-test" });
        assert.equal(weather.location, "Hamburg, Germany");
        assert.equal(weather.tempC, 3);
        assert.equal(weather.description, "Overcast");
        assert.ok(asked[0].includes("Hamburg%20weather-test"));
        owner.close();

        const chatOnly = await open(grantKey("weather-chat-only", ["chat:send"]));
        await assert.rejects(
            chatOnly.client.request({ type: "weather_get" }),
            (e: unknown) => e instanceof ServerError && e.code === "PERMISSION_DENIED",
        );
        chatOnly.close();
    } finally {
        globalThis.fetch = original;
    }
});

test("lockout: repeated bad keys end in close code 4002", async () => {
    let code = 0;
    for (let i = 0; i < 12 && code !== 4002; i++) {
        const r = await rawConnect({ Authorization: "Bearer jvs_wrong_key" });
        code = r.code;
    }
    assert.equal(code, CLOSE_CODES.TOO_MANY_ATTEMPTS);
});
