import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    AUDIO_FRAME_VERSION,
    AUDIO_HEADER_BYTES,
    AUDIO_MAX_SEQ,
    bytesToUuid,
    decodeAudioFrame,
    encodeAudioFrame,
    peekAudioRequestId,
    uuidToBytes,
} from "../../shared/protocol";
import { main } from "../../cli/index";
import { AudioGuard, FloodGuard } from "../server/ws/floodControl";
import { voiceLimits } from "../voice/limits";
import { buildWav, isLocalHost, pcm16ToFloat32, resamplePcm16, tidyTranscript } from "../voice/audioUtil";
import { DeepgramStt, deepgramUrl, type SocketLike } from "../voice/engines/deepgramStt";
import { ElevenLabsTts, elevenLabsOutputFormat } from "../voice/engines/elevenLabsTts";
import { OpenAiCompatibleStt } from "../voice/engines/openaiCompatibleStt";
import { OpenAiCompatibleTts } from "../voice/engines/openaiCompatibleTts";
import { SherpaStt, findTransducerFiles } from "../voice/engines/sherpaStt";
import { SherpaTts, buildTtsModelConfig } from "../voice/engines/sherpaTts";
import { WhisperCppStt } from "../voice/engines/whisperCppStt";
import { MODEL_CATALOG, findModel, modelDir } from "../voice/models";
import { downloadModel, isInstalled } from "../voice/modelDownload";
import { VoiceRegistry } from "../voice/registry";
import { setSherpaLoader } from "../voice/sherpaRuntime";
import type { FetchFn, SttOpenOptions } from "../voice/types";

const ID = "3f2b8c1e-9a47-4d65-b1e0-5c7a2d9f4e10";

function sttOptions(over: Partial<SttOpenOptions> = {}): SttOpenOptions & { partials: string[]; errors: Error[] } {
    const partials: string[] = [];
    const errors: Error[] = [];
    return {
        sampleRate: 16000,
        encoding: "pcm_s16le",
        signal: new AbortController().signal,
        onPartial: (t) => partials.push(t),
        onError: (e) => errors.push(e),
        ...over,
        partials,
        errors,
    };
}

function recordingFetch(reply: () => Response): { fetchImpl: FetchFn; calls: Array<{ url: string; init: RequestInit }> } {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    return {
        calls,
        fetchImpl: async (url, init) => {
            calls.push({ url, init: init ?? {} });
            return reply();
        },
    };
}

async function drain(chunks: AsyncIterable<Uint8Array>): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const c of chunks) parts.push(Buffer.from(c));
    return Buffer.concat(parts);
}

test("framing: the header is 1 version byte, 16 raw UUID bytes and a big-endian uint32 sequence", () => {
    const payload = new Uint8Array([9, 8, 7]);
    const frame = encodeAudioFrame({ requestId: ID, seq: 0x01020304, payload });
    assert.equal(AUDIO_HEADER_BYTES, 21);
    assert.equal(frame.length, 24);
    assert.equal(frame[0], AUDIO_FRAME_VERSION);
    assert.equal(Buffer.from(frame.subarray(1, 17)).toString("hex"), ID.replace(/-/g, ""));
    assert.deepEqual([...frame.subarray(17, 21)], [1, 2, 3, 4]);
    assert.deepEqual([...frame.subarray(21)], [9, 8, 7]);
});

test("framing: encode and decode round-trip, including empty payloads and the sequence limits", () => {
    for (const seq of [0, 1, 65535, AUDIO_MAX_SEQ]) {
        const payload = new Uint8Array(Array.from({ length: 50 }, (_, i) => (i * 7) % 256));
        const decoded = decodeAudioFrame(encodeAudioFrame({ requestId: ID, seq, payload }));
        assert.ok(decoded.ok);
        assert.equal(decoded.frame.requestId, ID);
        assert.equal(decoded.frame.seq, seq);
        assert.equal(decoded.frame.version, 1);
        assert.deepEqual([...decoded.frame.payload], [...payload]);
    }
    const empty = decodeAudioFrame(encodeAudioFrame({ requestId: ID, seq: 3, payload: new Uint8Array(0) }));
    assert.ok(empty.ok && empty.frame.payload.length === 0);
    assert.equal(bytesToUuid(uuidToBytes(ID.toUpperCase())), ID);
});

