import assert from "node:assert/strict";
import test, { afterEach, beforeEach, mock } from "node:test";
import { v4 as uuid } from "uuid";
import { decodeAudioFrame } from "../../shared/protocol";
import { extractFirstChunk, extractSentences, spokenWords } from "../voice/chunking";
import { clearFillerCache, SpeechSession } from "../voice/SpeechStreamer";
import { fillerPhrase, resetFillerRotation } from "../voice/fillers";
import { VoiceTurn, voiceFlowConfig, type VoiceFlowConfig } from "../voice/VoiceTurn";
import connectionManager from "../server/ws/ConnectionManager";
import type { SynthesisRequest, SynthesisStream, TtsEngine } from "../voice/types";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

class FakeTts implements TtsEngine {
    readonly id = "faketts";
    readonly label = "Fake";
    readonly kind = "local" as const;
    readonly streaming = true;
    readonly languages = ["en"];
    readonly formats = ["pcm_s16le" as const];
    requests: SynthesisRequest[] = [];
    bytesPerCall = 32000;
    delayMs = 0;
    async status() { return { available: true, reason: "fake" }; }
    async voices() { return []; }
    async synthesize(request: SynthesisRequest): Promise<SynthesisStream> {
        this.requests.push(request);
        const bytes = this.bytesPerCall;
        const delay = this.delayMs;
        return {
            format: "pcm_s16le",
            sampleRate: 16000,
            chunks: (async function* () {
                if (delay) await sleep(delay);
                if (request.signal.aborted) return;
                yield new Uint8Array(bytes).fill(2);
            })(),
        };
    }
}

interface Sent { id: string; data: string | Buffer }

let sent: Sent[] = [];

beforeEach(() => {
    sent = [];
    clearFillerCache();
    resetFillerRotation();
    mock.method(connectionManager, "send", (id: string, data: string | Buffer) => { sent.push({ id, data }); return true; });
    mock.method(connectionManager, "get", () => undefined);
});

afterEach(() => {
    mock.restoreAll();
});

function json(): Array<Record<string, any>> {
    return sent.filter(s => typeof s.data === "string").map(s => JSON.parse(s.data as string));
}

function audioFrames() {
    return sent.filter(s => typeof s.data !== "string").map(s => {
        const decoded = decodeAudioFrame(s.data as Buffer);
        assert.ok(decoded.ok);
        return decoded.ok ? decoded.frame : null;
    });
}

function session(engine: TtsEngine, onClosed = () => {}): SpeechSession {
    return new SpeechSession(uuid(), "client-1", engine, { format: "pcm_s16le" }, "end", onClosed);
}

test("the first chunk is a clause of at least four words, or a sentence of at least two", () => {
    assert.deepEqual(extractFirstChunk("Right, so the first thing is simple, and next"), { complete: "Right, so the first thing is simple, ", remainder: "and next" });
    assert.deepEqual(extractFirstChunk("Good morning, sir, the weather is mild. And"), { complete: "Good morning, sir, the weather is mild. ", remainder: "And" });
    assert.deepEqual(extractFirstChunk("Certainly, sir"), { complete: "", remainder: "Certainly, sir" });
    assert.deepEqual(extractFirstChunk("Yes. Quite so, sir."), { complete: "Yes. Quite so, sir.", remainder: "" });
    assert.deepEqual(extractFirstChunk("It is 3,000 meters"), { complete: "", remainder: "It is 3,000 meters" });
    assert.deepEqual(extractFirstChunk("The total is 3.5 percent"), { complete: "", remainder: "The total is 3.5 percent" });
    assert.deepEqual(extractFirstChunk("Hola, buenos días señor, hoy hace sol"), { complete: "Hola, buenos días señor, ", remainder: "hoy hace sol" });
});

