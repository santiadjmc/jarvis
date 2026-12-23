import { MASTER_KEY } from "./serverTestEnv";
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
    JarvisClient,
    ServerError,
    fetchVoiceCapabilities,
    requestTts,
    startStt,
    type AudioFrame,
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
import { closeDb } from "../db/connection";
import { testKey } from "./authHelpers";
import voiceRegistry from "../voice/registry";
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
    opened: SttOpenOptions[] = [];
    pushed: number[] = [];
    aborted = 0;
    async status() { return { available: true, reason: "fake" }; }
    async models() { return [{ id: "fake-offline", languages: ["*"], streaming: false, partials: false, default: true }]; }
    open(options: SttOpenOptions): SttStream {
        this.opened.push(options);
        let total = 0;
        return {
            push: (chunk) => {
                this.pushed.push(chunk.length);
                total += chunk.length;
                options.onPartial(`heard ${total}`);
            },
            finish: async () => this.finalText,
            abort: () => { this.aborted++; },
        };
    }
}

class FakeTts implements TtsEngine {
    readonly id = "faketts";
    readonly label = "Fake TTS";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly languages = ["en"];
    readonly formats = ["pcm_s16le" as const, "mp3" as const];
    chunkCount = 1;
    chunkDelayMs = 0;
    cleanedUp = 0;
    failNext = false;
    requests: SynthesisRequest[] = [];
    async status() { return { available: true, reason: "fake" }; }
    async voices() { return [{ id: "v1", name: "Voice One", language: "en" }, { id: "v-es", name: "Voz Uno", language: "es" }, { id: "v-es2", name: "Voz Dos", language: "es" }]; }
    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        this.requests.push(request);
        if (this.failNext) {
            this.failNext = false;
            throw new Error("engine exploded");
        }
        const self = this;
        return {
            format: request.format,
            sampleRate: request.sampleRate ?? 16000,
            voice: request.voice ?? "v1",
            chunks: (async function* () {
                try {
                    for (let i = 0; i < self.chunkCount; i++) {
                        if (request.signal.aborted) return;
                        if (self.chunkDelayMs) await sleep(self.chunkDelayMs);
                        yield Buffer.from(self.chunkCount === 1 ? request.text : `${request.text}#${i}`);
                    }
                } finally {
                    self.cleanedUp++;
                }
            })(),
        };
    }
}

const stt = new FakeStt();
const tts = new FakeTts();
const llmUsers: string[] = [];
let harnessUrl = "";
let stopServer: () => Promise<void>;