test("framing: decoding works on a Node Buffer that is a view into a larger allocation", () => {
    const frame = Buffer.from(encodeAudioFrame({ requestId: ID, seq: 7, payload: new Uint8Array([1, 2, 3, 4]) }));
    const pool = Buffer.concat([Buffer.alloc(5, 0xff), frame, Buffer.alloc(5, 0xff)]);
    const decoded = decodeAudioFrame(pool.subarray(5, 5 + frame.length));
    assert.ok(decoded.ok);
    assert.equal(decoded.frame.requestId, ID);
    assert.equal(decoded.frame.seq, 7);
    assert.deepEqual([...decoded.frame.payload], [1, 2, 3, 4]);
});

test("framing: malformed headers are reported, never thrown", () => {
    const good = encodeAudioFrame({ requestId: ID, seq: 1, payload: new Uint8Array(4) });
    const short = decodeAudioFrame(good.subarray(0, 20));
    assert.ok(!short.ok && /shorter than the 21-byte header/.test(short.error));
    assert.ok(!decodeAudioFrame(new Uint8Array(0)).ok);
    const wrongVersion = Uint8Array.from(good);
    wrongVersion[0] = 2;
    const bad = decodeAudioFrame(wrongVersion);
    assert.ok(!bad.ok && /unsupported audio frame version 2/.test(bad.error));
    assert.equal(peekAudioRequestId(good), ID);
    assert.equal(peekAudioRequestId(new Uint8Array(5)), undefined);
    assert.throws(() => encodeAudioFrame({ requestId: "not-a-uuid", seq: 0, payload: new Uint8Array(0) }), /UUID/);
    assert.throws(() => encodeAudioFrame({ requestId: ID, seq: -1, payload: new Uint8Array(0) }), /seq/);
    assert.throws(() => encodeAudioFrame({ requestId: ID, seq: AUDIO_MAX_SEQ + 1, payload: new Uint8Array(0) }), /seq/);
    assert.throws(() => encodeAudioFrame({ requestId: ID, seq: 1.5, payload: new Uint8Array(0) }), /seq/);
});

test("audio utilities: wav header, resampling, float conversion, host classification and transcript tidying", () => {
    const wav = buildWav(Buffer.alloc(8), 16000);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.length, 52);
    const ramp = Buffer.alloc(8);
    [0, 1000, 2000, 3000].forEach((v, i) => ramp.writeInt16LE(v, i * 2));
    assert.equal(resamplePcm16(ramp, 8000, 16000).length, 16);
    assert.equal(resamplePcm16(ramp, 16000, 16000), ramp);
    assert.ok(Math.abs(pcm16ToFloat32(Uint8Array.from([0, 64]))[0] - 0.5) < 1e-3);
    assert.ok(isLocalHost("http://127.0.0.1:8080") && isLocalHost("http://192.168.1.4:9000/v1") && isLocalHost("http://speaches:8000"));
    assert.ok(!isLocalHost("https://api.openai.com/v1") && !isLocalHost("not a url"));
    assert.equal(tidyTranscript("  HELLO THERE  "), "Hello there");
    assert.equal(tidyTranscript("Already Fine"), "Already Fine");
});

test("openai-compatible STT posts a wav file to /audio/transcriptions with the key, model and language", async () => {
    const { fetchImpl, calls } = recordingFetch(() => new Response(JSON.stringify({ text: " hello world " }), { status: 200 }));
    const engine = new OpenAiCompatibleStt({ baseUrl: "https://api.example.test/v1/", apiKey: "sk-test", model: "whisper-1", fetchImpl });
    assert.equal(engine.kind, "cloud");
    const stream = engine.open(sttOptions({ sampleRate: 24000, language: "en" }));
    stream.push(Buffer.alloc(100, 1));
    stream.push(Buffer.alloc(60, 2));
    assert.equal(await stream.finish(), "hello world");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.example.test/v1/audio/transcriptions");
    assert.equal(calls[0].init.method, "POST");
    assert.deepEqual(calls[0].init.headers, { Authorization: "Bearer sk-test" });
    const form = calls[0].init.body as FormData;
    assert.equal(form.get("model"), "whisper-1");
    assert.equal(form.get("language"), "en");
    assert.equal(form.get("response_format"), "json");
    const file = form.get("file") as File;
    assert.equal(file.type, "audio/wav");
    assert.equal(file.name, "audio.wav");
    const bytes = Buffer.from(await file.arrayBuffer());
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.readUInt32LE(24), 24000);
    assert.equal(bytes.length, 44 + 160);
});