test("later chunks stay sentence-level and spoken words are cut proportionally", () => {
    assert.deepEqual(extractSentences("One, two, three. Four, five"), { complete: "One, two, three. ", remainder: "Four, five" });
    assert.equal(spokenWords("one two three four", 0.5), "one two");
    assert.equal(spokenWords("one two three four", 0), "");
    assert.equal(spokenWords("one two three four", 5), "one two three four");
});

test("a speech session starts synthesis at the first clause instead of waiting for the sentence", async () => {
    const engine = new FakeTts();
    const s = session(engine);
    s.append("Right, so the first ");
    await sleep(5);
    assert.equal(engine.requests.length, 0);
    s.append("thing is simple, and next we will ");
    await sleep(20);
    assert.deepEqual(engine.requests.map(r => r.text), ["Right, so the first thing is simple,"]);
    s.append("go. Then a second sentence here. And the");
    await sleep(20);
    assert.deepEqual(engine.requests.map(r => r.text), ["Right, so the first thing is simple,", "and next we will go. Then a second sentence here."]);
    s.finish();
    await sleep(30);
    assert.equal(engine.requests.at(-1)!.text, "And the");
    assert.ok(s.firstChunkAt > 0);
});

test("spoken text follows the audio that was actually played, down to a word", async () => {
    const engine = new FakeTts();
    const s = session(engine);
    s.append("One two three four. Five six seven eight. ");
    await sleep(40);
    assert.equal(s.spokenText(), "One two three four. Five six seven eight.");
    assert.equal(s.spokenText(0), "");
    assert.equal(s.spokenText(1000), "One two three four.");
    assert.equal(s.spokenText(1500), "One two three four. Five six");
    assert.equal(s.spokenText(60000), "One two three four. Five six seven eight.");
});

test("cancelling reports what was spoken in tts_end and aborts the engine", async () => {
    const engine = new FakeTts();
    let closed = 0;
    const s = session(engine, () => { closed++; });
    s.append("One two three four. Five six seven eight. ");
    await sleep(40);
    const spoken = s.cancel(1500);
    assert.equal(spoken, "One two three four. Five six");
    assert.equal(s.spokenLastAtClose, "One two three four. Five six");
    const end = json().find(m => m.type === "tts_end")!;
    assert.equal(end.cancelled, true);
    assert.equal(end.spokenText, "One two three four. Five six");
    assert.equal(s.abort.signal.aborted, true);
    assert.equal(closed, 1);
    assert.equal(s.cancel(), "One two three four. Five six");
    assert.equal(json().filter(m => m.type === "tts_end").length, 1);
});

test("only the text of the final assistant message counts after a tool call", async () => {
    const engine = new FakeTts();
    const s = session(engine);
    s.append("Checking the calendar now, sir. ");
    await sleep(30);
    s.beginMessage();
    s.append("You have two meetings today. ");
    await sleep(30);
    assert.equal(s.spokenText(undefined, "all"), "Checking the calendar now, sir. You have two meetings today.");
    s.cancel();
    assert.equal(s.spokenLastAtClose, "You have two meetings today.");
    assert.equal(s.spokenAtClose, "Checking the calendar now, sir. You have two meetings today.");
});

test("a completed session reports its full text and sends no spokenText on a normal end", async () => {
    const engine = new FakeTts();
    const s = session(engine);
    s.append("All done, sir. ");
    s.finish();
    await sleep(40);
    const end = json().find(m => m.type === "tts_end")!;
    assert.equal(end.cancelled, undefined);
    assert.equal(end.spokenText, undefined);
    assert.equal(s.spokenAtClose, "All done, sir.");
    assert.ok(audioFrames().length >= 1);
});

test("fillers are cached per voice so the second one needs no synthesis, and they never count as spoken text", async () => {
    const engine = new FakeTts();
    const first = session(engine);
    assert.equal(first.enqueueFiller("One moment, sir."), true);
    await sleep(30);
    assert.equal(engine.requests.length, 1);
    assert.equal(first.spokenText(undefined, "all"), "");
    first.cancel();
    const second = session(engine);
    assert.equal(second.enqueueFiller("One moment, sir."), true);
    await sleep(30);
    assert.equal(engine.requests.length, 1);
    assert.ok(second.audioStarted);
    second.cancel();
});

