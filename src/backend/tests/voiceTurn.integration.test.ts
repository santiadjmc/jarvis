import { MASTER_KEY } from "./serverTestEnv";
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { JarvisClient, type AudioFrame, type ConnectedMessage, type ServerMessage, type ServerMessageType } from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";
import llmClient from "../ai/LLMClient";
import modelManager from "../ai/ModelManager";
import conversationManager from "../ai/ConversationManager";
import { ProviderRegistry } from "../ai/providers/registry";
import { loadConfig } from "../config/jarvisConfig";
import { closeDb } from "../db/connection";
import voiceRegistry from "../voice/registry";
import { clearFillerCache } from "../voice/SpeechStreamer";
import { resetFillerRotation } from "../voice/fillers";
import { setSherpaLoader } from "../voice/sherpaRuntime";
import type { SttEngine, SttOpenOptions, SttStream, SynthesisRequest, SynthesisStream, TtsEngine } from "../voice/types";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

class FakeStt implements SttEngine {
    readonly id = "fakestt";
    readonly label = "Fake STT";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly languages = ["en"];
    readonly encodings = ["pcm_s16le" as const];
    finalText = "plain hello";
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
    requests: string[] = [];
    requestLanguages: Array<string | undefined> = [];
    async status() { return { available: true, reason: "fake" }; }
    async voices() { return []; }
    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        this.requests.push(request.text);
        this.requestLanguages.push(request.language);
        const words = request.text.split(/\s+/).length;
        return {
            format: "pcm_s16le",
            sampleRate: 16000,
            chunks: (async function* () {
                if (request.signal.aborted) return;
                yield new Uint8Array(words * 6400).fill(3);
            })(),
        };
    }
}

const stt = new FakeStt();
const tts = new FakeTts();
const systems: string[] = [];
const users: string[] = [];
let llmAborted = 0;
let harnessUrl = "";
let stopServer: () => Promise<void>;