test("openai-compatible STT sends opus as an ogg file, needs no key for a local server and skips empty audio", async () => {
    const { fetchImpl, calls } = recordingFetch(() => new Response(JSON.stringify({ text: "ok" }), { status: 200 }));
    const local = new OpenAiCompatibleStt({ baseUrl: "http://127.0.0.1:8000/v1", model: "small", fetchImpl });
    assert.equal(local.kind, "local");
    const stream = local.open(sttOptions({ encoding: "opus" }));
    stream.push(Buffer.from("OggS-data"));
    await stream.finish();
    assert.equal(calls[0].init.headers && Object.keys(calls[0].init.headers).length, 0);
    const file = (calls[0].init.body as FormData).get("file") as File;
    assert.equal(file.type, "audio/ogg");
    assert.equal(file.name, "audio.ogg");
    const empty = local.open(sttOptions());
    assert.equal(await empty.finish(), "");
    assert.equal(calls.length, 1);
    const failing = new OpenAiCompatibleStt({ baseUrl: "http://127.0.0.1:8000/v1", model: "m", fetchImpl: async () => new Response("no", { status: 500 }) });
    const s2 = failing.open(sttOptions());
    s2.push(Buffer.alloc(10));
    await assert.rejects(s2.finish(), /answered 500/);
});

test("openai-compatible STT status explains what is missing and only probes local servers", async () => {
    const probes: string[] = [];
    const fetchImpl: FetchFn = async (url) => { probes.push(url); return new Response("", { status: 404 }); };
    assert.match((await new OpenAiCompatibleStt({ baseUrl: "", model: "m", fetchImpl }).status()).reason, /STT_OPENAI_BASE_URL/);
    const noKey = await new OpenAiCompatibleStt({ baseUrl: "https://api.example.test/v1", model: "m", fetchImpl }).status();
    assert.deepEqual([noKey.available, probes.length], [false, 0]);
    assert.match(noKey.reason, /STT_OPENAI_API_KEY/);
    const withKey = await new OpenAiCompatibleStt({ baseUrl: "https://api.example.test/v1", apiKey: "k", model: "m", fetchImpl }).status();
    assert.deepEqual([withKey.available, probes.length], [true, 0]);
    const local = await new OpenAiCompatibleStt({ baseUrl: "http://localhost:9000/v1", model: "m", fetchImpl }).status();
    assert.deepEqual([local.available, probes], [true, ["http://localhost:9000/v1/models"]]);
    const down = await new OpenAiCompatibleStt({ baseUrl: "http://localhost:9000/v1", model: "m", fetchImpl: async () => { throw new Error("ECONNREFUSED"); } }).status();
    assert.equal(down.available, false);
    assert.match(down.reason, /cannot reach/);
});

test("whisper.cpp STT posts a 16 kHz wav to /inference", async () => {
    const { fetchImpl, calls } = recordingFetch(() => new Response(JSON.stringify({ text: " TRANSCRIBED  TEXT " }), { status: 200 }));
    const engine = new WhisperCppStt({ baseUrl: "http://127.0.0.1:8080/", fetchImpl });
    const stream = engine.open(sttOptions({ sampleRate: 48000, language: "de" }));
    stream.push(Buffer.alloc(960, 3));
    assert.equal(await stream.finish(), "Transcribed text");
    assert.equal(calls[0].url, "http://127.0.0.1:8080/inference");
    assert.equal(calls[0].init.method, "POST");
    const form = calls[0].init.body as FormData;
    assert.equal(form.get("response_format"), "json");
    assert.equal(form.get("temperature"), "0.0");
    assert.equal(form.get("temperature_inc"), "0.2");
    assert.equal(form.get("language"), "de");
    const wav = Buffer.from(await (form.get("file") as File).arrayBuffer());
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.length, 44 + 320);
    const unset = await new WhisperCppStt({ baseUrl: "", fetchImpl }).status();
    assert.match(unset.reason, /STT_WHISPERCPP_URL/);
});