test("a late filler is refused once audio has started or speech is queued", async () => {
    const engine = new FakeTts();
    const s = session(engine);
    s.append("The answer is simple, sir. ");
    assert.equal(s.enqueueFiller("One moment, sir."), false);
    await sleep(40);
    assert.equal(s.audioStarted, true);
    assert.equal(s.enqueueFiller("One moment, sir."), false);
    assert.equal(s.speakFillerNow("Still working on it, sir."), true);
    s.cancel();
});

test("the first-audio callback fires for the first audio and again for the first real speech after a filler", async () => {
    const engine = new FakeTts();
    const s = session(engine);
    const seen: boolean[] = [];
    s.onFirstAudio = info => seen.push(info.filler);
    s.enqueueFiller("One moment, sir.");
    await sleep(30);
    s.append("The answer is simple, sir. ");
    await sleep(30);
    assert.deepEqual(seen, [true, false]);
    s.cancel();
});

function stubSession(overrides: Record<string, unknown> = {}) {
    return { audioStarted: false, hasQueuedSpeech: false, speakingFor: Number.POSITIVE_INFINITY, firstChunkAt: 0, engineId: "stub", onFirstAudio: null as any, ...overrides };
}

function turn(userText: string, session: ReturnType<typeof stubSession> | undefined, config: Partial<VoiceFlowConfig>, said: string[], clock?: () => number, extra: Record<string, unknown> = {}, marks?: { stopAt: number; finalAt: number }): VoiceTurn {
    const full: VoiceFlowConfig = { fillers: true, lateMs: 30, toolMs: 30, stillMs: 90, confirm: true, ...config };
    return new VoiceTurn({
        requestId: "req-1",
        clientId: "client-1",
        conversationId: "conv-1",
        userText,
        session: () => session as any,
        say: text => { said.push(text); return true; },
        config: full,
        env: {},
        now: clock,
        ...extra,
    }, marks);
}

test("a late filler is spoken in the language of the owner when the first audio would be late", async () => {
    const said: string[] = [];
    const t = turn("What is on my calendar tomorrow?", stubSession(), {}, said);
    await sleep(60);
    t.end();
    assert.equal(said.length, 1);
    assert.match(said[0], /^(One moment|Right away|Let me see), sir\.$/);
    const spanish: string[] = [];
    const t2 = turn("¿Qué tengo mañana en mi agenda?", stubSession(), {}, spanish);
    await sleep(60);
    t2.end();
    assert.match(spanish[0], /^(Un momento|Enseguida|Déjame ver), señor\.$/);
});

test("no filler when the first token arrives in time, audio has started or speech is queued", async () => {
    const said: string[] = [];
    const quick = turn("Hello there", stubSession(), {}, said);
    quick.onFirstToken();
    const started = turn("Hello there", stubSession({ audioStarted: true }), {}, said);
    const queued = turn("Hello there", stubSession({ hasQueuedSpeech: true }), {}, said);
    await sleep(70);
    quick.end();
    started.end();
    queued.end();
    assert.deepEqual(said, []);
});

test("fillers can be switched off and a turn that ended never speaks one", async () => {
    const said: string[] = [];
    const off = turn("Hello there", stubSession(), { fillers: false }, said);
    const ended = turn("Hello there", stubSession(), {}, said);
    ended.end();
    await sleep(70);
    off.end();
    assert.deepEqual(said, []);
});

