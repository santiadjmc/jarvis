import { MASTER_KEY } from "./serverTestEnv";
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { JarvisClient, type ServerMessage, type ServerMessageType } from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import llmClient from "../ai/LLMClient";
import modelManager from "../ai/ModelManager";
import { ProviderRegistry } from "../ai/providers/registry";
import { loadConfig } from "../config/jarvisConfig";
import { validateConfig } from "../config/schema";
import { closeDb } from "../db/connection";
import voiceRegistry from "../voice/registry";
import { setSherpaLoader } from "../voice/sherpaRuntime";
import type { SttEngine, SttOpenOptions, SttStream } from "../voice/types";

class FakeStt implements SttEngine {
    readonly id = "fakestt";
    readonly label = "Fake STT";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly languages = ["en"];
    readonly encodings = ["pcm_s16le" as const];
    finalText = "hello";
    async status() { return { available: true, reason: "fake" }; }
    open(_options: SttOpenOptions): SttStream {
        return { push: () => {}, finish: async () => this.finalText, abort: () => {} };
    }
}

const stt = new FakeStt();
const requested: string[] = [];
let harnessUrl = "";
let stopServer: () => Promise<void>;

function reply(content: string): Response {
    const events = [{ choices: [{ index: 0, delta: { content } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, "[DONE]"];
    return new Response(events.map(e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const fakeFetch = async (url: string, init: { body?: string }): Promise<any> => {
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-deep" }, { id: "fake-voice" }] }), { status: 200 });
    if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(init.body ?? "{}");
        const messages = body.messages as Array<{ role: string; content?: string }>;
        if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
        requested.push(body.model);
        const user = String([...messages].reverse().find(m => m.role === "user")?.content ?? "");
        if (body.model === "fake-voice" && user.includes("breakvoice")) return new Response("voice model down", { status: 500 });
        return reply(`Answered by ${body.model}.`);
    }
    return new Response(JSON.stringify({}), { status: 404 });
};

function rebuild(): void {
    const base = loadConfig().config;
    const config = validateConfig({
        ...base,
        models: [...base.models, { ref: "fake/fake-voice", capabilities: ["chat", "tools"] }],
        roles: { ...base.roles, voiceFast: "fake/fake-voice" },
    }, "test");
    (llmClient as any).registry = new ProviderRegistry(config, process.env, fakeFetch as any);
    modelManager.loadFromConfig();
}

before(async () => {
    rebuild();
    llmClient.reload = rebuild;
    registerMessageHandlers();
    const server = new Server(0, "127.0.0.1");
    await server.start();
    const address = server.getHttpServer()!.address();
    assert.ok(address && typeof address === "object");
    harnessUrl = `ws://127.0.0.1:${address.port}/ws`;
    stopServer = () => server.stop();
    await voiceRegistry.install({ stt: [stt] });
});

after(async () => {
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

async function speak(s: Awaited<ReturnType<typeof open>>, utterance: string) {
    stt.finalText = utterance;
    const requestId = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId, sampleRate: 16000, encoding: "pcm_s16le", autoSend: true, sessionId: `vf-${crypto.randomUUID()}` });
    s.client.sendAudio(requestId, 0, new Uint8Array(3200));
    s.client.send({ type: "stt_stop", requestId });
    return s.waitFor("stream_end", m => m.requestId === requestId);
}

test("spoken turns use the voiceFast model and text turns keep the fast model", async () => {
    const s = await open();
    requested.length = 0;
    const spoken = await speak(s, "tell me something nice");
    assert.equal(spoken.model, "fake-voice");
    assert.match(spoken.fullResponse, /Answered by fake-voice/);
    const typed = await s.client.request({ type: "chat", content: "tell me something nice", sessionId: `vf-text-${crypto.randomUUID()}` });
    assert.equal(typed.model, "fake-fast");
    s.client.close();
});

test("when the voiceFast model fails before answering, the turn falls back to the fast model", async () => {
    const s = await open();
    requested.length = 0;
    const done = await speak(s, "breakvoice please");
    assert.deepEqual(requested, ["fake-voice", "fake-fast"]);
    assert.equal(done.model, "fake-fast");
    assert.match(done.fullResponse, /Answered by fake-fast/);
    s.client.close();
});