class FakeSocket extends EventEmitter implements SocketLike {
    readyState = 0;
    sent: Array<string | Uint8Array> = [];
    closed = false;
    send(data: string | Uint8Array): void { this.sent.push(data); }
    close(): void { this.closed = true; this.readyState = 3; }
    open(): void { this.readyState = 1; this.emit("open"); }
    result(transcript: string, isFinal: boolean): void {
        this.emit("message", Buffer.from(JSON.stringify({ type: "Results", is_final: isFinal, channel: { alternatives: [{ transcript }] } })));
    }
}

test("deepgram URL carries the model, interim results and raw audio parameters, or none for opus", () => {
    const pcm = new URL(deepgramUrl("wss://api.deepgram.com/", "nova-3", { sampleRate: 16000, encoding: "pcm_s16le", language: "en" }));
    assert.equal(pcm.origin + pcm.pathname, "wss://api.deepgram.com/v1/listen");
    assert.equal(pcm.searchParams.get("model"), "nova-3");
    assert.equal(pcm.searchParams.get("encoding"), "linear16");
    assert.equal(pcm.searchParams.get("sample_rate"), "16000");
    assert.equal(pcm.searchParams.get("channels"), "1");
    assert.equal(pcm.searchParams.get("interim_results"), "true");
    assert.equal(pcm.searchParams.get("language"), "en");
    const opus = new URL(deepgramUrl("wss://api.deepgram.com", "nova-3", { sampleRate: 48000, encoding: "opus" }));
    assert.equal(opus.searchParams.has("encoding"), false);
    assert.equal(opus.searchParams.has("sample_rate"), false);
});

test("deepgram streams audio over a websocket with the key, relays partials and returns the joined finals", async () => {
    const socket = new FakeSocket();
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const engine = new DeepgramStt({ apiKey: "dg-key", model: "nova-3", connect: (url, headers) => { seen = { url, headers }; return socket; } });
    assert.equal(engine.kind, "cloud");
    assert.equal(engine.streaming, true);
    const opts = sttOptions();
    const stream = engine.open(opts);
    assert.deepEqual(seen!.headers, { Authorization: "Token dg-key" });
    assert.match(seen!.url, /^wss:\/\/api\.deepgram\.com\/v1\/listen\?/);
    stream.push(Buffer.from([1, 2]));
    stream.push(Buffer.from([3, 4]));
    assert.deepEqual(socket.sent, []);
    socket.open();
    assert.equal(socket.sent.length, 2);
    socket.result("hello", false);
    socket.result("hello there", true);
    socket.result("how are", false);
    assert.deepEqual(opts.partials, ["hello", "hello there", "hello there how are"]);
    const finished = stream.finish();
    assert.deepEqual(JSON.parse(String(socket.sent[socket.sent.length - 1])), { type: "CloseStream" });
    socket.result("how are you", true);
    socket.emit("close", 1000);
    assert.equal(await finished, "hello there how are you");
    assert.deepEqual(opts.errors, []);
});

test("deepgram reports connection failures through onError and rejects finish", async () => {
    const socket = new FakeSocket();
    const engine = new DeepgramStt({ apiKey: "k", model: "m", connect: () => socket });
    const opts = sttOptions();
    const stream = engine.open(opts);
    socket.open();
    socket.emit("error", new Error("401"));
    assert.equal(opts.errors.length, 1);
    await assert.rejects(stream.finish(), /401/);
    const unset = await new DeepgramStt({ apiKey: "", model: "m" }).status();
    assert.equal(unset.available, false);
    assert.match(unset.reason, /STT_DEEPGRAM_API_KEY/);
});