function sse(events: unknown[]): Response {
    const body = events.map(e => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function sentenceStream(parts: string[], gapMs: number): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
            for (const part of parts) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: part } }] })}\n\n`));
                await sleep(gapMs);
            }
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`));
            controller.close();
        },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const fakeFetch = async (url: string, init: { body?: string }): Promise<any> => {
    if (url.endsWith("/models")) {
        return new Response(JSON.stringify({ data: [{ id: "fake-fast" }, { id: "fake-deep" }] }), { status: 200 });
    }
    if (url.endsWith("/chat/completions")) {
        const body = JSON.parse(init.body ?? "{}");
        const messages = body.messages as Array<{ role: string; content?: string }>;
        const user = String([...messages].reverse().find(m => m.role === "user")?.content ?? "");
        if (!body.stream) return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
        llmUsers.push(user);
        if (user.includes("espanol")) return sentenceStream(["Hola, ¿cómo estás hoy? ", "Me alegra verte, tengo una idea para ti."], 40);
        if (user.includes("english")) return sentenceStream(["Sure, I can help you with that. ", "It is done and you can go."], 40);
        if (user.includes("sentences")) return sentenceStream(["First sentence. ", "Second one! ", "Third bit"], 60);
        const parts = ["Plain reply"];
        return sse([
            ...parts.map(p => ({ choices: [{ index: 0, delta: { content: p } }] })),
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
            "[DONE]",
        ]);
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

type Event = { kind: "message"; message: ServerMessage } | { kind: "audio"; frame: AudioFrame };

interface Session {
    client: JarvisClient;
    connected: ConnectedMessage;
    frames: ServerMessage[];
    audio: AudioFrame[];
    events: Event[];
    waitFor<T extends ServerMessageType>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs?: number): Promise<Extract<ServerMessage, { type: T }>>;
    close(): void;
}

async function open(apiKey: string = MASTER_KEY): Promise<Session> {
    const client = new JarvisClient({ url: harnessUrl, apiKey, reconnect: false, requestTimeoutMs: 15000 });
    const frames: ServerMessage[] = [];
    const audio: AudioFrame[] = [];
    const events: Event[] = [];
    const invalid: string[] = [];
    client.on("message", m => { frames.push(m); events.push({ kind: "message", message: m }); });
    client.on("audio", f => { audio.push(f); events.push({ kind: "audio", frame: f }); });
    client.on("invalid", i => { invalid.push(`${i.error}: ${i.raw}`); });
    const connected = await client.connect();
    return {
        client,
        connected,
        frames,
        audio,
        events,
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

async function until(condition: () => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!condition()) {
        if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
        await sleep(10);
    }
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

async function installFakes(): Promise<void> {
    stt.finalText = "plain hello";
    stt.opened = [];
    stt.pushed = [];
    stt.aborted = 0;
    tts.chunkCount = 1;
    tts.chunkDelayMs = 0;
    tts.cleanedUp = 0;
    tts.requests = [];
    await voiceRegistry.install({ stt: [stt], tts: [tts] });
}

const pcm = (bytes: number) => new Uint8Array(bytes).fill(1);
const text = (frame: AudioFrame) => Buffer.from(frame.payload).toString();

test("without any engine the server does not advertise voice and capabilities say so", async () => {
    setSherpaLoader(() => null);
    voiceRegistry.reload({} as NodeJS.ProcessEnv);
    await voiceRegistry.refresh(true);
    const s = await open();
    assert.equal(s.connected.features.includes("voice"), false);
    const caps = await fetchVoiceCapabilities(s.client);
    assert.equal(caps.stt?.enabled, false);
    assert.equal(caps.tts?.enabled, false);
    assert.equal(caps.stt?.default, null);
    assert.ok(caps.stt!.engines.every(e => !e.available));
    const sid = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId: sid, sampleRate: 16000, encoding: "pcm_s16le" });
    const err = await s.waitFor("error", e => e.requestId === sid);
    assert.equal(err.code, "STT_UNAVAILABLE");
    const tid = crypto.randomUUID();
    s.client.send({ type: "tts_request", requestId: tid, text: "Hello.", format: "pcm_s16le" });
    const terr = await s.waitFor("error", e => e.requestId === tid);
    assert.equal(terr.code, "TTS_UNAVAILABLE");
    s.close();
});

test("voice_capabilities reflects the configured engines, local versus cloud, and advertises the voice feature", async () => {
    voiceRegistry.reload({
        STT_ENABLED: "true",
        STT_ENGINE: "deepgram",
        STT_DEEPGRAM_API_KEY: "dg-test",
        STT_OPENAI_BASE_URL: "https://api.example.test/v1",
        TTS_ENABLED: "true",
        TTS_ENGINE: "openai",
        TTS_OPENAI_BASE_URL: "https://api.example.test/v1",
        TTS_OPENAI_API_KEY: "sk-test",
        TTS_OPENAI_VOICE: "nova",
        TTS_OPENAI_MODEL: "kokoro",
        JARVIS_DATA_DIR: process.env.JARVIS_DATA_DIR!,
    } as NodeJS.ProcessEnv);
    await voiceRegistry.refresh(true);
    const s = await open();
    assert.ok(s.connected.features.includes("voice"));
    const caps = await fetchVoiceCapabilities(s.client);
    assert.equal(caps.stt!.default, "deepgram");
    const byId = Object.fromEntries(caps.stt!.engines.map(e => [e.id, e]));
    assert.deepEqual([byId.deepgram.available, byId.deepgram.kind, byId.deepgram.streaming], [true, "cloud", true]);
    assert.deepEqual([byId.openai.available, byId.openai.kind], [false, "cloud"]);
    assert.match(byId.openai.reason, /STT_OPENAI_API_KEY/);
    assert.equal(byId.sherpa.kind, "local");
    assert.equal(byId.whispercpp.available, false);
    assert.equal(caps.tts!.default, "openai");
    const tts = Object.fromEntries(caps.tts!.engines.map(e => [e.id, e]));
    assert.equal(tts.openai.available, true);
    assert.deepEqual(tts.openai.voices, [{ id: "nova", name: "nova" }]);
    assert.deepEqual(tts.openai.formats, ["pcm_s16le", "mp3", "opus"]);
    assert.equal(tts.elevenlabs.available, false);
    assert.equal(tts.piper.kind, "local");
    assert.deepEqual([caps.limits.audioFrameVersion, caps.limits.audioHeaderBytes, caps.limits.maxUtteranceSeconds], [1, 21, 60]);
    s.close();
});

test("stt: partials and a final stream back over a real socket, with the duration taken from the audio", async () => {
    await installFakes();
    const s = await open();
    assert.ok(s.connected.features.includes("voice"));
    const partials: string[] = [];
    const session = startStt(s.client, { sampleRate: 16000, encoding: "pcm_s16le", language: "en", onPartial: (t) => partials.push(t) });
    session.write(pcm(3200));
    session.write(pcm(3200));
    session.write(pcm(3200));
    await until(() => partials.length === 3);
    assert.deepEqual(partials, ["heard 3200", "heard 6400", "heard 9600"]);
    const final = await session.stop();
    assert.equal(final.requestId, session.requestId);
    assert.equal(final.text, "plain hello");
    assert.equal(final.durationMs, 300);
    assert.equal(final.engine, "fakestt");
    assert.equal(final.sent, undefined);
    assert.equal(stt.opened[0].language, "en");
    const caps = await fetchVoiceCapabilities(s.client);
    assert.deepEqual(caps.stt!.engines[0].models, [{ id: "fake-offline", languages: ["*"], streaming: false, partials: false, default: true }]);
    assert.deepEqual(caps.tts!.engines[0].languages, ["en", "es"]);
    assert.equal(stt.opened[0].sampleRate, 16000);
    assert.deepEqual(stt.pushed, [3200, 3200, 3200]);
    s.close();
});

test("stt autoSend submits the final text as a chat turn on that session, linked to the request id", async () => {
    await installFakes();
    const s = await open();
    llmUsers.length = 0;
    const session = startStt(s.client, { sampleRate: 16000, encoding: "pcm_s16le", autoSend: true, sessionId: "voice-session-1" });
    session.write(pcm(1600));
    const final = await session.stop();
    assert.equal(final.sent, true);
    const end = await s.waitFor("stream_end", e => e.requestId === session.requestId);
    assert.equal(end.fullResponse, "Plain reply");
    const tokens = s.frames.filter(f => f.type === "token" && f.requestId === session.requestId);
    assert.ok(tokens.length > 0);
    assert.deepEqual(llmUsers, ["plain hello"]);
    s.close();
});

test("stt autoSend with an empty transcript sends no chat turn", async () => {
    await installFakes();
    stt.finalText = "   ";
    const s = await open();
    llmUsers.length = 0;
    const session = startStt(s.client, { sampleRate: 16000, encoding: "pcm_s16le", autoSend: true });
    session.write(pcm(640));
    const final = await session.stop();
    assert.equal(final.text, "");
    assert.equal(final.sent, false);
    await sleep(150);
    assert.deepEqual(llmUsers, []);
    assert.equal(s.frames.some(f => f.type === "token" || f.type === "stream_end"), false);
    s.close();
});

test("stt autoSend with speak streams the assistant reply back as audio linked to the same request id", async () => {
    await installFakes();
    const s = await open();
    const session = startStt(s.client, { sampleRate: 16000, encoding: "pcm_s16le", autoSend: true, speak: true, speech: { format: "pcm_s16le", sampleRate: 22050 } });
    session.write(pcm(640));
    await session.stop();
    const end = await s.waitFor("tts_end", e => e.requestId === session.requestId);
    assert.equal(end.cancelled, undefined);
    const start = await s.waitFor("tts_start", e => e.requestId === session.requestId);
    assert.deepEqual([start.format, start.sampleRate, start.engine], ["pcm_s16le", 22050, "faketts"]);
    assert.deepEqual(s.audio.filter(f => f.requestId === session.requestId).map(text), ["Plain reply"]);
    s.close();
});

test("stt caps: too long, idle timeout, unsupported encoding, unknown engine, out-of-order frames and duplicate ids", async () => {
    await installFakes();
    const s = await open();

    await withEnv({ STT_MAX_SECONDS: "1" }, async () => {
        const id = crypto.randomUUID();
        s.client.send({ type: "stt_start", requestId: id, sampleRate: 8000, encoding: "pcm_s16le" });
        for (let i = 0; i < 5; i++) s.client.sendAudio(id, i, pcm(4000));
        const err = await s.waitFor("error", e => e.requestId === id);
        assert.equal(err.code, "AUDIO_TOO_LONG");
        assert.match(err.message, /at most 1 seconds/);
    });

    await withEnv({ STT_IDLE_TIMEOUT_MS: "150" }, async () => {
        const id = crypto.randomUUID();
        s.client.send({ type: "stt_start", requestId: id, sampleRate: 16000, encoding: "pcm_s16le" });
        s.client.sendAudio(id, 0, pcm(640));
        const err = await s.waitFor("error", e => e.requestId === id);
        assert.equal(err.code, "STT_FAILED");
        assert.match(err.message, /No audio received/);
        s.client.send({ type: "stt_stop", requestId: id });
        const after = await s.waitFor("error", e => e.requestId === id && /No active speech request/.test(e.message));
        assert.equal(after.code, "STT_FAILED");
    });

    const opus = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId: opus, sampleRate: 48000, encoding: "opus" });
    assert.equal((await s.waitFor("error", e => e.requestId === opus)).code, "AUDIO_FORMAT_UNSUPPORTED");

    const unknown = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId: unknown, sampleRate: 16000, encoding: "pcm_s16le", engine: "nope" });
    assert.equal((await s.waitFor("error", e => e.requestId === unknown)).code, "STT_UNAVAILABLE");

    const order = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId: order, sampleRate: 16000, encoding: "pcm_s16le" });
    s.client.sendAudio(order, 0, pcm(320));
    s.client.sendAudio(order, 2, pcm(320));
    const orderErr = await s.waitFor("error", e => e.requestId === order);
    assert.equal(orderErr.code, "STT_FAILED");
    assert.match(orderErr.message, /expected 1, got 2/);

    const dup = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId: dup, sampleRate: 16000, encoding: "pcm_s16le" });
    s.client.send({ type: "stt_start", requestId: dup, sampleRate: 16000, encoding: "pcm_s16le" });
    assert.equal((await s.waitFor("error", e => e.requestId === dup)).code, "DUPLICATE_REQUEST");
    s.client.send({ type: "stt_cancel", requestId: dup });
    s.close();
});

