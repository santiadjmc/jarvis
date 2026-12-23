import assert from "node:assert/strict";
import { IncomingMessage } from "node:http";
import { AddressInfo } from "node:net";
import test, { afterEach, beforeEach, mock } from "node:test";
import { v4 as uuid } from "uuid";
import { WebSocketServer, type WebSocket } from "ws";
import { decodeAudioFrame } from "../../shared/protocol";
import connectionManager from "../server/ws/ConnectionManager";
import { ElevenLabsTts, elevenLabsStreamUrl } from "../voice/engines/elevenLabsTts";
import { SpeechSession } from "../voice/SpeechStreamer";
import { VoiceRegistry } from "../voice/registry";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const VOICE = "21m00Tcm4TlvDq8ikWAM";
const BYTES_PER_WORD = 22050;

interface Seen {
    url: string;
    headers: IncomingMessage["headers"];
    messages: any[];
    closed: boolean;
}

interface Fake {
    port: number;
    seen: Seen[];
    close(): Promise<void>;
}

type Behaviour = (ws: WebSocket, message: any, seen: Seen) => void;

async function fakeServer(behaviour?: Behaviour): Promise<Fake> {
    const seen: Seen[] = [];
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>(resolve => server.on("listening", resolve));
    server.on("connection", (ws, req) => {
        const entry: Seen = { url: req.url ?? "", headers: req.headers, messages: [], closed: false };
        seen.push(entry);
        ws.on("close", () => { entry.closed = true; });
        ws.on("message", raw => {
            const message = JSON.parse(raw.toString());
            entry.messages.push(message);
            if (behaviour) return behaviour(ws, message, entry);
            if (message.text === " ") return;
            if (message.text === "") {
                ws.send(JSON.stringify({ isFinal: true }));
                return;
            }
            const text: string = message.text;
            const words = text.trim().split(/\s+/).length;
            ws.send(JSON.stringify({
                audio: Buffer.alloc(words * BYTES_PER_WORD, 5).toString("base64"),
                alignment: { chars: [...text], charStartTimesMs: [...text].map((_, i) => i), charDurationsMs: [...text].map(() => 1) },
                normalizedAlignment: { chars: [...text.toUpperCase()] },
            }));
        });
    });
    return {
        port: (server.address() as AddressInfo).port,
        seen,
        close: () => new Promise<void>(resolve => { server.clients.forEach(c => c.terminate()); server.close(() => resolve()); }),
    };
}

function engine(fake: Fake | null, extra: Record<string, unknown> = {}): ElevenLabsTts {
    return new ElevenLabsTts({ apiKey: "xi-test", voiceId: VOICE, model: "eleven_flash_v2_5", baseUrl: fake ? `http://127.0.0.1:${fake.port}` : undefined, ...extra });
}

async function drain(stream: AsyncIterable<{ audio: Uint8Array; text?: string }>) {
    const out: Array<{ bytes: number; text?: string }> = [];
    for await (const item of stream) out.push({ bytes: item.audio.length, text: item.text });
    return out;
}

test("the stream URL targets stream-input with the model, pcm rate, alignment and auto mode", () => {
    const url = new URL(elevenLabsStreamUrl("https://api.elevenlabs.io/", VOICE, "eleven_flash_v2_5", "pcm_24000"));
    assert.equal(url.protocol, "wss:");
    assert.equal(url.host, "api.elevenlabs.io");
    assert.equal(url.pathname, `/v1/text-to-speech/${VOICE}/stream-input`);
    assert.equal(url.searchParams.get("model_id"), "eleven_flash_v2_5");
    assert.equal(url.searchParams.get("output_format"), "pcm_24000");
    assert.equal(url.searchParams.get("sync_alignment"), "true");
    assert.equal(url.searchParams.get("auto_mode"), "true");
    assert.equal(new URL(elevenLabsStreamUrl("http://127.0.0.1:9", VOICE, "m", "pcm_22050")).protocol, "ws:");
});