test("openai-compatible TTS posts the speech request and streams the body", async () => {
    const { fetchImpl, calls } = recordingFetch(() => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }));
    const engine = new OpenAiCompatibleTts({ baseUrl: "https://api.example.test/v1", apiKey: "sk-test", model: "tts-1", voice: "alloy", speed: 1.25, fetchImpl });
    assert.equal(engine.kind, "cloud");
    const stream = await engine.synthesize({ text: "Good evening.", format: "mp3", signal: new AbortController().signal });
    assert.equal(calls[0].url, "https://api.example.test/v1/audio/speech");
    assert.equal(calls[0].init.method, "POST");
    assert.deepEqual(calls[0].init.headers, { Authorization: "Bearer sk-test", "Content-Type": "application/json" });
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { model: "tts-1", input: "Good evening.", voice: "alloy", response_format: "mp3", speed: 1.25 });
    assert.equal(stream.format, "mp3");
    assert.deepEqual([...(await drain(stream.chunks))], [1, 2, 3, 4]);
    const pcm = await engine.synthesize({ text: "x", voice: "nova", format: "pcm_s16le", signal: new AbortController().signal });
    assert.equal(JSON.parse(String(calls[1].init.body)).response_format, "pcm");
    assert.equal(JSON.parse(String(calls[1].init.body)).voice, "nova");
    assert.equal(pcm.sampleRate, 24000);
    await drain(pcm.chunks);
    const failing = new OpenAiCompatibleTts({ baseUrl: "http://127.0.0.1:8000/v1", model: "m", voice: "v", fetchImpl: async () => new Response("", { status: 503 }) });
    await assert.rejects(failing.synthesize({ text: "x", format: "opus", signal: new AbortController().signal }), /503/);
});

test("elevenlabs TTS builds the streaming URL, key header, model and output format", async () => {
    const { fetchImpl, calls } = recordingFetch(() => new Response(new Uint8Array([5, 6]), { status: 200 }));
    const engine = new ElevenLabsTts({ apiKey: "xi-test", voiceId: "21m00Tcm4TlvDq8ikWAM", model: "eleven_flash_v2_5", fetchImpl });
    const stream = await engine.synthesize({ text: "Hello.", format: "pcm_s16le", sampleRate: 24000, signal: new AbortController().signal });
    assert.equal(calls[0].url, "https://api.elevenlabs.io/v1/text-to-speech/21m00Tcm4TlvDq8ikWAM/stream?output_format=pcm_24000");
    assert.equal(calls[0].init.method, "POST");
    assert.deepEqual(calls[0].init.headers, { "xi-api-key": "xi-test", "Content-Type": "application/json" });
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { text: "Hello.", model_id: "eleven_flash_v2_5" });
    assert.equal(stream.sampleRate, 24000);
    assert.deepEqual([...(await drain(stream.chunks))], [5, 6]);
    assert.deepEqual(elevenLabsOutputFormat("mp3"), { output: "mp3_44100_128", sampleRate: 44100 });
    assert.deepEqual(elevenLabsOutputFormat("pcm_s16le", 12345), { output: "pcm_22050", sampleRate: 22050 });
    await assert.rejects(engine.synthesize({ text: "x", voice: "../evil", format: "mp3", signal: new AbortController().signal }), /invalid/);
    const unset = await new ElevenLabsTts({ apiKey: "", voiceId: "21m00Tcm4TlvDq8ikWAM", model: "m" }).status();
    assert.match(unset.reason, /TTS_ELEVENLABS_API_KEY/);
});

function installFakeSherpa(): void {
    class FakeRecognizer {
        text = "";
        ready = 0;
        createStream() {
            const owner = this;
            return {
                acceptWaveform() { owner.ready = 1; },
                inputFinished() { owner.ready = 1; },
            };
        }
        isReady() { return this.ready-- > 0; }
        decode() { this.text += this.text ? " WORLD" : "HELLO"; }
        getResult() { return { text: this.text }; }
        isEndpoint() { return false; }
        reset() { this.text = ""; }
    }
    class FakeTts {
        sampleRate = 22050;
        generateAsync(job: { text: string; onProgress: (i: { samples: Float32Array }) => number }) {
            job.onProgress({ samples: new Float32Array([0, 0.5]) });
            job.onProgress({ samples: new Float32Array([-0.5, 1]) });
            return Promise.resolve({ samples: new Float32Array(0) });
        }
    }
    setSherpaLoader(() => ({ OnlineRecognizer: FakeRecognizer as any, OfflineTts: FakeTts as any }));
}