test("a tool running in silence gets a tool-aware filler, a still-working line once, and nothing if it finishes first", async () => {
    const said: string[] = [];
    const t = turn("What is on my calendar?", stubSession(), {}, said);
    t.onFirstToken();
    t.onToolStart("list_events");
    await sleep(60);
    assert.deepEqual(said, ["Checking your calendar, sir."]);
    await sleep(60);
    assert.deepEqual(said, ["Checking your calendar, sir.", "Still working on it, sir."]);
    t.onToolEnd();
    t.onToolStart("list_events");
    await sleep(150);
    t.end();
    assert.equal(said.filter(s => s.startsWith("Still")).length, 1);

    const fast: string[] = [];
    const quick = turn("What is on my calendar?", stubSession(), {}, fast);
    quick.onFirstToken();
    quick.onToolStart("list_events");
    quick.onToolEnd();
    await sleep(120);
    quick.end();
    assert.deepEqual(fast, []);
});

test("a tool does not trigger a filler while Jarvis is still talking", async () => {
    const said: string[] = [];
    const t = turn("What is on my calendar?", stubSession({ speakingFor: 5 }), {}, said);
    t.onFirstToken();
    t.onToolStart("get_weather");
    await sleep(70);
    t.end();
    assert.deepEqual(said, []);
});

test("tool fillers name the job and speak Spanish to a Spanish owner", () => {
    assert.equal(fillerPhrase("tool", "en", {}, "gmail_list_messages"), "Looking at your mail, sir.");
    assert.equal(fillerPhrase("tool", "es", {}, "get_weather"), "Consultando el tiempo, señor.");
    assert.equal(fillerPhrase("tool", "en", {}, "some_new_tool"), "Working on it, sir.");
    assert.equal(fillerPhrase("still", "es", {}), "Sigo con ello, señor.");
    assert.equal(fillerPhrase("tool", "en", { JARVIS_USER_TITLE: "" }, "web_search"), "Searching for that.");
});

test("the flow settings come from the environment with fillers and confirmation on by default", () => {
    assert.deepEqual(voiceFlowConfig({}), { fillers: true, lateMs: 900, toolMs: 700, stillMs: 6000, confirm: true });
    assert.deepEqual(voiceFlowConfig({ JARVIS_VOICE_FILLERS: "false", JARVIS_VOICE_FILLER_MS: "250", JARVIS_VOICE_TOOL_FILLER_MS: "100", JARVIS_VOICE_STILL_FILLER_MS: "2000", JARVIS_VOICE_CONFIRM: "0" }), { fillers: false, lateMs: 250, toolMs: 100, stillMs: 2000, confirm: false });
});

test("latency is measured from the end of speech through STT, first token, first chunk and first audio", () => {
    let now = 10_000;
    const sess = stubSession({ firstChunkAt: 10_600, engineId: "kokoro" });
    const t = turn("Hello", sess, { fillers: false }, [], () => now, { model: "fake-fast", latency: true }, { stopAt: 10_000 - 180, finalAt: 10_000 - 60 });
    now = 10_400;
    t.onFirstToken();
    now = 10_900;
    t.onAudio(true);
    now = 11_300;
    t.onAudio(false);
    const timings = t.timings();
    assert.equal(timings.sttFinalMs, 120);
    assert.equal(timings.chatStartMs, 180);
    assert.equal(timings.firstTokenMs, 580);
    assert.equal(timings.firstChunkMs, 780);
    assert.equal(timings.firstAudioMs, 1080);
    assert.equal(timings.contentAudioMs, 1480);
    assert.equal(timings.filler, true);
    assert.equal(timings.model, "fake-fast");
    assert.equal(timings.engine, "kokoro");
    const latency = json().find(m => m.type === "latency")!;
    assert.equal(latency.requestId, "req-1");
    assert.equal(latency.firstAudioMs, 1080);
    assert.equal(latency.contentAudioMs, 1480);
    assert.equal(json().filter(m => m.type === "latency").length, 1);
    t.end();
});

test("the latency message is only sent to clients that asked for it", () => {
    let now = 5000;
    const t = turn("Hello", stubSession(), { fillers: false }, [], () => now);
    now = 5300;
    t.onFirstToken();
    now = 5600;
    t.onAudio(false);
    assert.equal(json().filter(m => m.type === "latency").length, 0);
    assert.equal(t.timings().contentAudioMs, 600);
    t.end();
});