test("stt_cancel discards the request: later frames are ignored and no final arrives", async () => {
    await installFakes();
    const s = await open();
    const session = startStt(s.client, { sampleRate: 16000, encoding: "pcm_s16le" });
    session.write(pcm(640));
    await until(() => stt.pushed.length === 1);
    session.cancel();
    await until(() => stt.aborted === 1);
    s.client.sendAudio(session.requestId, 1, pcm(640));
    await sleep(120);
    assert.equal(s.frames.some(f => f.type === "stt_final" || (f.type === "error" && f.requestId === session.requestId)), false);
    assert.equal(stt.pushed.length, 1);
    s.close();
});

test("audio frames bypass the message rate bucket but are limited by their own frame budget", async () => {
    await installFakes();
    await withEnv({ JARVIS_WS_RATE_PER_SEC: "2", JARVIS_WS_RATE_BURST: "2" }, async () => {
        const s = await open();
        const session = startStt(s.client, { sampleRate: 16000, encoding: "pcm_s16le" });
        for (let i = 0; i < 120; i++) session.write(pcm(320));
        const final = await session.stop();
        assert.equal(final.text, "plain hello");
        assert.equal(stt.pushed.length, 120);
        assert.equal(s.frames.some(f => f.type === "error" && f.code === "RATE_LIMITED"), false);
        s.close();
    });

    await withEnv({ JARVIS_WS_AUDIO_FRAMES_PER_SEC: "5", JARVIS_WS_AUDIO_FRAME_BURST: "5" }, async () => {
        const s = await open();
        const id = crypto.randomUUID();
        s.client.send({ type: "stt_start", requestId: id, sampleRate: 16000, encoding: "pcm_s16le" });
        for (let i = 0; i < 9; i++) s.client.sendAudio(id, i, pcm(64));
        const err = await s.waitFor("error", e => e.requestId === id && e.code === "RATE_LIMITED");
        assert.match(err.message, /Audio is arriving faster/);
        s.client.send({ type: "stt_stop", requestId: id });
        const gone = await s.waitFor("error", e => e.requestId === id && /No active speech request/.test(e.message));
        assert.equal(gone.code, "STT_FAILED");
        s.close();
    });

    await withEnv({ STT_MAX_BYTES_PER_SEC: "1000" }, async () => {
        const s = await open();
        const id = crypto.randomUUID();
        s.client.send({ type: "stt_start", requestId: id, sampleRate: 8000, encoding: "pcm_s16le" });
        for (let i = 0; i < 4; i++) s.client.sendAudio(id, i, pcm(800));
        const err = await s.waitFor("error", e => e.requestId === id && e.code === "RATE_LIMITED");
        assert.ok(err);
        s.close();
    });
});