test("sherpa STT and TTS run through the loaded module and report missing models and a missing module", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-sherpa-"));
    const env = { JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv;
    const sttDir = modelDir("stt", "streaming-zipformer-en-20m", env);
    mkdirSync(sttDir, { recursive: true });
    for (const f of ["encoder-epoch-99-avg-1.onnx", "encoder-epoch-99-avg-1.int8.onnx", "decoder-epoch-99-avg-1.onnx", "joiner-epoch-99-avg-1.int8.onnx", "tokens.txt"]) writeFileSync(join(sttDir, f), "x");
    const files = findTransducerFiles(sttDir)!;
    assert.match(files.encoder, /encoder-epoch-99-avg-1\.int8\.onnx$/);
    assert.match(files.decoder, /decoder-epoch-99-avg-1\.onnx$/);
    const ttsDir = modelDir("tts", "vits-piper-en_US-amy-low", env);
    mkdirSync(ttsDir, { recursive: true });
    writeFileSync(join(ttsDir, "en_US-amy-low.onnx"), "x");
    writeFileSync(join(ttsDir, "tokens.txt"), "x");
    assert.ok("vits" in buildTtsModelConfig(ttsDir)!);

    setSherpaLoader(() => null);
    const stt = new SherpaStt({ model: "streaming-zipformer-en-20m", env });
    assert.match((await stt.status()).reason, /not installed/);
    assert.throws(() => stt.open(sttOptions()), /sherpa-onnx-node/);

    installFakeSherpa();
    assert.deepEqual(await stt.status(), { available: true, reason: "model sherpa-onnx-streaming-zipformer-en-20M-2023-02-17 ready" });
    assert.deepEqual(stt.languages, ["en"]);
    const opts = sttOptions();
    const stream = stt.open(opts);
    stream.push(Buffer.alloc(640));
    assert.deepEqual(opts.partials, ["Hello"]);
    assert.equal(await stream.finish(), "Hello world");
    assert.deepEqual(opts.partials, ["Hello", "Hello world"]);

    const missing = await new SherpaStt({ model: "streaming-zipformer-small-bilingual-zh-en", env }).status();
    assert.equal(missing.available, false);
    assert.match(missing.reason, /jarvis voice models download/);

    const tts = new SherpaTts({ model: "vits-piper-en_US-amy-low", env });
    assert.equal((await tts.status()).available, true);
    assert.deepEqual((await tts.voices()).map(v => v.id), ["vits-piper-en_US-amy-low"]);
    const synth = await tts.synthesize({ text: "Hi.", format: "pcm_s16le", signal: new AbortController().signal });
    assert.equal(synth.sampleRate, 22050);
    const pcm = await drain(synth.chunks);
    assert.deepEqual([pcm.readInt16LE(0), pcm.readInt16LE(2), pcm.readInt16LE(4), pcm.readInt16LE(6)], [0, 16384, -16384, 32767]);
    await assert.rejects(tts.synthesize({ text: "x", voice: "../../etc", format: "pcm_s16le", signal: new AbortController().signal }), /unknown voice/);
    setSherpaLoader(null);
});

test("registry: engines, defaults and availability follow the environment", async () => {
    const off = new VoiceRegistry({} as NodeJS.ProcessEnv);
    const offCaps = await off.capabilities({ stt: true, tts: true });
    assert.equal(offCaps.stt!.enabled, false);
    assert.ok(offCaps.stt!.engines.every(e => !e.available && /STT_ENABLED/.test(e.reason)));
    assert.equal(off.anyAvailable(), false);

    const env = {
        STT_ENABLED: "true",
        STT_ENGINE: "auto",
        STT_OPENAI_BASE_URL: "https://api.example.test/v1",
        STT_OPENAI_API_KEY: "k",
        STT_DEEPGRAM_API_KEY: "dg",
        TTS_ENABLED: "1",
        TTS_ENGINE: "elevenlabs",
        TTS_ELEVENLABS_API_KEY: "xi",
        TTS_OPENAI_BASE_URL: "https://api.example.test/v1",
        JARVIS_DATA_DIR: mkdtempSync(join(tmpdir(), "jarvis-reg-")),
    } as NodeJS.ProcessEnv;
    setSherpaLoader(() => null);
    const registry = new VoiceRegistry(env);
    const caps = await registry.capabilities({ stt: true, tts: true });
    const stt = Object.fromEntries(caps.stt!.engines.map(e => [e.id, e]));
    assert.equal(stt.sherpa.available, false);
    assert.equal(stt.openai.available, true);
    assert.equal(stt.openai.kind, "cloud");
    assert.equal(stt.deepgram.available, true);
    assert.equal(stt.deepgram.streaming, true);
    assert.equal(stt.sherpa.kind, "local");
    assert.equal(stt.whispercpp.available, false);
    assert.equal(caps.stt!.default, "openai");
    const tts = Object.fromEntries(caps.tts!.engines.map(e => [e.id, e]));
    assert.equal(tts.elevenlabs.available, true);
    assert.equal(tts.openai.available, false);
    assert.match(tts.openai.reason, /TTS_OPENAI_API_KEY/);
    assert.equal(tts.piper.kind, "local");
    assert.equal(caps.tts!.default, "elevenlabs");
    assert.deepEqual(tts.elevenlabs.formats, ["pcm_s16le", "mp3"]);
    assert.deepEqual(stt.openai.encodings, ["pcm_s16le", "opus"]);
    assert.equal(registry.anyAvailable(), true);
    const scoped = await registry.capabilities({ stt: false, tts: true });
    assert.equal(scoped.stt, undefined);
    assert.ok(scoped.tts);
    const unknown = await registry.resolveStt("nope");
    assert.ok("code" in unknown && unknown.code === "STT_UNAVAILABLE");
    const unavailable = await registry.resolveStt("sherpa");
    assert.ok("code" in unavailable && /unavailable/.test(unavailable.message));
    setSherpaLoader(null);
});

