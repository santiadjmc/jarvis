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
import { EnergyVad } from "../voice/engines/energyVad";
import { SherpaStt, detectSttFamily, findTransducerFiles, findWhisperFiles } from "../voice/engines/sherpaStt";
import { SherpaTts, buildTtsModelConfig } from "../voice/engines/sherpaTts";
import { detectLanguage, normalizeLanguage, pickVoice } from "../voice/language";
import { WhisperCppStt } from "../voice/engines/whisperCppStt";
import { DEFAULT_STT_MODEL, DEFAULT_TTS_MODEL, KOKORO_V1_VOICES, MODEL_CATALOG, findModel, modelDir } from "../voice/models";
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
    const auto = engine.open(sttOptions());
    auto.push(Buffer.alloc(64));
    await auto.finish();
    assert.equal((calls[1].init.body as FormData).get("language"), "auto");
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
    assert.equal(opus.searchParams.get("language"), "multi");
    assert.equal(new URL(deepgramUrl("wss://x", "enhanced", { sampleRate: 16000, encoding: "pcm_s16le" })).searchParams.has("language"), false);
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

interface FakeSherpaLog {
    ttsConfigs: any[];
    ttsJobs: Array<{ text: string; sid: number }>;
    recognizerConfigs: any[];
    offlineConfigs: any[];
}

