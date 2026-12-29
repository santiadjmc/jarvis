import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverlayView } from "@/overlay/OverlayApp";
import { StoresProvider } from "@/state/StoresProvider";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { createFakeVoice, type FakeVoiceOptions } from "@/test/fakeVoice";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    }),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  harness?.stop();
  harness = null;
  vi.unstubAllGlobals();
});

async function mount(options: FakeVoiceOptions = {}) {
  const desktop = createFakeDesktop();
  const voice = createFakeVoice(options);
  const h = (harness = await createHarness({ desktop: desktop.api, voice: voice.api }));
  render(
    <StoresProvider stores={h.stores}>
      <OverlayView />
    </StoresProvider>,
  );
  await waitFor(() => expect(h.stores.voice.getState().loaded).toBe(true));
  return { h, desktop, voice };
}

describe("overlay voice", () => {
  it("shows the live partial text and the cancel control while listening", async () => {
    const { voice } = await mount();
    act(() => voice.emitState({ phase: "listening", source: "talk", micLive: true }));
    expect(screen.getAllByText("Listening").length).toBeGreaterThan(0);
    expect(screen.getByText("Listening. Speak now.")).toBeInTheDocument();
    act(() => voice.emit({ type: "partial", turn: 1, text: "what is the wea", source: "talk" }));
    expect(screen.getByText("what is the wea")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(voice.api.cancel).toHaveBeenCalled();
  });

  it("says it is listening for a follow-up and lets you cancel it", async () => {
    const { voice } = await mount();
    act(() => voice.emitState({ phase: "followUp", micLive: true, wakeReady: true }));
    expect(screen.getByText("Listening for a follow-up…")).toBeInTheDocument();
    expect(screen.getAllByText("Listening for a follow-up").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(voice.api.cancel).toHaveBeenCalled();
  });

  it("makes the live microphone obvious", async () => {
    const { voice } = await mount();
    expect(screen.queryByText("Mic on")).not.toBeInTheDocument();
    act(() => voice.emitState({ phase: "armed", micLive: true, wakeReady: true }));
    expect(screen.getByText("Mic on")).toBeInTheDocument();
    act(() => voice.emitState({ phase: "off", micLive: false }));
    expect(screen.queryByText("Mic on")).not.toBeInTheDocument();
  });

  it("sends what was heard as a voice turn", async () => {
    const { h, voice } = await mount();
    act(() =>
      voice.emit({
        type: "final",
        turn: 7,
        text: "what time is it",
        source: "wake",
        latencyMs: 200,
        language: "en",
      }),
    );
    await waitFor(() => expect(h.lastChat()).toBeDefined());
    expect(h.lastChat()).toMatchObject({ content: "what time is it", voice: true });
  });

  it("sends the language that was heard with the turn", async () => {
    const { h, voice } = await mount();
    act(() =>
      voice.emit({
        type: "final",
        turn: 11,
        text: "ok",
        source: "talk",
        latencyMs: 80,
        language: "es",
      }),
    );
    await waitFor(() => expect(h.lastChat()).toBeDefined());
    expect(h.lastChat()).toMatchObject({ content: "ok", voice: true, language: "es" });
  });

  it("offers to download the multilingual voice when Spanish cannot be spoken", async () => {
    const { voice } = await mount();
    act(() =>
      voice.emit({
        type: "notice",
        code: "language_model_missing",
        message: "Jarvis is answering in Spanish, but the multilingual voice is not installed.",
        source: null,
      }),
    );
    expect(screen.getByText(/answering in Spanish/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download" }));
    expect(voice.api.downloadModel).toHaveBeenCalledWith("kokoro-multi-fp32");
    expect(screen.queryByText(/answering in Spanish/)).not.toBeInTheDocument();
  });

  it("does not send the result of a microphone test", async () => {
    const { h, voice } = await mount();
    act(() =>
      voice.emit({
        type: "final",
        turn: 8,
        text: "testing one two",
        source: "test",
        latencyMs: 90,
        language: "en",
      }),
    );
    await Promise.resolve();
    expect(h.fake.sentFrames().filter((frame) => frame.type === "chat")).toHaveLength(0);
  });

  it("sends each turn once", async () => {
    const { h, voice } = await mount();
    const final = {
      type: "final",
      turn: 9,
      text: "once",
      source: "talk",
      latencyMs: 1,
      language: "en",
    } as const;
    act(() => voice.emit(final));
    act(() => voice.emit(final));
    await waitFor(() => expect(h.lastChat()).toBeDefined());
    expect(h.fake.sentFrames().filter((frame) => frame.type === "chat")).toHaveLength(1);
  });

  it("tells the user when a heard sentence could not be sent", async () => {
    const { h, voice } = await mount();
    act(() =>
      h.fake.emitStatus({ state: "reconnecting", attempt: 1, delayMs: 500, willReconnect: true }),
    );
    await waitFor(() => expect(h.stores.chat.getState().online).toBe(false));
    act(() =>
      voice.emit({
        type: "final",
        turn: 10,
        text: "hello",
        source: "talk",
        latencyMs: 1,
        language: "en",
      }),
    );
    expect(await screen.findByText(/could not send it/)).toBeInTheDocument();
  });

  it("uses Escape to cancel voice first and to hide the overlay otherwise", async () => {
    const { desktop, voice } = await mount();
    act(() => voice.emitState({ phase: "listening", source: "wake", micLive: true }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(voice.api.cancel).toHaveBeenCalledTimes(1);
    expect(desktop.api.hideOverlay).not.toHaveBeenCalled();
    act(() => voice.emitState({ phase: "speaking" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(voice.api.cancel).toHaveBeenCalledTimes(2);
    act(() => voice.emitState({ phase: "off" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(desktop.api.hideOverlay).toHaveBeenCalledTimes(1);
  });

  it("offers a stop control while speaking", async () => {
    const { voice } = await mount();
    act(() => voice.emitState({ phase: "speaking" }));
    expect(screen.getAllByText("Speaking").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(voice.api.stopSpeaking).toHaveBeenCalled();
  });

  it("points to the voice settings when a model is missing", async () => {
    const { desktop, voice } = await mount();
    act(() =>
      voice.emit({
        type: "notice",
        code: "model_missing",
        message: "Download a speech to text model.",
        source: "talk",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Voice settings" }));
    expect(desktop.api.showMain).toHaveBeenCalledWith("settings");
    expect(desktop.api.hideOverlay).toHaveBeenCalled();
  });

  it("offers pause when the wake word is on", async () => {
    const { voice } = await mount({ settings: { wakeEnabled: true } });
    act(() => voice.emitState({ phase: "armed", micLive: true, wakeReady: true }));
    fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
    expect(voice.api.pause).toHaveBeenCalledWith(true);
  });

  it("explains tap and hold in the hint", async () => {
    await mount();
    expect(screen.getByText(/tap to toggle, hold to talk/)).toBeInTheDocument();
  });
});