test("the engine opens one socket, authenticates with the key header, flushes each clause and closes with an empty text", async () => {
    const fake = await fakeServer();
    try {
        const tts = engine(fake);
        const stream = (await tts.openStream({ format: "pcm_s16le", sampleRate: 24000, signal: new AbortController().signal }))!;
        assert.equal(stream.sampleRate, 24000);
        assert.equal(stream.voice, VOICE);
        stream.send("Good morning, sir,");
        stream.send("the weather is mild.");
        stream.end();
        const audio = await drain(stream.audio);
        assert.deepEqual(audio, [
            { bytes: 3 * BYTES_PER_WORD, text: "Good morning, sir, " },
            { bytes: 4 * BYTES_PER_WORD, text: "the weather is mild. " },
        ]);
        assert.equal(fake.seen.length, 1);
        const seen = fake.seen[0];
        assert.equal(seen.headers["xi-api-key"], "xi-test");
        const url = new URL(`ws://x${seen.url}`);
        assert.equal(url.pathname, `/v1/text-to-speech/${VOICE}/stream-input`);
        assert.equal(url.searchParams.get("model_id"), "eleven_flash_v2_5");
        assert.equal(url.searchParams.get("output_format"), "pcm_24000");
        assert.deepEqual(seen.messages, [{ text: " " }, { text: "Good morning, sir, ", flush: true }, { text: "the weather is mild. ", flush: true }, { text: "" }]);
    } finally {
        await fake.close();
    }
});

test("the engine declines to stream when the transport is http or the format is not pcm", async () => {
    const fake = await fakeServer();
    try {
        assert.equal(await engine(fake, { transport: "http" }).openStream({ format: "pcm_s16le", signal: new AbortController().signal }), null);
        assert.equal(await engine(fake).openStream({ format: "mp3", signal: new AbortController().signal }), null);
        assert.equal(fake.seen.length, 0);
    } finally {
        await fake.close();
    }
});

test("aborting closes the socket and a server error surfaces to the reader", async () => {
    const fake = await fakeServer();
    try {
        const abort = new AbortController();
        const stream = (await engine(fake).openStream({ format: "pcm_s16le", signal: abort.signal }))!;
        stream.send("One two three.");
        abort.abort();
        await drain(stream.audio);
        await sleep(50);
        assert.equal(fake.seen[0].closed, true);
    } finally {
        await fake.close();
    }
    const failing = await fakeServer((ws, message) => { if (message.text !== " ") ws.send(JSON.stringify({ error: "quota_exceeded" })); });
    try {
        const stream = (await engine(failing).openStream({ format: "pcm_s16le", signal: new AbortController().signal }))!;
        stream.send("Hello there.");
        await assert.rejects(drain(stream.audio), /quota_exceeded/);
    } finally {
        await failing.close();
    }
});

test("a refused connection rejects openStream", async () => {
    const fake = await fakeServer();
    const port = fake.port;
    await fake.close();
    await assert.rejects(engine({ port } as Fake, { connectTimeoutMs: 500 }).openStream({ format: "pcm_s16le", signal: new AbortController().signal }));
});

test("the registry streams over the websocket unless TTS_ELEVENLABS_STREAMING=http", () => {
    const ws = new VoiceRegistry({ TTS_ENABLED: "1", TTS_ELEVENLABS_API_KEY: "k" } as NodeJS.ProcessEnv).listTts().find(e => e.id === "elevenlabs") as ElevenLabsTts;
    assert.equal(ws.streamsOverWebSocket, true);
    const http = new VoiceRegistry({ TTS_ENABLED: "1", TTS_ELEVENLABS_API_KEY: "k", TTS_ELEVENLABS_STREAMING: "http" } as NodeJS.ProcessEnv).listTts().find(e => e.id === "elevenlabs") as ElevenLabsTts;
    assert.equal(http.streamsOverWebSocket, false);
});

interface Sent { data: string | Buffer }

let sent: Sent[] = [];

beforeEach(() => {
    sent = [];
    mock.method(connectionManager, "send", (_id: string, data: string | Buffer) => { sent.push({ data }); return true; });
    mock.method(connectionManager, "get", () => undefined);
});

afterEach(() => {
    mock.restoreAll();
});

const jsonFrames = () => sent.filter(s => typeof s.data === "string").map(s => JSON.parse(s.data as string));
const audioBytes = () => sent.filter(s => typeof s.data !== "string").reduce((n, s) => {
    const d = decodeAudioFrame(s.data as Buffer);
    assert.ok(d.ok);
    return n + (d.ok ? d.frame.payload.length : 0);
}, 0);

function session(tts: ElevenLabsTts): SpeechSession {
    return new SpeechSession(uuid(), "client-1", tts, { format: "pcm_s16le", sampleRate: 22050 }, "end", () => {});
}