function installFakeSherpa(): FakeSherpaLog {
    const log: FakeSherpaLog = { ttsConfigs: [], ttsJobs: [], recognizerConfigs: [], offlineConfigs: [] };
    class FakeOnline {
        text = "";
        ready = 0;
        constructor(config: unknown) { log.recognizerConfigs.push(config); }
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
    class FakeOffline {
        constructor(config: unknown) { log.offlineConfigs.push(config); }
        createStream() {
            return { samples: 0, acceptWaveform(w: { samples: Float32Array }) { this.samples = w.samples.length; } };
        }
        async decodeAsync(stream: { samples: number }) { (stream as any).text = `segment of ${stream.samples}`; }
        getResult(stream: { text?: string }) { return { text: stream.text ?? "" }; }
    }
    class FakeTts {
        sampleRate = 22050;
        constructor(config: unknown) { log.ttsConfigs.push(config); }
        generateAsync(job: { text: string; sid: number; onProgress: (i: { samples: Float32Array }) => number }) {
            log.ttsJobs.push({ text: job.text, sid: job.sid });
            job.onProgress({ samples: new Float32Array([0, 0.5]) });
            job.onProgress({ samples: new Float32Array([-0.5, 1]) });
            return Promise.resolve({ samples: new Float32Array(0) });
        }
    }
    setSherpaLoader(() => ({ OnlineRecognizer: FakeOnline as any, OfflineRecognizer: FakeOffline as any, OfflineTts: FakeTts as any }));
    return log;
}

function makeModel(root: string, kind: "stt" | "tts", name: string, files: string[]): string {
    const dir = modelDir(kind, name, { JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv);
    mkdirSync(dir, { recursive: true });
    for (const f of files) writeFileSync(join(dir, f), "x");
    return dir;
}

const TRANSDUCER_FILES = ["encoder-epoch-99-avg-1.onnx", "encoder-epoch-99-avg-1.int8.onnx", "decoder-epoch-99-avg-1.onnx", "joiner-epoch-99-avg-1.int8.onnx", "tokens.txt"];
const WHISPER_FILES = ["base-encoder.onnx", "base-encoder.int8.onnx", "base-decoder.onnx", "base-decoder.int8.onnx", "base-tokens.txt"];

function loudBurst(seconds: number, sampleRate = 16000): Buffer {
    const out = Buffer.alloc(Math.round(seconds * sampleRate) * 2);
    for (let i = 0; i < out.length / 2; i++) out.writeInt16LE(Math.round(Math.sin(i / 8) * 12000), i * 2);
    return out;
}

test("sherpa streaming STT emits partials from the loaded module and reports missing models and a missing module", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-sherpa-"));
    const env = { JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv;
    const sttDir = makeModel(root, "stt", "streaming-zipformer-en-20m", TRANSDUCER_FILES);
    const files = findTransducerFiles(sttDir)!;
    assert.match(files.encoder, /encoder-epoch-99-avg-1\.int8\.onnx$/);
    assert.match(files.decoder, /decoder-epoch-99-avg-1\.onnx$/);

    setSherpaLoader(() => null);
    const stt = new SherpaStt({ model: "streaming-zipformer-en-20m", env });
    assert.match((await stt.status()).reason, /not installed/);
    assert.throws(() => stt.open(sttOptions()), /sherpa-onnx-node/);

    installFakeSherpa();
    const status = await stt.status();
    assert.equal(status.available, true);
    assert.match(status.reason, /streaming-zipformer-en-20m \(en, streaming\)/);
    assert.deepEqual(stt.languages, ["en"]);
    assert.equal(stt.streaming, true);
    const opts = sttOptions();
    const stream = stt.open(opts);
    stream.push(Buffer.alloc(640));
    assert.deepEqual(opts.partials, ["Hello"]);
    assert.equal(await stream.finish(), "Hello world");
    assert.deepEqual(opts.partials, ["Hello", "Hello world"]);

    const empty = new SherpaStt({ model: "whisper-base", env: { JARVIS_DATA_DIR: mkdtempSync(join(tmpdir(), "jarvis-empty-")) } as NodeJS.ProcessEnv });
    const missing = await empty.status();
    assert.equal(missing.available, false);
    assert.match(missing.reason, /jarvis voice models download whisper-base/);
    setSherpaLoader(null);
});

test("sherpa STT: an offline Whisper model is VAD-segmented, final-only and reports partials as unsupported", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-whisper-"));
    const env = { JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv;
    const dir = makeModel(root, "stt", "whisper-base", WHISPER_FILES);
    assert.match(findWhisperFiles(dir)!.encoder, /base-encoder\.int8\.onnx$/);
    assert.equal(detectSttFamily(dir), "whisper");
    const log = installFakeSherpa();
    const stt = new SherpaStt({ model: "whisper-base", env });
    assert.deepEqual(await stt.models!(), [{ id: "whisper-base", languages: ["*"], streaming: false, partials: false, default: true }]);
    assert.equal(stt.streaming, false);
    assert.match((await stt.status()).reason, /whisper-base \(multilingual, final only\)/);

    const opts = sttOptions({ language: "es-MX" });
    const stream = stt.open(opts);
    const silence = Buffer.alloc(16000 * 2 * 1);
    stream.push(silence);
    stream.push(loudBurst(1));
    stream.push(silence);
    stream.push(loudBurst(0.8));
    stream.push(silence);
    const text = await stream.finish();
    assert.match(text, /^segment of \d+ segment of \d+$/);
    assert.deepEqual(opts.partials, []);
    assert.equal(log.offlineConfigs.length, 1);
    assert.equal(log.offlineConfigs[0].modelConfig.whisper.language, "es");
    assert.equal(log.offlineConfigs[0].modelConfig.whisper.task, "transcribe");
    assert.equal(opts.errors.length, 0);

    const auto = stt.open(sttOptions({ language: undefined }));
    auto.push(loudBurst(0.6));
    await auto.finish();
    assert.equal(log.offlineConfigs[1].modelConfig.whisper.language, "");
    setSherpaLoader(null);
});

test("sherpa STT language routing: the preferred model wins when it covers the language, others fill the gaps", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-route-"));
    const env = { JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv;
    makeModel(root, "stt", "whisper-base", WHISPER_FILES);
    makeModel(root, "stt", "streaming-zipformer-en-20m", TRANSDUCER_FILES);
    installFakeSherpa();
    const english = new SherpaStt({ model: "streaming-zipformer-en-20m", env });
    assert.equal(english.choose(undefined)?.name, "streaming-zipformer-en-20m");
    assert.equal(english.choose("en")?.name, "streaming-zipformer-en-20m");
    assert.equal(english.choose("es")?.name, "whisper-base");
    assert.equal(english.choose("zh")?.name, "whisper-base");
    assert.equal(english.streaming, true);
    const multilingual = new SherpaStt({ model: "whisper-base", env });
    assert.equal(multilingual.choose(undefined)?.name, "whisper-base");
    assert.equal(multilingual.choose("en")?.name, "whisper-base");
    assert.equal(multilingual.choose("es")?.name, "whisper-base");
    assert.equal(multilingual.streaming, false);
    assert.deepEqual((await multilingual.models!()).map(m => [m.id, m.partials, m.default]), [["streaming-zipformer-en-20m", true, false], ["whisper-base", false, true]]);

    const onlyEnglish = mkdtempSync(join(tmpdir(), "jarvis-route-en-"));
    makeModel(onlyEnglish, "stt", "streaming-zipformer-en-20m", TRANSDUCER_FILES);
    const limited = new SherpaStt({ model: "streaming-zipformer-en-20m", env: { JARVIS_DATA_DIR: onlyEnglish } as NodeJS.ProcessEnv });
    assert.equal(limited.choose("es"), null);
    assert.throws(() => limited.open(sttOptions({ language: "es" })), /handles this request for language "es".*whisper-base/);
    setSherpaLoader(null);
});

test("energy VAD cuts speech into segments at pauses and ignores noise and blips", () => {
    const rate = 16000;
    const segments: number[] = [];
    const vad = new EnergyVad(rate);
    const speech = (seconds: number) => {
        const f = new Float32Array(Math.round(rate * seconds));
        for (let i = 0; i < f.length; i++) f[i] = Math.sin(i / 8) * 0.4;
        return f;
    };
    const quiet = (seconds: number) => {
        const f = new Float32Array(Math.round(rate * seconds));
        for (let i = 0; i < f.length; i++) f[i] = (Math.sin(i * 12.9898) % 1) * 0.002;
        return f;
    };
    const sink = (s: Float32Array) => segments.push(s.length / rate);
    vad.accept(quiet(1), sink);
    vad.accept(speech(1), sink);
    vad.accept(quiet(1), sink);
    vad.accept(speech(0.05), sink);
    vad.accept(quiet(1), sink);
    vad.accept(speech(0.5), sink);
    vad.flush(sink);
    assert.equal(segments.length, 2);
    assert.ok(segments[0] > 1 && segments[0] < 1.8);
    assert.ok(segments[1] > 0.5 && segments[1] < 1.2);

    const tooLong: number[] = [];
    const bounded = new EnergyVad(rate, { maxSegmentMs: 2000 });
    bounded.accept(speech(5), (s) => tooLong.push(s.length / rate));
    assert.ok(tooLong.length >= 2 && tooLong.every(l => l <= 2.05));
});

test("language helpers: normalize codes, detect Spanish versus English, pick a voice by language with env overrides", () => {
    assert.equal(normalizeLanguage("es-MX"), "es");
    assert.equal(normalizeLanguage("EN_us"), "en");
    assert.equal(normalizeLanguage("auto"), undefined);
    assert.equal(normalizeLanguage(""), undefined);
    assert.equal(normalizeLanguage(undefined), undefined);
    assert.equal(normalizeLanguage("123"), undefined);
    assert.equal(detectLanguage("Hola, ¿cómo estás? Me alegra verte, tengo una idea para ti."), "es");
    assert.equal(detectLanguage("Claro, puedo ayudarte con eso."), "es");
    assert.equal(detectLanguage("¡Gracias!"), "es");
    assert.equal(detectLanguage("Sure, I can help you with that. It is done."), "en");
    assert.equal(detectLanguage("The weather is fine and you can go outside."), "en");
    assert.equal(detectLanguage("Bonjour, je suis très content de vous voir."), "fr");
    assert.equal(detectLanguage("12345 !!!"), undefined);
    assert.equal(detectLanguage(""), undefined);
    const voices = [{ id: "en-a", name: "A", language: "en" }, { id: "es-a", name: "B", language: "es" }, { id: "es-b", name: "C", language: "es" }, { id: "any", name: "D" }];
    assert.equal(pickVoice(voices, "es", {} as NodeJS.ProcessEnv), "es-a");
    assert.equal(pickVoice(voices, "en", {} as NodeJS.ProcessEnv), "en-a");
    assert.equal(pickVoice(voices, "fr", {} as NodeJS.ProcessEnv), undefined);
    assert.equal(pickVoice(voices, undefined, {} as NodeJS.ProcessEnv), undefined);
    assert.equal(pickVoice(voices, "es", { TTS_VOICE_ES: "es-b" } as NodeJS.ProcessEnv), "es-b");
    assert.equal(pickVoice([], "es", { TTS_VOICE_ES: "nova" } as NodeJS.ProcessEnv), "nova");
});

test("the default voice per language is George in English and Alex in Spanish, and either can be configured", () => {
    const model = "kokoro-int8-multi-lang-v1_0";
    const voices = [
        { id: `${model}:af_heart`, name: "heart", language: "en" },
        { id: `${model}:ef_dora`, name: "dora", language: "es" },
        { id: `${model}:bm_george`, name: "george", language: "en" },
        { id: `${model}:em_alex`, name: "alex", language: "es" },
        { id: `${model}:em_santa`, name: "santa", language: "es" },
    ];
    const none = {} as NodeJS.ProcessEnv;
    assert.equal(pickVoice(voices, "en", none), `${model}:bm_george`);
    assert.equal(pickVoice(voices, "es", none), `${model}:em_alex`);
    assert.equal(pickVoice(voices, "es", { TTS_VOICE_ES: "ef_dora" } as NodeJS.ProcessEnv), `${model}:ef_dora`);
    assert.equal(pickVoice(voices, "en", { TTS_VOICE_EN: `${model}:af_heart` } as NodeJS.ProcessEnv), `${model}:af_heart`);
    assert.equal(pickVoice(voices.filter(v => v.id.endsWith("ef_dora") || v.id.endsWith("em_santa")), "es", none), `${model}:ef_dora`);
});

test("sherpa TTS offers every installed voice with its language and routes Spanish and English to the right model", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-tts-"));
    const env = { JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv;
    const kokoro = makeModel(root, "tts", "kokoro-int8-multi-lang-v1_0", ["model.int8.onnx", "tokens.txt", "voices.bin", "lexicon-us-en.txt", "lexicon-gb-en.txt", "lexicon-zh.txt"]);
    makeModel(root, "tts", "vits-piper-es_MX-claude-high", ["es_MX-claude-high.onnx", "tokens.txt"]);
    const config = buildTtsModelConfig(kokoro, "es") as any;
    assert.equal(config.kokoro.lang, "es");
    assert.equal(config.kokoro.lexicon, undefined);
    const american = buildTtsModelConfig(kokoro, "en-us") as any;
    assert.match(american.kokoro.lexicon, /lexicon-us-en\.txt,.*lexicon-zh\.txt$/);
    assert.equal(american.kokoro.lexicon.includes("lexicon-gb-en.txt"), false);
    const rp = buildTtsModelConfig(kokoro, "en-gb-x-rp") as any;
    assert.match(rp.kokoro.lexicon, /lexicon-gb-en\.txt/);
    assert.equal(rp.kokoro.lexicon.includes("lexicon-us-en.txt"), false);
    const log = installFakeSherpa();
    const tts = new SherpaTts({ model: "kokoro-int8-multi-lang-v1_0", env });
    const voices = await tts.voices();
    assert.equal(voices.length, 55);
    assert.equal(voices[0].id, "kokoro-int8-multi-lang-v1_0:bm_george");
    assert.equal(voices[voices.length - 1].id, "vits-piper-es_MX-claude-high");
    assert.equal(pickVoice(voices, "es", {} as NodeJS.ProcessEnv), "kokoro-int8-multi-lang-v1_0:em_alex");
    assert.equal(pickVoice(voices, "en", {} as NodeJS.ProcessEnv), "kokoro-int8-multi-lang-v1_0:bm_george");
    assert.ok(tts.languages.includes("es") && tts.languages.includes("en"));
    const signal = new AbortController().signal;
    const spanish = await tts.synthesize({ text: "Hola.", voice: "kokoro-int8-multi-lang-v1_0:ef_dora", format: "pcm_s16le", signal });
    await drain(spanish.chunks);
    assert.deepEqual(log.ttsJobs[0], { text: "Hola.", sid: 28 });
    assert.equal(log.ttsConfigs[0].model.kokoro.lang, "es");
    const english = await tts.synthesize({ text: "Hi.", voice: "kokoro-int8-multi-lang-v1_0:af_heart", format: "pcm_s16le", signal });
    await drain(english.chunks);
    assert.deepEqual(log.ttsJobs[1], { text: "Hi.", sid: 3 });
    assert.equal(log.ttsConfigs[1].model.kokoro.lang, "en-us");
    assert.equal(log.ttsConfigs[1].model.kokoro.lexicon.includes("lexicon-gb-en.txt"), false);
    const vits = await tts.synthesize({ text: "Buenas.", voice: "vits-piper-es_MX-claude-high", format: "pcm_s16le", signal });
    await drain(vits.chunks);
    assert.ok("vits" in log.ttsConfigs[2].model);
    const fallback = await tts.synthesize({ text: "Default.", format: "pcm_s16le", signal });
    assert.equal(fallback.voice, "kokoro-int8-multi-lang-v1_0:bm_george");
    const british = await tts.synthesize({ text: "Good evening, sir.", voice: "kokoro-int8-multi-lang-v1_0:bm_george", format: "pcm_s16le", signal });
    await drain(british.chunks);
    assert.deepEqual(log.ttsJobs.at(-1), { text: "Good evening, sir.", sid: 26 });
    const lastConfig = log.ttsConfigs.at(-1).model.kokoro;
    assert.equal(lastConfig.lang, "en-gb-x-rp");
    assert.ok(lastConfig.lexicon.includes("lexicon-gb-en.txt"));
    assert.equal(lastConfig.lexicon.includes("lexicon-us-en.txt"), false);
    await assert.rejects(tts.synthesize({ text: "x", voice: "../../etc", format: "pcm_s16le", signal }), /unknown voice/);
    setSherpaLoader(null);
});

test("model catalog is well-formed: unique names, real licences, one recommendation per kind, Spanish coverage", () => {
    const names = new Set<string>();
    for (const m of MODEL_CATALOG) {
        assert.ok(!names.has(m.name), `duplicate ${m.name}`);
        names.add(m.name);
        assert.match(m.name, /^[a-z0-9][a-z0-9._-]*$/i);
        assert.ok(m.license.length > 0 && !/\b(NC|non-?commercial)\b/i.test(m.license), `${m.name} licence ${m.license}`);
        assert.ok(m.sizeMb > 0 && m.languages.length > 0 && m.description.length > 0);
        assert.ok(["transducer", "whisper", "vits", "kokoro"].includes(m.family));
        assert.equal(m.kind === "stt", m.family === "transducer" || m.family === "whisper");
        assert.equal(m.family === "whisper" ? m.streaming : true, m.family === "whisper" ? false : true);
        assert.equal(m.family === "transducer" ? m.streaming : true, true);
    }
    for (const kind of ["stt", "tts"] as const) {
        assert.equal(MODEL_CATALOG.filter(m => m.kind === kind && m.recommended).length, 1);
    }
    const recommendedStt = MODEL_CATALOG.find(m => m.kind === "stt" && m.recommended)!;
    assert.deepEqual([recommendedStt.name, recommendedStt.languages, recommendedStt.streaming], ["whisper-base", ["*"], false]);
    assert.equal(DEFAULT_STT_MODEL, recommendedStt.name);
    assert.equal(DEFAULT_TTS_MODEL, MODEL_CATALOG.find(m => m.kind === "tts" && m.recommended)!.name);
    const fast = findModel("streaming-zipformer-en-20m")!;
    assert.deepEqual([fast.languages, fast.streaming], [["en"], true]);
    assert.ok(MODEL_CATALOG.filter(m => m.kind === "stt" && m.languages.includes("*")).length >= 3);
    assert.ok(MODEL_CATALOG.filter(m => m.kind === "tts" && m.languages.includes("es")).length >= 4);
    assert.ok(findModel("kokoro-int8-multi-lang-v1_0")!.languages.includes("es"));
    assert.ok(!MODEL_CATALOG.some(m => /ryan|amy/.test(m.name)));
    const byId = Object.fromEntries(KOKORO_V1_VOICES.map(v => [v.id, v]));
    assert.deepEqual([byId.ef_dora.sid, byId.ef_dora.language, byId.em_alex.sid, byId.em_santa.sid, byId.em_santa.language, byId.af_heart.sid, byId.af_heart.language], [28, "es", 29, 53, "es", 3, "en"]);
    assert.deepEqual(KOKORO_V1_VOICES.map(v => v.sid), Array.from({ length: 54 }, (_, i) => i));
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

test("registry capabilities list sherpa models with partials unsupported for offline ones and the spoken languages of every voice", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-caps-"));
    makeModel(root, "stt", "whisper-base", WHISPER_FILES);
    makeModel(root, "stt", "streaming-zipformer-en-20m", TRANSDUCER_FILES);
    makeModel(root, "tts", "vits-piper-es_MX-claude-high", ["es_MX-claude-high.onnx", "tokens.txt"]);
    installFakeSherpa();
    const registry = new VoiceRegistry({ STT_ENABLED: "1", STT_ENGINE: "sherpa", TTS_ENABLED: "1", TTS_ENGINE: "sherpa", TTS_SHERPA_MODEL: "vits-piper-es_MX-claude-high", JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv);
    const caps = await registry.capabilities({ stt: true, tts: true });
    const sherpa = caps.stt!.engines.find(e => e.id === "sherpa")!;
    assert.equal(sherpa.available, true);
    assert.equal(sherpa.streaming, false);
    assert.deepEqual(sherpa.languages, ["*", "en"]);
    assert.deepEqual(sherpa.models!.map(m => [m.id, m.streaming, m.partials, m.default]), [["streaming-zipformer-en-20m", true, true, false], ["whisper-base", false, false, true]]);
    const tts = caps.tts!.engines.find(e => e.id === "sherpa")!;
    assert.deepEqual(tts.languages, ["es"]);
    assert.deepEqual(tts.voices, [{ id: "vits-piper-es_MX-claude-high", name: "vits-piper-es_MX-claude-high", language: "es" }]);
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
    assert.equal(modelDir("tts", "vits-piper-es_MX-claude-high", env), "/data/voice/models/tts/vits-piper-es_MX-claude-high");
    assert.equal(modelDir("stt", "/opt/model", env), "/opt/model");
    assert.throws(() => modelDir("stt", "../escape", env), /not a valid model name/);
    assert.equal(modelDir("stt", "x", { VOICE_MODEL_DIR: "/elsewhere" } as NodeJS.ProcessEnv), "/elsewhere/stt/x");
});

test("model download streams the archive, extracts it into the data dir and cleans up (fake network and extractor)", async () => {
    const root = mkdtempSync(join(tmpdir(), "jarvis-dl-"));
    const env = { JARVIS_DATA_DIR: root } as NodeJS.ProcessEnv;
    const spec = findModel("vits-piper-es_MX-claude-high")!;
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

    const other = findModel("kokoro-int8-multi-lang-v1_0")!;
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
    assert.ok(names.includes("whisper-base") && names.includes("streaming-zipformer-en-20m") && names.includes("vits-piper-es_MX-claude-high"));
    const rows = JSON.parse(list.out).models as Array<{ name: string; languages: string[]; sizeMb: number; streaming: boolean; license: string; recommended: boolean }>;
    const base = rows.find(r => r.name === "whisper-base")!;
    assert.deepEqual([base.languages, base.streaming, base.license, base.recommended], [["*"], false, "MIT", true]);
    assert.ok(rows.every(r => r.license && r.sizeMb > 0));
    const human = await run(["voice", "models", "list"]);
    assert.match(human.out, /LANGUAGES\s+SIZE\s+STREAMING\s+LICENSE\s+INSTALLED/);
    assert.match(human.out, /whisper-base \*\s+stt\s+multilingual\s+198 MB\s+no\s+MIT/);
    assert.match(human.out, /streaming-zipformer-en-20m\s+stt\s+en\s+128 MB\s+yes\s+Apache-2\.0/);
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