test("binary frames that are malformed or for unknown requests are handled without disturbing the connection", async () => {
    await installFakes();
    const s = await open();
    const socket: any = (s.client as any).socket;
    socket.send(Buffer.from("short"));
    const short = await s.waitFor("error", e => e.code === "INVALID_BINARY");
    assert.match(short.message, /shorter than the 21-byte header/);
    const bad = Buffer.alloc(30);
    bad[0] = 9;
    socket.send(bad);
    await s.waitFor("error", e => e.code === "INVALID_BINARY" && /version 9/.test(e.message));
    const before = s.frames.length;
    s.client.sendAudio(crypto.randomUUID(), 0, pcm(100));
    await sleep(100);
    assert.equal(s.frames.length, before);
    const pong = await s.client.request({ type: "ping" });
    assert.equal(pong.type, "pong");
    s.close();
});

test("the old voice client message is gone from the protocol", async () => {
    const s = await open();
    const socket: any = (s.client as any).socket;
    const id = crypto.randomUUID();
    socket.send(JSON.stringify({ type: "voice", id, timestamp: Date.now() }));
    const err = await s.waitFor("error", e => e.requestId === id);
    assert.equal(err.code, "VALIDATION_ERROR");
    s.close();
});

test("tts_request streams framed audio then tts_end, in order, with the negotiated format", async () => {
    await installFakes();
    tts.chunkCount = 5;
    const s = await open();
    const frames: AudioFrame[] = [];
    let started: { format: string; sampleRate: number; voice?: string } | null = null;
    const playback = requestTts(s.client, { text: "Good evening.", format: "pcm_s16le", sampleRate: 24000, voice: "v1", onStart: (m) => { started = m; }, onAudio: (f) => frames.push(f) });
    const end = await playback.done;
    assert.equal(end.requestId, playback.requestId);
    assert.equal(end.cancelled, undefined);
    assert.deepEqual(started, { type: "tts_start", id: (started as any).id, requestId: playback.requestId, format: "pcm_s16le", sampleRate: 24000, engine: "faketts", voice: "v1" });
    assert.deepEqual(frames.map(f => f.seq), [0, 1, 2, 3, 4]);
    assert.deepEqual(frames.map(text), Array.from({ length: 5 }, (_, i) => `Good evening.#${i}`));
    assert.ok(frames.every(f => f.requestId === playback.requestId && f.version === 1));
    assert.deepEqual([tts.requests[0].voice, tts.requests[0].sampleRate], ["v1", 24000]);
    s.close();
});