function sentenceStream(parts: string[], gapMs: number, firstDelayMs: number, signal: AbortSignal | undefined): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            let aborted = false;
            signal?.addEventListener("abort", () => {
                aborted = true;
                llmAborted++;
                try { controller.close(); } catch {}
            }, { once: true });
            await sleep(firstDelayMs);
            for (const part of parts) {
                if (aborted) return;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: part } }] })}\n\n`));
                await sleep(gapMs);
            }
            if (aborted) return;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
            controller.close();
        },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const fakeFetch = async (url: string, init: { body?: string; signal?: AbortSignal }): Promise<any> => {
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-deep" }] }), { status: 200 });
    if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(init.body ?? "{}");
        const messages = body.messages as Array<{ role: string; content?: string }>;
        const user = String([...messages].reverse().find(m => m.role === "user")?.content ?? "");
        if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
        users.push(user);
        systems.push(String(messages.find(m => m.role === "system")?.content ?? ""));
        if (user.includes("slowfirst")) return sentenceStream(["Right, so the first thing is simple. ", "Then the second."], 20, 400, init.signal);
        if (user.includes("longtalk")) return sentenceStream(["One two three four. ", "Five six seven eight. ", "Nine ten eleven twelve. ", "Thirteen fourteen fifteen sixteen. ", "Seventeen eighteen nineteen twenty. "], 120, 0, init.signal);
        if (user.includes("shorttalk")) return sentenceStream(["One two three four. ", "Five six seven eight. ", "Nine ten eleven twelve. "], 5, 0, init.signal);
        if (user.includes("askme")) return sentenceStream(["Which lamp do you mean", "? [[AWAIT", "_REPLY]]"], 5, 0, init.signal);
        if (user.includes("pregunta")) return sentenceStream(["¿Cuál prefieres? [[AWAIT_REPLY]]"], 5, 0, init.signal);
        return sentenceStream(["Sure, that is fine. "], 5, 0, init.signal);
    }
    return new Response(JSON.stringify({}), { status: 404 });
};

before(async () => {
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
});

after(async () => {
    setSherpaLoader(null);
    await stopServer?.();
    closeDb();
});

interface Session {
    client: JarvisClient;
    connected: ConnectedMessage;
    frames: ServerMessage[];
    audio: AudioFrame[];
    waitFor<T extends ServerMessageType>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs?: number): Promise<Extract<ServerMessage, { type: T }>>;
    close(): void;
}

async function open(): Promise<Session> {
    const client = new JarvisClient({ url: harnessUrl, apiKey: MASTER_KEY, reconnect: false, requestTimeoutMs: 15000 });
    const frames: ServerMessage[] = [];
    const audio: AudioFrame[] = [];
    const invalid: string[] = [];
    client.on("message", m => { frames.push(m); });
    client.on("audio", f => { audio.push(f); });
    client.on("invalid", i => { invalid.push(`${i.error}: ${i.raw}`); });
    const connected = await client.connect();
    return {
        client,
        connected,
        frames,
        audio,
        waitFor(type, predicate, timeoutMs = 8000) {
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

async function withEnv<T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> {
    const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
        return await fn();
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    }
}

async function reset(): Promise<void> {
    stt.finalText = "plain hello";
    tts.requests = [];
    llmAborted = 0;
    clearFillerCache();
    resetFillerRotation();
    await voiceRegistry.install({ stt: [stt], tts: [tts] });
}

async function speakTurn(s: Session, text: string, options: { latency?: boolean; sessionId?: string } = {}): Promise<string> {
    stt.finalText = text;
    const requestId = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId, sampleRate: 16000, encoding: "pcm_s16le", autoSend: true, speak: true, speech: { format: "pcm_s16le" }, ...(options.latency ? { latency: true } : {}), ...(options.sessionId ? { sessionId: options.sessionId } : {}) });
    s.client.sendAudio(requestId, 0, new Uint8Array(3200));
    s.client.send({ type: "stt_stop", requestId });
    return requestId;
}

test("a spoken turn gets the spoken-mode persona and a text turn does not", async () => {
    await reset();
    const s = await open();
    const sid = `text-${crypto.randomUUID()}`;
    await s.client.request({ type: "chat", content: "plain question about the weather", sessionId: sid });
    const textSystem = systems.at(-1)!;
    assert.match(textSystem, /^You are Jarvis/);
    assert.doesNotMatch(textSystem, /hear your reply aloud/);
    assert.equal(tts.requests.length, 0);
    assert.equal(s.frames.some(f => f.type === "tts_start"), false);

    const requestId = await speakTurn(s, "plain hello there", { sessionId: `spoken-${crypto.randomUUID()}` });
    await s.waitFor("tts_end", m => m.requestId === requestId);
    const spokenSystem = systems.at(-1)!;
    assert.match(spokenSystem, /hear your reply aloud, not read it/);
    assert.match(spokenSystem, /"Checking your calendar, sir\."/);
    assert.match(spokenSystem, /ask one short yes-or-no question out loud/);
    s.close();
});

test("a spoken turn in Spanish gets señor in its spoken instructions", async () => {
    await reset();
    const s = await open();
    const requestId = await speakTurn(s, "hola, ¿puedes decirme qué tal estás hoy?", { sessionId: `es-${crypto.randomUUID()}` });
    await s.waitFor("tts_end", m => m.requestId === requestId);
    assert.match(systems.at(-1)!, /"Revisando tu agenda, señor\."/);
    s.close();
});

test("a chat message that names its language gets a per-turn reply hint with the matching honorific", async () => {
    await reset();
    const s = await open();
    await s.client.request({ type: "chat", content: "ok", language: "es", sessionId: `hint-es-${crypto.randomUUID()}` });
    assert.match(systems.at(-1)!, /Reply in Spanish \(neutral Latin American\)\. Address the owner as "señor"\./);
    await s.client.request({ type: "chat", content: "ok", language: "en-GB", sessionId: `hint-en-${crypto.randomUUID()}` });
    assert.match(systems.at(-1)!, /Reply in English\. Address the owner as "sir"\./);
    assert.doesNotMatch(systems.at(-1)!, /neutral Latin American/);
    await s.client.request({ type: "chat", content: "ok", language: "fr", sessionId: `hint-fr-${crypto.randomUUID()}` });
    assert.doesNotMatch(systems.at(-1)!, /Reply in (English|Spanish)/);
    await s.client.request({ type: "chat", content: "hola, ¿puedes ayudarme?", sessionId: `hint-none-${crypto.randomUUID()}` });
    assert.doesNotMatch(systems.at(-1)!, /Reply in (English|Spanish)/);
    s.close();
});

test("the language of a spoken chat turn picks the reply voice language and the spoken honorific", async () => {
    await reset();
    const s = await open();
    tts.requestLanguages.length = 0;
    const requestId = crypto.randomUUID();
    s.client.send({ type: "chat", id: requestId, content: "ok", language: "es", sessionId: `speak-es-${crypto.randomUUID()}`, voice: true, speak: true, speech: { format: "pcm_s16le" } } as any);
    await s.waitFor("tts_end", m => m.requestId === requestId);
    assert.ok(tts.requestLanguages.length > 0);
    assert.ok(tts.requestLanguages.every(language => language === "es"));
    assert.match(systems.at(-1)!, /"Revisando tu agenda, señor\."/);
    assert.match(systems.at(-1)!, /Reply in Spanish/);
    s.close();
});

test("latency is reported end to end for clients that ask: STT final, first token, first audio", async () => {
    await reset();
    const s = await open();
    const requestId = await speakTurn(s, "plain hello", { latency: true, sessionId: `lat-${crypto.randomUUID()}` });
    const latency = await s.waitFor("latency", m => m.requestId === requestId);
    assert.equal(typeof latency.sttFinalMs, "number");
    assert.equal(typeof latency.firstTokenMs, "number");
    assert.equal(typeof latency.contentAudioMs, "number");
    assert.ok(latency.contentAudioMs! >= latency.firstTokenMs!);
    assert.ok(latency.firstTokenMs! >= latency.sttFinalMs!);
    assert.equal(latency.engine, "faketts");
    assert.equal(latency.model, "fake-fast");
    const quiet = await speakTurn(s, "plain hello again", { sessionId: `lat-${crypto.randomUUID()}` });
    await s.waitFor("tts_end", m => m.requestId === quiet);
    assert.equal(s.frames.filter(f => f.type === "latency").length, 1);
    s.close();
});

test("a slow first token earns one in-character filler before the answer, and never in a text chat", async () => {
    await withEnv({ JARVIS_VOICE_FILLER_MS: "80" }, async () => {
        await reset();
        const s = await open();
        const requestId = await speakTurn(s, "slowfirst please", { latency: true, sessionId: `slow-${crypto.randomUUID()}` });
        await s.waitFor("tts_end", m => m.requestId === requestId);
        assert.match(tts.requests[0], /^(One moment|Right away|Let me see), sir\.$/);
        assert.equal(tts.requests.filter(t => /, sir\.$/.test(t)).length, 1);
        assert.ok(tts.requests.some(t => t.startsWith("Right, so the first thing is simple")));
        const latency = await s.waitFor("latency", m => m.requestId === requestId);
        assert.equal(latency.filler, true);
        assert.ok(latency.firstAudioMs! < latency.contentAudioMs!, JSON.stringify(latency));

        const before = tts.requests.length;
        await s.client.request({ type: "chat", content: "slowfirst please", sessionId: `slowtext-${crypto.randomUUID()}` });
        assert.equal(tts.requests.length, before);

        tts.requests = [];
        const fast = await speakTurn(s, "plain and quick", { sessionId: `fast-${crypto.randomUUID()}` });
        await s.waitFor("tts_end", m => m.requestId === fast);
        assert.equal(tts.requests.some(t => /, sir\.$/.test(t)), false);
        s.close();
    });
});

test("a barge-in stops the model and the voice, reports what was heard and trims the history to it", async () => {
    await reset();
    const s = await open();
    const sessionId = `barge-${crypto.randomUUID()}`;
    const requestId = crypto.randomUUID();
    s.client.send({ type: "chat", id: requestId, content: "longtalk now", sessionId, voice: true, speak: true, speech: { format: "pcm_s16le" } } as any);
    await s.waitFor("tts_start", m => m.requestId === requestId);
    await sleep(350);
    s.client.send({ type: "barge_in", requestId, playedMs: 1000 });
    const end = await s.waitFor("tts_end", m => m.requestId === requestId);
    assert.equal(end.cancelled, true);
    assert.equal(end.spokenText, "One two three four. Five");
    await sleep(60);
    assert.ok(llmAborted >= 1, "the model request was cancelled");
    const conversation = conversationManager.getBySession(sessionId, undefined as any) ?? [...(conversationManager as any).conversations.values()].find((c: any) => c.sessionId === sessionId);
    const last = conversation.messages[conversation.messages.length - 1];
    assert.equal(last.role, "assistant");
    assert.equal(last.content, "One two three four. Five");
    const stats = (conversationManager as any).conversations.get(conversation.id);
    assert.equal(stats.messages.filter((m: any) => m.role === "assistant").length, 1);
    s.close();
});

test("a barge-in after the reply finished generating trims the stored reply to what was played", async () => {
    await reset();
    const s = await open();
    const sessionId = `late-${crypto.randomUUID()}`;
    const requestId = crypto.randomUUID();
    s.client.send({ type: "chat", id: requestId, content: "shorttalk now", sessionId, voice: true, speak: true, speech: { format: "pcm_s16le" } } as any);
    await s.waitFor("stream_end", m => m.requestId === requestId);
    await s.waitFor("tts_end", m => m.requestId === requestId);
    const conversation = [...(conversationManager as any).conversations.values()].find((c: any) => c.sessionId === sessionId);
    assert.equal(conversation.messages.at(-1).content.trim(), "One two three four. Five six seven eight. Nine ten eleven twelve.");
    s.client.send({ type: "barge_in", requestId, playedMs: 1500 });
    await sleep(100);
    assert.equal(conversation.messages.at(-1).content, "One two three four. Five six seven");
    s.client.send({ type: "barge_in", requestId, playedMs: 0 });
    await sleep(100);
    assert.equal(conversation.messages.at(-1).role, "user");
    s.close();
});

test("another connection cannot barge in on someone else's turn", async () => {
    await reset();
    const owner = await open();
    const other = await open();
    const requestId = crypto.randomUUID();
    owner.client.send({ type: "chat", id: requestId, content: "longtalk now", sessionId: `own-${crypto.randomUUID()}`, voice: true, speak: true, speech: { format: "pcm_s16le" } } as any);
    await owner.waitFor("tts_start", m => m.requestId === requestId);
    other.client.send({ type: "barge_in", requestId });
    await sleep(200);
    assert.equal(llmAborted, 0);
    assert.equal(owner.frames.some(f => f.type === "tts_end" && f.cancelled), false);
    owner.client.send({ type: "barge_in", requestId });
    await owner.waitFor("tts_end", m => m.requestId === requestId && m.cancelled === true);
    owner.close();
    other.close();
});

test("a spoken reply that needs an answer ends with the hidden marker stripped from stream, speech and history", async () => {
    await reset();
    const s = await open();
    const sessionId = `ask-${crypto.randomUUID()}`;
    const requestId = crypto.randomUUID();
    s.client.send({ type: "chat", id: requestId, content: "askme now", sessionId, voice: true, speak: true, speech: { format: "pcm_s16le" } } as any);
    const end = await s.waitFor("stream_end", m => m.requestId === requestId);
    await s.waitFor("tts_end", m => m.requestId === requestId);
    assert.equal(end.expectsReply, true);
    assert.equal(end.fullResponse, "Which lamp do you mean? ");
    const streamed = s.frames.filter(f => f.type === "token" && f.requestId === requestId).map(f => (f as any).content).join("");
    assert.equal(streamed, "Which lamp do you mean? ");
    assert.ok(tts.requests.length > 0);
    assert.ok(tts.requests.every(r => !r.includes("AWAIT") && !r.includes("[[")));
    const conversation = [...(conversationManager as any).conversations.values()].find((c: any) => c.sessionId === sessionId);
    assert.equal(conversation.messages.at(-1).content.includes("AWAIT"), false);
    assert.match(systems.at(-1)!, /\[\[AWAIT_REPLY\]\]/);
    s.close();
});

test("the flag also works in Spanish and is false for a plain spoken reply", async () => {
    await reset();
    const s = await open();
    const spanish = crypto.randomUUID();
    s.client.send({ type: "chat", id: spanish, content: "pregunta ahora", sessionId: `es-${crypto.randomUUID()}`, voice: true, speak: true, speech: { format: "pcm_s16le" } } as any);
    const es = await s.waitFor("stream_end", m => m.requestId === spanish);
    assert.equal(es.expectsReply, true);
    assert.equal(es.fullResponse.includes("AWAIT"), false);
    const plain = crypto.randomUUID();
    s.client.send({ type: "chat", id: plain, content: "hello there", sessionId: `plain-${crypto.randomUUID()}`, voice: true, speak: true, speech: { format: "pcm_s16le" } } as any);
    const end = await s.waitFor("stream_end", m => m.requestId === plain);
    assert.equal(end.expectsReply, false);
    s.close();
});

test("a typed reply carries no flag", async () => {
    await reset();
    const s = await open();
    const requestId = crypto.randomUUID();
    s.client.send({ type: "chat", id: requestId, content: "hello typed", sessionId: `typed-${crypto.randomUUID()}` } as any);
    const end = await s.waitFor("stream_end", m => m.requestId === requestId);
    assert.equal(end.expectsReply, undefined);
    s.close();
});