test("limits read caps from the environment and fall back on bad values", () => {
    assert.deepEqual(voiceLimits({} as NodeJS.ProcessEnv), { maxUtteranceSeconds: 60, maxBytesPerSecond: 192000, idleTimeoutMs: 10000, maxTtsChars: 4000, audioFramesPerSecond: 200, audioFrameBurst: 400 });
    const custom = voiceLimits({ STT_MAX_SECONDS: "5", STT_MAX_BYTES_PER_SEC: "1000", STT_IDLE_TIMEOUT_MS: "250", JARVIS_WS_AUDIO_FRAMES_PER_SEC: "30", JARVIS_WS_AUDIO_FRAME_BURST: "10" } as NodeJS.ProcessEnv);
    assert.deepEqual([custom.maxUtteranceSeconds, custom.maxBytesPerSecond, custom.idleTimeoutMs, custom.audioFramesPerSecond, custom.audioFrameBurst], [5, 1000, 250, 30, 30]);
    assert.equal(voiceLimits({ STT_MAX_SECONDS: "abc" } as NodeJS.ProcessEnv).maxUtteranceSeconds, 60);
});

test("audio guard: a 16 kHz stream passes where the message bucket would reject, and has its own frame and byte budgets", () => {
    let t = 0;
    const now = () => t;
    const message = new FloodGuard({ ratePerSecond: 20, burst: 60, maxTurns: 4 }, now);
    const audio = new AudioGuard({ framesPerSecond: 200, frameBurst: 400, bytesPerSecond: 192000, byteBurst: 384000 }, now);
    let messageRejected = 0;
    let audioRejected = 0;
    for (let i = 0; i < 500; i++) {
        t += 20;
        if (message.check().action !== "allow") messageRejected++;
        if (audio.check(640).action !== "allow") audioRejected++;
    }
    assert.ok(messageRejected > 0);
    assert.equal(audioRejected, 0);

    const burst = new AudioGuard({ framesPerSecond: 5, frameBurst: 5, bytesPerSecond: 1000000, byteBurst: 2000000 }, () => 0);
    const verdicts = Array.from({ length: 8 }, () => burst.check(10).action);
    assert.deepEqual(verdicts, ["allow", "allow", "allow", "allow", "allow", "reject", "reject", "reject"]);

    const bytes = new AudioGuard({ framesPerSecond: 1000, frameBurst: 1000, bytesPerSecond: 1000, byteBurst: 2000 }, () => 0);
    assert.equal(bytes.check(1500).action, "allow");
    const over = bytes.check(1500);
    assert.equal(over.action, "reject");
    assert.ok(over.action === "reject" && over.retryAfterMs >= 900);

    const flood = new AudioGuard({ framesPerSecond: 1, frameBurst: 2, bytesPerSecond: 1000000, byteBurst: 2000000 }, () => 0);
    const actions = Array.from({ length: 6 }, () => flood.check(1).action);
    assert.ok(actions.includes("close"));
    assert.equal(flood.check(1).action, "drop");
});

