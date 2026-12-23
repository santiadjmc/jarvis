import { MASTER_KEY, dataDir } from "./serverTestEnv";
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { JarvisClient, type ServerMessage, type ServerMessageType } from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import llmClient from "../ai/LLMClient";
import modelManager from "../ai/ModelManager";
import { ProviderRegistry } from "../ai/providers/registry";
import { loadConfig } from "../config/jarvisConfig";
import { closeDb } from "../db/connection";
import { getAutonomy, setAutonomy } from "../agent/autonomy";
import voiceRegistry from "../voice/registry";
import { setSherpaLoader } from "../voice/sherpaRuntime";
import type { SttEngine, SttOpenOptions, SttStream, SynthesisRequest, SynthesisStream, TtsEngine } from "../voice/types";

class FakeStt implements SttEngine {
    readonly id = "fakestt";
    readonly label = "Fake STT";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly languages = ["en"];
    readonly encodings = ["pcm_s16le" as const];
    finalText = "yes";
    async status() { return { available: true, reason: "fake" }; }
    open(_options: SttOpenOptions): SttStream {
        return { push: () => {}, finish: async () => this.finalText, abort: () => {} };
    }
}

class FakeTts implements TtsEngine {
    readonly id = "faketts";
    readonly label = "Fake TTS";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly languages = ["en"];
    readonly formats = ["pcm_s16le" as const];
    async status() { return { available: true, reason: "fake" }; }
    async voices() { return []; }
    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        return { format: "pcm_s16le", sampleRate: 16000, chunks: (async function* () { if (!request.signal.aborted) yield new Uint8Array(3200); })() };
    }
}

const stt = new FakeStt();
let harnessUrl = "";
let stopServer: () => Promise<void>;
let previousAutonomy = getAutonomy();
const toolResults: string[] = [];

function sse(events: unknown[]): Response {
    const body = events.map(e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function text(parts: string[]): Response {
    return sse([...parts.map(p => ({ choices: [{ index: 0, delta: { content: p } }] })), { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, "[DONE]"]);
}

function toolCall(name: string, args: Record<string, unknown>): Response {
    return sse([
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        "[DONE]",
    ]);
}

const fakeFetch = async (url: string, init: { body?: string }): Promise<any> => {
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-deep" }] }), { status: 200 });
    if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(init.body ?? "{}");
        const messages = body.messages as Array<{ role: string; content?: string }>;
        if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
        const user = String([...messages].reverse().find(m => m.role === "user")?.content ?? "");
        const last = messages[messages.length - 1];
        const target = /delete (\S+)/.exec(user)?.[1] ?? [...messages].reverse().map(m => /delete (\S+)/.exec(String(m.role === "user" ? m.content : ""))?.[1]).find(Boolean);
        if (last.role === "tool") {
            toolResults.push(String(last.content));
            return /Spoken confirmation required/.test(String(last.content)) ? text(["Shall I delete it, sir?"]) : text(["Done, sir."]);
        }
        if (user === "yes" || /^delete /.test(user)) return toolCall("delete_file", { path: target });
        return text(["Sure."]);
    }
    return new Response(JSON.stringify({}), { status: 404 });
};

before(async () => {
    previousAutonomy = getAutonomy();
    setAutonomy("full", "test");
    (llmClient as any).registry = new ProviderRegistry(loadConfig().config, process.env, fakeFetch as any);
    llmClient.reload = () => { (llmClient as any).registry = new ProviderRegistry(loadConfig().config, process.env, fakeFetch as any); };
    modelManager.loadFromConfig();
    registerMessageHandlers();
    const server = new Server(0, "127.0.0.1");
    await server.start();
    const address = server.getHttpServer()!.address();
    assert.ok(address && typeof address === "object");
    harnessUrl = `ws://127.0.0.1:${address.port}/ws`;
    stopServer = () => server.stop();
    await voiceRegistry.install({ stt: [stt], tts: [new FakeTts()] });
});

after(async () => {
    setAutonomy(previousAutonomy, "test");
    setSherpaLoader(null);
    await stopServer?.();
    closeDb();
});

async function open() {
    const client = new JarvisClient({ url: harnessUrl, apiKey: MASTER_KEY, reconnect: false, requestTimeoutMs: 15000 });
    const frames: ServerMessage[] = [];
    client.on("message", m => { frames.push(m); });
    await client.connect();
    return {
        client,
        frames,
        waitFor<T extends ServerMessageType>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs = 8000): Promise<Extract<ServerMessage, { type: T }>> {
            return new Promise((resolve, reject) => {
                const existing = frames.find(f => f.type === type && (!predicate || predicate(f as any)));
                if (existing) return resolve(existing as any);
                const timer = setTimeout(() => { off(); reject(new Error(`timed out waiting for ${type}`)); }, timeoutMs);
                const off = client.on("message", m => {
                    if (m.type === type && (!predicate || predicate(m as any))) { clearTimeout(timer); off(); resolve(m as any); }
                });
            });
        },
    };
}

async function speak(s: Awaited<ReturnType<typeof open>>, utterance: string, sessionId: string): Promise<string> {
    stt.finalText = utterance;
    const requestId = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId, sampleRate: 16000, encoding: "pcm_s16le", autoSend: true, speak: true, sessionId });
    s.client.sendAudio(requestId, 0, new Uint8Array(3200));
    s.client.send({ type: "stt_stop", requestId });
    await s.waitFor("stream_end", m => m.requestId === requestId);
    return requestId;
}

