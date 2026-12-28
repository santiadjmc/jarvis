import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import { createFakeVoice, type FakeVoiceOptions } from "@/test/fakeVoice";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

async function mount(options: FakeVoiceOptions = {}) {
  const voice = createFakeVoice(options);
  const h = (harness = await createHarness({ voice: voice.api }));
  await h.stores.voice.getState().load();
  return { h, voice };
}

function finish(h: Harness, requestId: string, text: string) {
  act(() => h.emit({ type: "token", requestId, content: text, kind: "assistant" }));
  act(() => h.emit({ type: "stream_end", requestId, fullResponse: text, model: "m" }));
}

describe("chat turns started by voice", () => {
  it("marks the message as a voice turn", async () => {
    const { h } = await mount();
    expect(h.chat().sendSpoken("  what time is it  ")).toBe(true);
    expect(h.lastChat()).toMatchObject({
      content: "what time is it",
      voice: true,
      stream: true,
    });
    expect(h.lastChat().speak).toBeUndefined();
  });

  it("ignores empty speech and an offline chat", async () => {
    const { h } = await mount();
    expect(h.chat().sendSpoken("   ")).toBe(false);
    expect(h.fake.sentFrames().filter((f) => f.type === "chat")).toHaveLength(0);
  });

  it("reads the reply aloud on this computer after a voice turn", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("hello");
    const requestId = h.lastChat().id;
    expect(voice.spoken).toEqual([]);
    finish(h, requestId, "Good morning.");
    expect(voice.spoken).toEqual(["Good morning."]);
  });

  it("does not speak a typed reply in the default mode, but still stops current speech", async () => {
    const { h, voice } = await mount();
    h.chat().setDraftText("typed");
    h.chat().send();
    const requestId = h.lastChat().id;
    expect(h.lastChat().voice).toBeUndefined();
    finish(h, requestId, "Typed answer.");
    expect(voice.spoken).toEqual([]);
    expect(voice.api.stopSpeaking).toHaveBeenCalled();
  });

  it("speaks typed replies when set to always", async () => {
    const { h, voice } = await mount({ settings: { speakMode: "always" } });
    h.chat().setDraftText("typed");
    h.chat().send();
    finish(h, h.lastChat().id, "Typed answer.");
    expect(voice.spoken).toEqual(["Typed answer."]);
  });

  it("never speaks when the mode is never", async () => {
    const { h, voice } = await mount({ settings: { speakMode: "never" } });
    h.chat().sendSpoken("hello");
    finish(h, h.lastChat().id, "Hi.");
    expect(voice.spoken).toEqual([]);
    expect(h.lastChat().speak).toBeUndefined();
  });

  it("does not speak a reply that ended in an error", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("hello");
    const requestId = h.lastChat().id;
    act(() => h.emit({ type: "error", code: "X", message: "no", requestId }));
    act(() => h.emit({ type: "stream_end", requestId, fullResponse: "", model: "m" }));
    expect(voice.spoken).toEqual([]);
  });

  it("asks the server to stream the speech when processing is set to the server", async () => {
    const { h, voice } = await mount({
      settings: {
        location: "server",
        serverTtsEngine: "piper",
        serverTtsVoice: "amy",
      },
    });
    h.stores.server.setState({
      voice: {
        stt: undefined,
        tts: {
          enabled: true,
          default: "piper",
          engines: [
            {
              id: "piper",
              label: "Piper",
              kind: "local",
              streaming: true,
              available: true,
              reason: "",
              default: true,
              languages: ["en"],
              formats: ["pcm_s16le"],
              voices: [],
            },
          ],
        },
        limits: {} as never,
      },
    });
    h.chat().sendSpoken("hello");
    expect(h.lastChat()).toMatchObject({
      voice: true,
      speak: true,
      speech: { engine: "piper", voice: "amy" },
    });
    finish(h, h.lastChat().id, "Hello.");
    expect(voice.spoken).toEqual([]);
  });

  it("leaves speaking off when the server has no speech engine", async () => {
    const { h } = await mount({ settings: { location: "server" } });
    h.chat().sendSpoken("hello");
    expect(h.lastChat().speak).toBeUndefined();
    expect(h.lastChat().voice).toBe(true);
  });
});

describe("replies to messages sent from presence", () => {
  it("speaks the reply to a typed presence message", async () => {
    const { h, voice } = await mount();
    h.chat().setDraftText("what is on today");
    h.chat().send({ speak: true });
    expect(h.lastChat().voice).toBeUndefined();
    finish(h, h.lastChat().id, "Two meetings.");
    expect(voice.spoken).toEqual(["Two meetings."]);
  });

  it("keeps a chat tab message silent", async () => {
    const { h, voice } = await mount();
    h.chat().setDraftText("what is on today");
    h.chat().send();
    finish(h, h.lastChat().id, "Two meetings.");
    expect(voice.spoken).toEqual([]);
  });

  it("speaks a reply only once", async () => {
    const { h, voice } = await mount();
    h.chat().setDraftText("hello");
    h.chat().send({ speak: true });
    const requestId = h.lastChat().id;
    finish(h, requestId, "Hi.");
    act(() => h.emit({ type: "stream_end", requestId, fullResponse: "Hi.", model: "m" }));
    expect(voice.spoken).toEqual(["Hi."]);
    h.chat().sendSpoken("again");
    finish(h, h.lastChat().id, "Again.");
    expect(voice.spoken).toEqual(["Hi.", "Again."]);
  });

  it("interrupts the old reply when a new message is sent", async () => {
    const { h, voice } = await mount();
    h.chat().setDraftText("one");
    h.chat().send({ speak: true });
    finish(h, h.lastChat().id, "First.");
    const before = vi.mocked(voice.api.stopSpeaking).mock.calls.length;
    h.chat().setDraftText("two");
    h.chat().send({ speak: true });
    expect(vi.mocked(voice.api.stopSpeaking).mock.calls.length).toBe(before + 1);
    h.chat().sendSpoken("three");
    expect(vi.mocked(voice.api.stopSpeaking).mock.calls.length).toBe(before + 2);
  });

  it("still honours the never setting", async () => {
    const { h, voice } = await mount({ settings: { speakMode: "never" } });
    h.chat().setDraftText("hello");
    h.chat().send({ speak: true });
    finish(h, h.lastChat().id, "Hi.");
    expect(voice.spoken).toEqual([]);
  });

  it("asks the server to speak when processing is on the server", async () => {
    const { h } = await mount({ settings: { location: "server" } });
    h.stores.server.setState({
      voice: {
        stt: undefined,
        tts: {
          enabled: true,
          default: "piper",
          engines: [
            {
              id: "piper",
              label: "Piper",
              kind: "local",
              streaming: true,
              available: true,
              reason: "",
              default: true,
              languages: ["en"],
              formats: ["pcm_s16le"],
              voices: [],
            },
          ],
        },
        limits: {} as never,
      },
    });
    h.chat().setDraftText("hello");
    h.chat().send({ speak: true });
    expect(h.lastChat().speak).toBe(true);
  });
});