test("a speech session streams a whole reply over one socket and ends cleanly", async () => {
    const fake = await fakeServer();
    try {
        const s = session(engine(fake));
        s.append("Right, so the first thing is simple, and the second ");
        await sleep(30);
        s.append("follows from it. Then a last short bit.");
        s.finish();
        await sleep(200);
        assert.equal(fake.seen.length, 1);
        const texts = fake.seen[0].messages.filter(m => m.flush).map(m => m.text.trim());
        assert.equal(texts[0], "Right, so the first thing is simple,");
        assert.equal(texts.join(" "), "Right, so the first thing is simple, and the second follows from it. Then a last short bit.");
        assert.equal(jsonFrames().filter(m => m.type === "tts_start").length, 1);
        assert.equal(jsonFrames().find(m => m.type === "tts_start").engine, "elevenlabs");
        assert.equal(jsonFrames().filter(m => m.type === "tts_end").length, 1);
        assert.equal(jsonFrames().find(m => m.type === "tts_end").cancelled, undefined);
        assert.equal(audioBytes(), 18 * BYTES_PER_WORD);
        assert.equal(s.spokenAtClose, "Right, so the first thing is simple, and the second follows from it. Then a last short bit.");
        assert.ok(s.firstAudioAt > 0);
    } finally {
        await fake.close();
    }
});

test("spoken text on a cancelled stream follows the alignment of what was played", async () => {
    const fake = await fakeServer();
    try {
        const s = session(engine(fake));
        s.append("One two three four. Five six seven eight. ");
        await sleep(150);
        const spoken = s.cancel(3000);
        assert.equal(spoken, "One two three four. Five six");
        const end = jsonFrames().find(m => m.type === "tts_end");
        assert.equal(end.cancelled, true);
        assert.equal(end.spokenText, "One two three four. Five six");
        await sleep(60);
        assert.equal(fake.seen[0].closed, true);
    } finally {
        await fake.close();
    }
});

test("fillers go through the same stream but never count as spoken text", async () => {
    const fake = await fakeServer();
    try {
        const s = session(engine(fake));
        assert.equal(s.enqueueFiller("One moment, sir."), true);
        await sleep(50);
        s.append("The answer is simple, sir. ");
        await sleep(80);
        assert.equal(s.spokenText(undefined, "all"), "The answer is simple, sir.");
        assert.equal(s.hasQueuedSpeech, false);
        s.cancel();
    } finally {
        await fake.close();
    }
});

test("when the socket cannot be opened the session falls back to per-sentence requests", async () => {
    const fake = await fakeServer();
    const port = fake.port;
    await fake.close();
    const requests: string[] = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
        requests.push(JSON.parse(String(init?.body)).text);
        return new Response(new Uint8Array(22050), { status: 200 });
    };
    const tts = new ElevenLabsTts({ apiKey: "xi-test", voiceId: VOICE, model: "eleven_flash_v2_5", baseUrl: `http://127.0.0.1:${port}`, connectTimeoutMs: 500, fetchImpl });
    const s = session(tts);
    s.append("First clause is here, and then more. Second sentence follows. ");
    s.finish();
    await sleep(900);
    assert.deepEqual(requests, ["First clause is here,", "and then more. Second sentence follows."]);
    assert.equal(jsonFrames().filter(m => m.type === "tts_end").length, 1);
    assert.equal(jsonFrames().find(m => m.type === "tts_end").cancelled, undefined);
    assert.equal(s.spokenAtClose, "First clause is here, and then more. Second sentence follows.");
});

test("a server error before any audio also falls back, and one after audio ends the speech with an error", async () => {
    const early = await fakeServer((ws, message) => { if (message.text !== " ") ws.send(JSON.stringify({ error: "invalid_api_key" })); });
    const requests: string[] = [];
    try {
        const tts = new ElevenLabsTts({ apiKey: "bad", voiceId: VOICE, model: "eleven_flash_v2_5", baseUrl: `http://127.0.0.1:${early.port}`, fetchImpl: async (_u, init) => { requests.push(JSON.parse(String(init?.body)).text); return new Response(new Uint8Array(4410), { status: 200 }); } });
        const s = session(tts);
        s.append("Hello there my friend. ");
        s.finish();
        await sleep(300);
        assert.deepEqual(requests, ["Hello there my friend."]);
    } finally {
        await early.close();
    }
    sent = [];
    const late = await fakeServer((ws, message) => {
        if (message.text === " ") return;
        if (message.text.startsWith("Second")) ws.send(JSON.stringify({ error: "boom" }));
        else ws.send(JSON.stringify({ audio: Buffer.alloc(4410).toString("base64") }));
    });
    try {
        const s = session(engine(late));
        s.append("First sentence here now. ");
        await sleep(100);
        s.append("Second sentence here now. ");
        s.finish();
        await sleep(300);
        const end = jsonFrames().find(m => m.type === "tts_end");
        assert.equal(end.cancelled, true);
        assert.equal(end.error, "Speech synthesis failed.");
    } finally {
        await late.close();
    }
});