test("by voice, even in full autonomy, a delete waits for a spoken yes and then runs once", async () => {
    assert.equal(getAutonomy(), "full");
    toolResults.length = 0;
    const file = join(dataDir, "voice-report.txt");
    writeFileSync(file, "report");
    const s = await open();
    const sessionId = `confirm-${crypto.randomUUID()}`;
    const first = await speak(s, `delete ${file}`, sessionId);
    assert.equal(existsSync(file), true);
    const held = s.frames.find(f => f.type === "tool_result" && f.requestId === first)!;
    assert.ok(held && held.type === "tool_result");
    assert.equal(held.success, false);
    assert.match(String(held.error), /Spoken confirmation required/);
    assert.match(toolResults[0], /Spoken confirmation required/);

    await speak(s, "yes", sessionId);
    assert.equal(existsSync(file), false);
    assert.match(toolResults.at(-1)!, /success|true/);
    s.client.close();
});

test("a no leaves the file alone and asking again needs a new yes", async () => {
    toolResults.length = 0;
    const file = join(dataDir, "voice-keep.txt");
    writeFileSync(file, "keep");
    const s = await open();
    const sessionId = `deny-${crypto.randomUUID()}`;
    await speak(s, `delete ${file}`, sessionId);
    await speak(s, "no thanks", sessionId);
    assert.equal(existsSync(file), true);
    await speak(s, `delete ${file}`, sessionId);
    assert.equal(existsSync(file), true);
    s.client.close();
});

test("a text turn keeps today's behaviour: full autonomy deletes without asking", async () => {
    const file = join(dataDir, "text-report.txt");
    writeFileSync(file, "report");
    const s = await open();
    await s.client.request({ type: "chat", content: `delete ${file}`, sessionId: `text-${crypto.randomUUID()}` });
    assert.equal(existsSync(file), false);
    s.client.close();
});

test("the spoken confirmation can be turned off", async () => {
    const saved = process.env.JARVIS_VOICE_CONFIRM;
    process.env.JARVIS_VOICE_CONFIRM = "false";
    try {
        const file = join(dataDir, "voice-nogate.txt");
        writeFileSync(file, "x");
        const s = await open();
        await speak(s, `delete ${file}`, `nogate-${crypto.randomUUID()}`);
        assert.equal(existsSync(file), false);
        s.client.close();
    } finally {
        if (saved === undefined) delete process.env.JARVIS_VOICE_CONFIRM; else process.env.JARVIS_VOICE_CONFIRM = saved;
    }
});