test("tts_cancel stops synthesis mid-stream and closes the stream with tts_end cancelled", async () => {
    await installFakes();
    tts.chunkCount = 400;
    tts.chunkDelayMs = 10;
    const s = await open();
    const playback = requestTts(s.client, { text: "A long answer.", format: "pcm_s16le" });
    await until(() => s.audio.length >= 3);
    playback.cancel();
    const end = await playback.done;
    assert.equal(end.cancelled, true);
    const received = s.audio.length;
    assert.ok(received < 400);
    await sleep(150);
    assert.equal(s.audio.length, received);
    await until(() => tts.cleanedUp === 1);
    s.close();
});

test("tts_request validates format, engine, duplicates and reports an engine failure with the request id", async () => {
    await installFakes();
    const s = await open();
    const opus = crypto.randomUUID();
    s.client.send({ type: "tts_request", requestId: opus, text: "Hello.", format: "opus" });
    assert.equal((await s.waitFor("error", e => e.requestId === opus)).code, "AUDIO_FORMAT_UNSUPPORTED");
    const unknown = crypto.randomUUID();
    s.client.send({ type: "tts_request", requestId: unknown, text: "Hello.", format: "pcm_s16le", engine: "nope" });
    assert.equal((await s.waitFor("error", e => e.requestId === unknown)).code, "TTS_UNAVAILABLE");
    tts.failNext = true;
    const failing = requestTts(s.client, { text: "Hello.", format: "pcm_s16le" });
    await assert.rejects(failing.done, (err: unknown) => err instanceof ServerError && err.code === "VOICE_ERROR" && err.requestId === failing.requestId && !/exploded/.test(err.message));
    const mp3 = requestTts(s.client, { text: "Hello.", format: "mp3" });
    assert.equal((await mp3.done).requestId, mp3.requestId);
    assert.equal(tts.requests[tts.requests.length - 1].format, "mp3");
    s.close();
});

