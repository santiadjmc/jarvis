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

describe("the reply flag from the server", () => {
  function end(h: Harness, requestId: string, text: string, extra: Record<string, unknown>) {
    act(() => h.emit({ type: "token", requestId, content: text, kind: "assistant" }));
    act(() => h.emit({ type: "stream_end", requestId, fullResponse: text, model: "m", ...extra }));
  }

  it("hands the flag to the voice side when the server sends it", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("turn on a lamp");
    end(h, h.lastChat().id, "Which one?", { expectsReply: true });
    h.chat().sendSpoken("what time is it");
    end(h, h.lastChat().id, "It is noon.", { expectsReply: false });
    expect(voice.expects).toEqual([true, false]);
  });

  it("sends nothing when the server leaves the flag out", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("turn on a lamp");
    end(h, h.lastChat().id, "Which one?", {});
    expect(voice.expects).toEqual([]);
  });
});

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

  it("tells the voice side whether each message was spoken or typed", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("hello");
    h.chat().setDraftText("typed");
    h.chat().send();
    expect(voice.origins).toEqual([true, false]);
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

function token(h: Harness, requestId: string, content: string) {
  act(() => h.emit({ type: "token", requestId, content, kind: "assistant" }));
  act(() => h.emit({ type: "status", requestId, status: "generating" }));
}

function toolCall(h: Harness, requestId: string, callId = "c1") {
  act(() =>
    h.emit({
      type: "tool_call",
      requestId,
      tool: "calendar_list",
      callId,
      params: { day: "today" },
      approvalRequired: false,
    }),
  );
}

function toolResult(h: Harness, requestId: string, callId = "c1") {
  act(() =>
    h.emit({
      type: "tool_result",
      requestId,
      tool: "calendar_list",
      callId,
      success: true,
      data: { events: [] },
    }),
  );
}

describe("replies spoken while they stream", () => {
  it("speaks a progress line before the tool result arrives", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("what is on today");
    const requestId = h.lastChat().id;
    token(h, requestId, "Checking that now, sir");
    toolCall(h, requestId);
    expect(voice.spoken).toEqual(["Checking that now, sir"]);
    toolResult(h, requestId);
    token(h, requestId, "You have two meetings.");
    act(() =>
      h.emit({
        type: "stream_end",
        requestId,
        fullResponse: "Checking that now, sirYou have two meetings.",
        model: "m",
      }),
    );
    expect(voice.spoken).toEqual(["Checking that now, sir", "You have two meetings."]);
  });

  it("speaks each finished sentence once and in order", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("tell me");
    const requestId = h.lastChat().id;
    token(h, requestId, "It is noon. Lunch is at ");
    expect(voice.spoken).toEqual(["It is noon."]);
    token(h, requestId, "one. Then a call");
    expect(voice.spoken).toEqual(["It is noon.", "Lunch is at one."]);
    act(() =>
      h.emit({
        type: "stream_end",
        requestId,
        fullResponse: "It is noon. Lunch is at one. Then a call",
        model: "m",
      }),
    );
    expect(voice.spoken).toEqual(["It is noon.", "Lunch is at one.", "Then a call"]);
  });

  it("starts after a first phrase that ends in a comma", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("hello");
    const requestId = h.lastChat().id;
    token(h, requestId, "Good evening, sir, I have checked your calendar, and ");
    expect(voice.spoken).toEqual(["Good evening, sir, I have checked your calendar,"]);
  });

  it("does not read the whole reply again when the turn ends", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("hello");
    const requestId = h.lastChat().id;
    token(h, requestId, "All done. ");
    act(() => h.emit({ type: "stream_end", requestId, fullResponse: "All done. ", model: "m" }));
    expect(voice.spoken).toEqual(["All done."]);
  });

  it("holds back code blocks until they are complete", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("show me");
    const requestId = h.lastChat().id;
    token(h, requestId, "Try this. ```sh\nls -la. ");
    expect(voice.spoken).toEqual(["Try this."]);
    token(h, requestId, "\n```\nThat lists it. ");
    expect(voice.spoken.at(-1)).toContain("```");
    expect(voice.spoken.at(-1)?.match(/```/g)).toHaveLength(2);
  });

  it("clears what is waiting when the turn is stopped", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("hello");
    const requestId = h.lastChat().id;
    token(h, requestId, "First thing. Second");
    expect(voice.spoken).toEqual(["First thing."]);
    const before = vi.mocked(voice.api.stopSpeaking).mock.calls.length;
    h.chat().cancel(requestId);
    expect(vi.mocked(voice.api.stopSpeaking).mock.calls.length).toBe(before + 1);
    token(h, requestId, " thing. Third thing. ");
    act(() => h.emit({ type: "stream_end", requestId, fullResponse: "x", model: "m" }));
    expect(voice.spoken).toEqual(["First thing."]);
  });

  it("drops the unspoken rest when a new turn starts", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("one");
    const first = h.lastChat().id;
    token(h, first, "Alpha. Beta");
    const before = vi.mocked(voice.api.stopSpeaking).mock.calls.length;
    h.chat().sendSpoken("two");
    expect(vi.mocked(voice.api.stopSpeaking).mock.calls.length).toBe(before + 1);
    token(h, first, " gamma. ");
    act(() => h.emit({ type: "stream_end", requestId: first, fullResponse: "x", model: "m" }));
    expect(voice.spoken).toEqual(["Alpha."]);
  });

  it("leaves server speech to the server", async () => {
    const { h, voice } = await mount({ settings: { location: "server" } });
    h.chat().sendSpoken("hello");
    const requestId = h.lastChat().id;
    token(h, requestId, "One. Two. ");
    expect(voice.spoken).toEqual([]);
  });
});

describe("the language of a turn", () => {
  it("sends the language heard by the recognizer with a spoken turn", async () => {
    const { h } = await mount();
    h.chat().sendSpoken("ok", "es");
    expect(h.lastChat()).toMatchObject({ content: "ok", voice: true, language: "es" });
  });

  it("detects the language of typed text", async () => {
    const { h } = await mount();
    h.chat().setDraftText("Apaga las luces de la sala");
    h.chat().send();
    expect(h.lastChat().language).toBe("es");
    h.chat().setDraftText("Turn off the lights");
    h.chat().send();
    expect(h.lastChat().language).toBe("en");
  });

  it("keeps the previous language for short ambiguous text", async () => {
    const { h } = await mount();
    h.chat().sendSpoken("hola, ¿qué hora es?", "es");
    h.chat().setDraftText("ok");
    h.chat().send();
    expect(h.lastChat().language).toBe("es");
    h.chat().sendSpoken("what time is it", "en");
    h.chat().setDraftText("ok");
    h.chat().send();
    expect(h.lastChat().language).toBe("en");
  });

  it("starts in English when nothing came before", async () => {
    const { h } = await mount();
    h.chat().setDraftText("ok");
    h.chat().send();
    expect(h.lastChat().language).toBe("en");
  });

  it("speaks the reply in the language of the message it answers", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("¿qué hora es?", "es");
    finish(h, h.lastChat().id, "Son las nueve, señor.");
    expect(voice.spoken).toEqual(["Son las nueve, señor."]);
    expect(voice.spokenLanguages).toEqual(["es"]);
  });

  it("follows the language of each new turn, even when the reply mixes languages", async () => {
    const { h, voice } = await mount();
    h.chat().sendSpoken("what is the spanish word for window", "en");
    finish(h, h.lastChat().id, "It is ventana, sir.");
    h.chat().sendSpoken("abre el calendario", "es");
    finish(h, h.lastChat().id, "Abriendo el calendario, señor.");
    expect(voice.spokenLanguages[0]).toBe("en");
    expect(voice.spokenLanguages.slice(1)).toContain("es");
    expect(voice.spokenLanguages.slice(1)).not.toContain("en");
  });

  it("asks the server for speech in the language of the turn", async () => {
    const { h } = await mount({
      settings: { location: "server", serverTtsEngine: "piper" },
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
              languages: ["en", "es"],
              formats: ["pcm_s16le"],
              voices: [],
            },
          ],
        },
        limits: {} as never,
      },
    });
    h.chat().sendSpoken("ok", "es");
    expect(h.lastChat()).toMatchObject({ language: "es", speak: true, speech: { language: "es" } });
  });
});