test("model catalog: names, urls and path safety", () => {
    assert.ok(MODEL_CATALOG.length >= 4);
    for (const m of MODEL_CATALOG) {
        assert.match(m.url, /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/(asr|tts)-models\/.+\.tar\.bz2$/);
        assert.equal(m.url.includes(m.archive), true);
    }
    assert.equal(findModel("streaming-zipformer-en-20m")?.kind, "stt");
    assert.equal(findModel("missing"), undefined);
    const env = { JARVIS_DATA_DIR: "/data" } as NodeJS.ProcessEnv;
    assert.equal(modelDir("tts", "vits-piper-en_US-amy-low", env), "/data/voice/models/tts/vits-piper-en_US-amy-low");
    assert.equal(modelDir("stt", "/opt/model", env), "/opt/model");
    assert.throws(() => modelDir("stt", "../escape", env), /not a valid model name/);
    assert.equal(modelDir("stt", "x", { VOICE_MODEL_DIR: "/elsewhere" } as NodeJS.ProcessEnv), "/elsewhere/stt/x");
});

test("model download streams the archive, extracts it into the data dir and cleans up (fake network and extractor)", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-dl-"));
    const env = { JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv;
    const spec = findModel("vits-piper-en_US-amy-low")!;
    const requested: string[] = [];
    const fetchImpl: FetchFn = async (url) => {
        requested.push(url);
        return new Response(new Uint8Array(2048), { status: 200, headers: { "content-length": "2048" } });
    };
    const progress: number[] = [];
    const extract = async (archive: string, into: string) => {
        assert.ok(existsSync(archive));
        mkdirSync(join(into, spec.archive), { recursive: true });
        writeFileSync(join(into, spec.archive, "tokens.txt"), "x");
    };
    assert.equal(await isInstalled(spec, env), false);
    const result = await downloadModel(spec, { env, fetchImpl, extract, onProgress: (r) => progress.push(r) });
    assert.deepEqual(requested, [spec.url]);
    assert.equal(result.alreadyInstalled, false);
    assert.equal(result.path, join(root, "voice", "models", "tts", spec.archive));
    assert.ok(progress.length > 0 && progress[progress.length - 1] === 2048);
    assert.equal(existsSync(join(root, "voice", "models", ".downloads", `${spec.archive}.tar.bz2`)), false);
    assert.equal(await isInstalled(spec, env), true);
    const again = await downloadModel(spec, { env, fetchImpl, extract });
    assert.equal(again.alreadyInstalled, true);
    assert.equal(requested.length, 1);

    const other = findModel("kokoro-en-v0_19")!;
    await assert.rejects(downloadModel(other, { env, fetchImpl: async () => new Response("", { status: 404 }), extract }), /answered 404/);
    await assert.rejects(downloadModel(other, { env, fetchImpl, extract: async () => undefined }), /expected folder/);
});

test("jarvis voice: models list shows the catalog, an unknown model is a usage error and status prints the engines", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-voice-cli-"));
    const env = { JARVIS_DATA_DIR: root, JARVIS_ENV_PATH: join(root, ".env") } as NodeJS.ProcessEnv;
    const run = async (argv: string[]) => {
        let out = "";
        let err = "";
        const code = await main(argv, { ui: null, base: { env, envPath: join(root, ".env") }, stdout: (s) => { out += s; }, stderr: (s) => { err += s; } });
        return { code, out, err };
    };
    const list = await run(["voice", "models", "list", "--json"]);
    assert.equal(list.code, 0);
    const names = (JSON.parse(list.out).models as Array<{ name: string; installed: boolean }>).map(m => m.name);
    assert.ok(names.includes("streaming-zipformer-en-20m") && names.includes("vits-piper-en_US-amy-low"));
    const bad = await run(["voice", "models", "download", "nonexistent"]);
    assert.equal(bad.code, 2);
    assert.match(bad.err, /unknown model "nonexistent"/);
    const noName = await run(["voice", "models", "download"]);
    assert.equal(noName.code, 2);
    setSherpaLoader(() => null);
    const status = await run(["voice", "status", "--json"]);
    assert.equal(status.code, 0);
    const caps = JSON.parse(status.out);
    assert.equal(caps.stt.enabled, false);
    assert.equal(caps.tts.engines.length, 4);
    setSherpaLoader(null);
});