test("chat speak streams each sentence as audio while tokens are still arriving", async () => {
    await installFakes();
    const s = await open();
    const id = crypto.randomUUID();
    const end = await s.client.request({ type: "chat", id, content: "sentences please", speak: true, speech: { format: "pcm_s16le" } });
    assert.equal(end.fullResponse, "First sentence. Second one! Third bit");
    await s.waitFor("tts_end", e => e.requestId === id);
    const audioText = s.audio.filter(f => f.requestId === id).map(text);
    assert.deepEqual(audioText, ["First sentence.", "Second one!", "Third bit"]);
    assert.deepEqual(s.audio.map(f => f.seq), [0, 1, 2]);
    const indexOf = (predicate: (e: Event) => boolean) => s.events.findIndex(predicate);
    const token = (content: string) => indexOf(e => e.kind === "message" && e.message.type === "token" && e.message.content === content);
    const audio = (t: string) => indexOf(e => e.kind === "audio" && text(e.frame) === t);
    const start = indexOf(e => e.kind === "message" && e.message.type === "tts_start");
    const ttsEnd = indexOf(e => e.kind === "message" && e.message.type === "tts_end");
    const streamEnd = indexOf(e => e.kind === "message" && e.message.type === "stream_end");
    assert.ok(token("First sentence. ") >= 0);
    assert.ok(start > token("First sentence. "));
    assert.ok(start < audio("First sentence."));
    assert.ok(audio("First sentence.") < token("Second one! "));
    assert.ok(token("Second one! ") < audio("Second one!"));
    assert.ok(audio("Second one!") < token("Third bit"));
    assert.ok(audio("Third bit") < ttsEnd);
    assert.ok(streamEnd < ttsEnd);
    s.close();
});

test("language routing: the STT language is normalized with an environment default, and speech picks a voice that matches the language", async () => {
    await installFakes();
    const s = await open();
    const send = async (language: string | undefined) => {
        const session = startStt(s.client, { sampleRate: 16000, encoding: "pcm_s16le", ...(language ? { language } : {}) });
        session.write(pcm(320));
        await session.stop();
    };
    await send("es-MX");
    await send("auto");
    await send(undefined);
    await withEnv({ STT_LANGUAGE: "es" }, () => send(undefined));
    await withEnv({ STT_LANGUAGE: "es" }, () => send("en"));
    assert.deepEqual(stt.opened.map(o => o.language), ["es", undefined, undefined, "es", "en"]);

    const spanish = requestTts(s.client, { text: "Hola, ¿cómo estás? Me alegra verte, tengo una idea.", format: "pcm_s16le" });
    await spanish.done;
    const english = requestTts(s.client, { text: "Sure, I can help you with that. It is done.", format: "pcm_s16le" });
    await english.done;
    const forced = requestTts(s.client, { text: "Sure, I can help you with that.", format: "pcm_s16le", language: "es" });
    await forced.done;
    const explicit = requestTts(s.client, { text: "Hola, ¿cómo estás?", format: "pcm_s16le", voice: "v1" });
    await explicit.done;
    const neutral = requestTts(s.client, { text: "12345", format: "pcm_s16le" });
    await neutral.done;
    assert.deepEqual(tts.requests.map(r => [r.voice, r.language]), [["v-es", "es"], ["v1", "en"], ["v-es", "es"], ["v1", "es"], [undefined, undefined]]);
    await withEnv({ TTS_VOICE_ES: "v-es2" }, async () => {
        const overridden = requestTts(s.client, { text: "Hola, ¿cómo estás?", format: "pcm_s16le" });
        await overridden.done;
    });
    assert.equal(tts.requests[tts.requests.length - 1].voice, "v-es2");
    s.close();
});

