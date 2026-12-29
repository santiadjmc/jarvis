import { afterEach, describe, expect, it, vi } from "vitest";
import { createUiStore } from "@/state/uiStore";
import { createVoiceStore, NO_SPEECH } from "@/state/voiceStore";
import { DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import { createFakeVoice, MODELS } from "@/test/fakeVoice";
import type { FakeVoiceOptions } from "@/test/fakeVoice";

const storage: PrefsStorage = { load: async () => DEFAULT_PREFS, save: async () => undefined };

function setup(options: FakeVoiceOptions = {}, serverCanSpeak = true) {
  const fake = createFakeVoice(options);
  const ui = createUiStore(storage);
  const store = createVoiceStore({ api: fake.api, ui, serverCanSpeak: () => serverCanSpeak });
  return { fake, ui, store };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("voice settings", () => {
  it("loads the saved settings, devices and models", async () => {
    const { store, fake } = setup({ settings: { wakeEnabled: true, location: "server" } });
    await store.getState().load();
    expect(store.getState().settings).toMatchObject({ wakeEnabled: true, location: "server" });
    expect(store.getState().models).toHaveLength(MODELS.length);
    expect(store.getState().devices.inputs).toHaveLength(2);
    expect(fake.api.settings).toHaveBeenCalled();
  });

  it("saves a change through the bridge and keeps what the native side returns", async () => {
    const { store, fake } = setup();
    await store.getState().load();
    const ok = await store.getState().update({ location: "server", pttEnabled: false });
    expect(ok).toBe(true);
    expect(fake.api.setSettings).toHaveBeenCalledWith({ location: "server", pttEnabled: false });
    expect(store.getState().settings.location).toBe("server");
    expect(fake.settings().pttEnabled).toBe(false);
  });

  it("shows the change at once and rolls it back when saving fails", async () => {
    const { store } = setup({ updateError: { code: "hotkey_in_use", message: "Taken." } });
    await store.getState().load();
    const pending = store.getState().update({ talkShortcut: "Ctrl+Alt+T" });
    expect(store.getState().settings.talkShortcut).toBe("Ctrl+Alt+T");
    expect(await pending).toBe(false);
    expect(store.getState().settings.talkShortcut).toBeNull();
    expect(store.getState().error).toBe("Taken.");
  });

  it("adopts a persisted settings object after a restart", async () => {
    const first = setup();
    await first.store.getState().update({ wakePhrase: "Computer", speakMode: "always" });
    const second = setup({ settings: first.fake.settings() });
    await second.store.getState().load();
    expect(second.store.getState().settings).toMatchObject({
      wakePhrase: "Computer",
      speakMode: "always",
    });
  });
});

describe("speaking plan", () => {
  it("never speaks when the mode is never", async () => {
    const { store } = setup({ settings: { speakMode: "never" } });
    await store.getState().load();
    expect(store.getState().plan(true)).toEqual(NO_SPEECH);
    expect(store.getState().plan(false)).toEqual(NO_SPEECH);
  });

  it("speaks only voice turns in the default mode, on this computer", async () => {
    const { store } = setup();
    await store.getState().load();
    expect(store.getState().plan(true)).toEqual({ serverSpeech: null, local: true });
    expect(store.getState().plan(false)).toEqual(NO_SPEECH);
  });

  it("speaks typed turns too when set to always", async () => {
    const { store } = setup({ settings: { speakMode: "always" } });
    await store.getState().load();
    expect(store.getState().plan(false)).toEqual({ serverSpeech: null, local: true });
  });

  it("asks the server to speak in server mode and passes the chosen engine and voice", async () => {
    const { store } = setup({
      settings: {
        location: "server",
        serverTtsEngine: "piper",
        serverTtsVoice: "amy",
        language: "en",
      },
    });
    await store.getState().load();
    expect(store.getState().plan(true)).toEqual({
      local: false,
      serverSpeech: { engine: "piper", voice: "amy", language: "en" },
    });
  });

  it("does not ask a server without speech to speak", async () => {
    const { store } = setup({ settings: { location: "server" } }, false);
    await store.getState().load();
    expect(store.getState().plan(true)).toEqual(NO_SPEECH);
  });
});

describe("events", () => {
  it("drives the core listening flag and level", async () => {
    const { store, fake, ui } = setup();
    const stop = store.getState().start();
    await vi.waitFor(() => expect(store.getState().loaded).toBe(true));
    fake.emitState({ phase: "listening", source: "talk", micLive: true });
    expect(ui.getState().coreInput.listening).toBe(true);
    fake.emit({ type: "level", level: 0.6, speaking: false });
    expect(ui.getState().coreInput.level).toBe(0.6);
    fake.emitState({ phase: "speaking" });
    expect(ui.getState().coreInput).toMatchObject({ listening: false, speaking: true });
    fake.emit({ type: "level", level: 0.3, speaking: true });
    expect(ui.getState().coreInput.level).toBe(0.3);
    fake.emitState({ phase: "off" });
    expect(ui.getState().coreInput).toMatchObject({ listening: false, speaking: false, level: 0 });
    stop();
  });

  it("keeps partial text only while listening and records the final turn", async () => {
    const { store, fake } = setup();
    const stop = store.getState().start();
    await vi.waitFor(() => expect(store.getState().loaded).toBe(true));
    fake.emitState({ phase: "listening", source: "wake" });
    fake.emit({ type: "partial", turn: 1, text: "what ti", source: "wake" });
    expect(store.getState().partial).toBe("what ti");
    fake.emit({
      type: "final",
      turn: 1,
      text: "what time",
      source: "wake",
      latencyMs: 120,
      language: "en",
    });
    expect(store.getState().partial).toBe("");
    expect(store.getState().lastFinal).toMatchObject({ turn: 1, text: "what time" });
    stop();
  });

  it("keeps the language heard with the final turn", async () => {
    const { store, fake } = setup();
    const stop = store.getState().start();
    await vi.waitFor(() => expect(store.getState().loaded).toBe(true));
    fake.emit({
      type: "final",
      turn: 2,
      text: "¿qué hora es?",
      source: "talk",
      latencyMs: 90,
      language: "es",
    });
    expect(store.getState().lastFinal).toMatchObject({ turn: 2, language: "es" });
    stop();
  });

  it("collects the result of the microphone test", async () => {
    const { store, fake } = setup();
    const stop = store.getState().start();
    await vi.waitFor(() => expect(store.getState().loaded).toBe(true));
    await store.getState().testListen();
    expect(store.getState().testing).toBe(true);
    fake.emit({
      type: "final",
      turn: 4,
      text: "hello there",
      source: "test",
      latencyMs: 90,
      language: "en",
    });
    expect(store.getState().testing).toBe(false);
    expect(store.getState().testResult).toBe("hello there");
    stop();
  });

  it("surfaces notices and clears the test state", async () => {
    const { store, fake } = setup();
    const stop = store.getState().start();
    await vi.waitFor(() => expect(store.getState().loaded).toBe(true));
    await store.getState().testListen();
    fake.emit({ type: "notice", code: "mic_permission", message: "Denied", source: "test" });
    expect(store.getState().notice).toMatchObject({ code: "mic_permission", message: "Denied" });
    expect(store.getState().testing).toBe(false);
    store.getState().dismissNotice();
    expect(store.getState().notice).toBeNull();
    stop();
  });

  it("tracks model downloads and refreshes the list when one finishes", async () => {
    const { store, fake } = setup();
    const stop = store.getState().start();
    await vi.waitFor(() => expect(store.getState().loaded).toBe(true));
    await store.getState().downloadModel("whisper-tiny-en");
    expect(fake.api.downloadModel).toHaveBeenCalledWith("whisper-tiny-en");
    expect(store.getState().progress["whisper-tiny-en"]).toMatchObject({ state: "downloading" });
    fake.emitProgress({
      id: "whisper-tiny-en",
      state: "downloading",
      received: 59_000_000,
      total: 118_000_000,
      error: null,
    });
    expect(store.getState().progress["whisper-tiny-en"].received).toBe(59_000_000);
    const before = vi.mocked(fake.api.models).mock.calls.length;
    fake.emitProgress({
      id: "whisper-tiny-en",
      state: "ready",
      received: 1,
      total: 1,
      error: null,
    });
    expect(store.getState().progress["whisper-tiny-en"]).toBeUndefined();
    await vi.waitFor(() =>
      expect(vi.mocked(fake.api.models).mock.calls.length).toBeGreaterThan(before),
    );
    stop();
  });

  it("keeps a failed download visible", async () => {
    const { store, fake } = setup();
    const stop = store.getState().start();
    await vi.waitFor(() => expect(store.getState().loaded).toBe(true));
    fake.emitProgress({
      id: "kokoro-en",
      state: "failed",
      received: 0,
      total: 0,
      error: "download failed: the server answered 404",
    });
    expect(store.getState().progress["kokoro-en"]).toMatchObject({ state: "failed" });
    stop();
  });

  it("passes the control actions to the native side", async () => {
    const { store, fake } = setup();
    await store.getState().load();
    await store.getState().pause(true);
    await store.getState().meter(true);
    await store.getState().playSample();
    store.getState().stopSpeaking();
    store.getState().cancel();
    store.getState().speak("Hello");
    await store.getState().cancelModel("kokoro-en");
    await store.getState().removeModel("piper-lessac");
    expect(fake.api.pause).toHaveBeenCalledWith(true);
    expect(fake.meter).toEqual([true]);
    expect(fake.spoken).toEqual([expect.stringContaining("Jarvis"), "Hello"]);
    expect(fake.api.stopSpeaking).toHaveBeenCalled();
    expect(fake.api.cancel).toHaveBeenCalled();
    expect(fake.api.cancelModel).toHaveBeenCalledWith("kokoro-en");
    expect(fake.api.removeModel).toHaveBeenCalledWith("piper-lessac");
  });
});

describe("voice per language", () => {
  it("defaults to George in English and Alex in Spanish", async () => {
    const { store } = setup();
    await store.getState().load();
    expect(store.getState().settings).toMatchObject({
      englishVoice: "bm_george",
      spanishVoice: "em_alex",
    });
  });

  it("saves the chosen language voices", async () => {
    const { store, fake } = setup();
    await store.getState().load();
    await store.getState().update({ spanishVoice: "ef_dora", englishVoice: "am_adam" });
    expect(fake.api.setSettings).toHaveBeenCalledWith({
      spanishVoice: "ef_dora",
      englishVoice: "am_adam",
    });
    expect(store.getState().settings).toMatchObject({
      spanishVoice: "ef_dora",
      englishVoice: "am_adam",
    });
  });

  it("passes the language of the reply to the speaker", async () => {
    const { store, fake } = setup();
    store.getState().speak("Claro, señor.", "es");
    store.getState().speakMore("Ahora mismo.", "es");
    store.getState().speak("Right away.");
    expect(fake.api.speak).toHaveBeenNthCalledWith(1, "Claro, señor.", "es");
    expect(fake.api.speakMore).toHaveBeenCalledWith("Ahora mismo.", "es");
    expect(fake.api.speak).toHaveBeenNthCalledWith(2, "Right away.", undefined);
  });

  it("asks the server for the language of the turn, over the saved language", async () => {
    const { store } = setup({ settings: { location: "server", language: "en" } });
    await store.getState().load();
    expect(store.getState().plan(true, false, "es").serverSpeech).toMatchObject({ language: "es" });
    expect(store.getState().plan(true).serverSpeech).toMatchObject({ language: "en" });
  });
});

describe("wake word test", () => {
  it("starts and stops the live test and keeps the recent scores", async () => {
    const { store, fake } = setup();
    await store.getState().load();
    const stop = store.getState().start();
    await store.getState().startWakeTest();
    expect(fake.wakeTest).toEqual([true]);
    expect(store.getState().wakeTest.active).toBe(true);
    fake.emit({ type: "wakeScore", score: 0.2, low: 0.18, high: 0.55 });
    fake.emit({ type: "wakeScore", score: 0.7, low: 0.18, high: 0.55 });
    const test = store.getState().wakeTest;
    expect(test.scores).toEqual([0.2, 0.7]);
    expect(test.peak).toBe(0.7);
    expect(test.low).toBe(0.18);
    expect(test.high).toBe(0.55);
    await store.getState().stopWakeTest();
    expect(fake.wakeTest).toEqual([true, false]);
    expect(store.getState().wakeTest.active).toBe(false);
    stop();
  });

  it("caps the score history", async () => {
    const { store, fake } = setup();
    await store.getState().load();
    const stop = store.getState().start();
    await store.getState().startWakeTest();
    for (let index = 0; index < 100; index += 1) {
      fake.emit({ type: "wakeScore", score: index / 100, low: 0.18, high: 0.55 });
    }
    expect(store.getState().wakeTest.scores).toHaveLength(60);
    stop();
  });

  it("remembers the last detection and lets the peak be reset", async () => {
    const { store, fake } = setup();
    await store.getState().load();
    const stop = store.getState().start();
    await store.getState().startWakeTest();
    fake.emit({ type: "wakeScore", score: 0.5, low: 0.18, high: 0.55 });
    fake.emit({ type: "wakeHeard", score: 0.5, outcome: "verified", heard: "Hey Jarvis" });
    expect(store.getState().wakeTest.last).toMatchObject({ outcome: "verified", score: 0.5 });
    store.getState().resetWakePeak();
    expect(store.getState().wakeTest.peak).toBe(0);
    expect(store.getState().wakeTest.last).toBeNull();
    stop();
  });

  it("does nothing when stopping a test that never started", async () => {
    const { store, fake } = setup();
    await store.getState().load();
    await store.getState().stopWakeTest();
    expect(fake.wakeTest).toEqual([]);
  });
});

describe("follow-up", () => {
  it("ships on, only after a question, six seconds and three in a row", async () => {
    const { store } = setup();
    await store.getState().load();
    expect(store.getState().settings).toMatchObject({
      followUp: true,
      followUpMode: "question",
      followUpSecs: 6,
      followUpChain: 3,
      wakeEngine: "neural",
      wakeVerify: true,
      wakeOwnerPeak: null,
    });
  });

  it("shows the core as listening during the window", async () => {
    const { store, fake, ui } = setup();
    await store.getState().load();
    const stop = store.getState().start();
    fake.emitState({ phase: "followUp", micLive: true });
    expect(ui.getState().coreInput.listening).toBe(true);
    stop();
  });
});