test("chat speak reads a Spanish reply with the Spanish voice and an English reply with the English one", async () => {
    await installFakes();
    const s = await open();
    const es = crypto.randomUUID();
    await s.client.request({ type: "chat", id: es, content: "responde en espanol", speak: true });
    await s.waitFor("tts_end", e => e.requestId === es);
    const spanishVoices = tts.requests.map(r => r.voice);
    assert.ok(spanishVoices.length >= 1 && spanishVoices.every(v => v === "v-es"), `got ${spanishVoices.join(",")}`);
    tts.requests = [];
    const en = crypto.randomUUID();
    await s.client.request({ type: "chat", id: en, content: "answer in english", speak: true });
    await s.waitFor("tts_end", e => e.requestId === en);
    assert.ok(tts.requests.length >= 1 && tts.requests.every(r => r.voice === "v1"));
    tts.requests = [];
    const forced = crypto.randomUUID();
    await s.client.request({ type: "chat", id: forced, content: "answer in english again", speak: true, speech: { language: "es" } });
    await s.waitFor("tts_end", e => e.requestId === forced);
    assert.ok(tts.requests.every(r => r.voice === "v-es"));
    tts.requests = [];
    const chosen = crypto.randomUUID();
    await s.client.request({ type: "chat", id: chosen, content: "responde en espanol", speak: true, speech: { voice: "v1" } });
    await s.waitFor("tts_end", e => e.requestId === chosen);
    assert.ok(tts.requests.every(r => r.voice === "v1"));
    s.close();
});

test("tts_cancel on a chat request stops the audio but not the text", async () => {
    await installFakes();
    tts.chunkCount = 300;
    tts.chunkDelayMs = 10;
    const s = await open();
    const id = crypto.randomUUID();
    const pending = s.client.request({ type: "chat", id, content: "sentences please", speak: true });
    await until(() => s.audio.length >= 2);
    s.client.send({ type: "tts_cancel", requestId: id });
    const end = await s.waitFor("tts_end", e => e.requestId === id);
    assert.equal(end.cancelled, true);
    const stream = await pending;
    assert.equal(stream.fullResponse, "First sentence. Second one! Third bit");
    const received = s.audio.length;
    await sleep(100);
    assert.equal(s.audio.length, received);
    s.close();
});

test("a failing engine during chat speak ends the audio with an error note and leaves the text turn intact", async () => {
    await installFakes();
    tts.failNext = true;
    const s = await open();
    const id = crypto.randomUUID();
    const end = await s.client.request({ type: "chat", id, content: "sentences please", speak: true });
    assert.equal(end.fullResponse, "First sentence. Second one! Third bit");
    const ttsEnd = await s.waitFor("tts_end", e => e.requestId === id);
    assert.equal(ttsEnd.cancelled, true);
    assert.equal(ttsEnd.error, "Speech synthesis failed.");
    assert.equal(s.frames.some(f => f.type === "error"), false);
    s.close();
});

test("permissions: voice:send gates stt_*, voice:receive gates tts_*, speak and chat speak", async () => {
    await installFakes();
    const noVoice = testKey("itest-novoice", "user", ["chat:send"]);
    const s = await open(noVoice.key);
    const sid = crypto.randomUUID();
    s.client.send({ type: "stt_start", requestId: sid, sampleRate: 16000, encoding: "pcm_s16le" });
    assert.equal((await s.waitFor("error", e => e.requestId === sid)).code, "PERMISSION_DENIED");
    s.client.sendAudio(sid, 0, pcm(100));
    const tid = crypto.randomUUID();
    s.client.send({ type: "tts_request", requestId: tid, text: "Hello.", format: "pcm_s16le" });
    assert.equal((await s.waitFor("error", e => e.requestId === tid)).code, "PERMISSION_DENIED");
    const cid = crypto.randomUUID();
    s.client.send({ type: "tts_cancel", requestId: cid });
    assert.equal((await s.waitFor("error", e => e.requestId === cid)).code, "PERMISSION_DENIED");
    await assert.rejects(s.client.request({ type: "speak", text: "Hello." }), (err: unknown) => err instanceof ServerError && err.code === "PERMISSION_DENIED");
    llmUsers.length = 0;
    await assert.rejects(s.client.request({ type: "chat", content: "plain speak", speak: true }), (err: unknown) => err instanceof ServerError && err.code === "PERMISSION_DENIED");
    assert.deepEqual(llmUsers, []);
    await assert.rejects(fetchVoiceCapabilities(s.client), (err: unknown) => err instanceof ServerError && err.code === "PERMISSION_DENIED");
    assert.equal(stt.opened.length, 0);
    assert.equal(tts.requests.length, 0);
    s.close();

    const sendOnly = testKey("itest-sendonly", "user", ["chat:send", "voice:send"]);
    const a = await open(sendOnly.key);
    const caps = await fetchVoiceCapabilities(a.client);
    assert.ok(caps.stt);
    assert.equal(caps.tts, undefined);
    const session = startStt(a.client, { sampleRate: 16000, encoding: "pcm_s16le" });
    session.write(pcm(320));
    assert.equal((await session.stop()).text, "plain hello");
    a.close();

    const receiveOnly = testKey("itest-receiveonly", "user", ["chat:send", "voice:receive"]);
    const b = await open(receiveOnly.key);
    const bcaps = await fetchVoiceCapabilities(b.client);
    assert.equal(bcaps.stt, undefined);
    assert.ok(bcaps.tts);
    const playback = requestTts(b.client, { text: "Hello.", format: "pcm_s16le" });
    assert.equal((await playback.done).requestId, playback.requestId);
    b.close();
});

test("the legacy speak message and chat voice flag still answer with base64 wav audio through the new engine layer", async () => {
    await installFakes();
    await withEnv({ TTS_ENABLED: "1" }, async () => {
        const s = await open();
        const reply = await s.client.request({ type: "speak", text: "Good evening, sir." });
        assert.equal(reply.final, true);
        assert.equal(reply.format, "wav");
        assert.equal(reply.sampleRate, 16000);
        const wav = Buffer.from(reply.audio!, "base64");
        assert.equal(wav.toString("ascii", 0, 4), "RIFF");
        assert.equal(wav.subarray(44).toString(), "Good evening, sir.");

        const id = crypto.randomUUID();
        await s.client.request({ type: "chat", id, content: "plain voice", voice: true });
        await until(() => s.frames.some(f => f.type === "voice" && f.requestId === id && f.final));
        const spoken = s.frames.filter(f => f.type === "voice" && f.requestId === id && f.audio);
        assert.ok(spoken.length > 0);
        assert.equal(s.audio.length, 0);
        s.close();

        const limited = testKey("itest-legacy-nospeak", "user", ["chat:send"]);
        const t = await open(limited.key);
        const tid = crypto.randomUUID();
        await t.client.request({ type: "chat", id: tid, content: "plain voice", voice: true });
        await sleep(150);
        assert.equal(t.frames.some(f => f.type === "voice"), false);
        t.close();
    });
});

test("a speech request is cancelled when its connection closes", async () => {
    await installFakes();
    tts.chunkCount = 500;
    tts.chunkDelayMs = 10;
    const s = await open();
    requestTts(s.client, { text: "Never finished.", format: "pcm_s16le" });
    await until(() => s.audio.length >= 2);
    s.client.close();
    await until(() => tts.cleanedUp === 1);
    const idle = crypto.randomUUID();
    const t = await open();
    const session = startStt(t.client, { sampleRate: 16000, encoding: "pcm_s16le", requestId: idle });
    session.write(pcm(320));
    await until(() => stt.pushed.length === 1);
    t.client.close();
    await until(() => stt.aborted === 1);
});
