import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresenceScreen } from "@/screens/PresenceScreen";
import { StoresProvider } from "@/state/StoresProvider";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { createFakeVoice } from "@/test/fakeVoice";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  harness?.stop();
  harness = null;
  vi.unstubAllGlobals();
});

async function mount(overlayVisible = false) {
  const desktop = createFakeDesktop();
  desktop.api.overlayVisible = vi.fn(async () => overlayVisible);
  const voice = createFakeVoice();
  const h = (harness = await createHarness({ desktop: desktop.api, voice: voice.api }));
  const view = render(
    <StoresProvider stores={h.stores}>
      <PresenceScreen />
    </StoresProvider>,
  );
  await waitFor(() => expect(h.stores.voice.getState().loaded).toBe(true));
  const remount = () => {
    view.unmount();
    render(
      <StoresProvider stores={h.stores}>
        <PresenceScreen />
      </StoresProvider>,
    );
  };
  return { h, voice, remount };
}

const mic = () => screen.getByRole("button", { name: /tap to talk|listening|thinking|speaking/i });

describe("presence voice", () => {
  it("starts a turn from the mic and shows each state", async () => {
    const { voice } = await mount();
    expect(mic()).toHaveAttribute("data-state", "idle");
    fireEvent.click(mic());
    expect(voice.api.listen).toHaveBeenCalledTimes(1);
    act(() => voice.emitState({ phase: "listening", source: "mic", micLive: true }));
    expect(mic()).toHaveAttribute("data-state", "listening");
    fireEvent.click(mic());
    expect(voice.api.finish).toHaveBeenCalledTimes(1);
    act(() => voice.emitState({ phase: "transcribing", source: "mic", micLive: true }));
    expect(mic()).toHaveAttribute("data-state", "thinking");
    fireEvent.click(mic());
    expect(voice.api.cancel).toHaveBeenCalledTimes(1);
    act(() => voice.emitState({ phase: "speaking", micLive: true }));
    expect(mic()).toHaveAttribute("data-state", "speaking");
    fireEvent.click(mic());
    expect(voice.api.stopSpeaking).toHaveBeenCalledTimes(1);
  });

  it("shows the follow-up window on the mic", async () => {
    const { voice } = await mount();
    act(() => voice.emitState({ phase: "followUp", micLive: true }));
    const button = screen.getByRole("button", { name: /follow-up/i });
    expect(button).toHaveAttribute("data-state", "followup");
    expect(button).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(button);
    expect(voice.api.listen).toHaveBeenCalledTimes(1);
  });

  it("tells the desktop side while it is open", async () => {
    const { voice } = await mount();
    expect(voice.api.presence).toHaveBeenCalledWith(true);
  });

  it("sends a wake word turn to the chat when the overlay is not showing", async () => {
    const { h, voice } = await mount(false);
    act(() =>
      voice.emit({
        type: "final",
        turn: 1,
        text: "what time is it",
        source: "wake",
        latencyMs: 5,
        language: "en",
      }),
    );
    await waitFor(() => expect(h.lastChat()).toMatchObject({ content: "what time is it" }));
  });

  it("sends the language that was heard with the turn", async () => {
    const { h, voice } = await mount(false);
    act(() =>
      voice.emit({
        type: "final",
        turn: 1,
        text: "ok",
        source: "wake",
        latencyMs: 5,
        language: "es",
      }),
    );
    await waitFor(() => expect(h.lastChat()).toMatchObject({ content: "ok", language: "es" }));
  });

  it("offers to download the multilingual voice from the notice", async () => {
    const { voice } = await mount(false);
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

  it("handles a finished turn once across remounts", async () => {
    const { h, voice, remount } = await mount(false);
    act(() =>
      voice.emit({
        type: "final",
        turn: 1,
        text: "what time is it",
        source: "wake",
        latencyMs: 5,
        language: "en",
      }),
    );
    await waitFor(() => expect(h.lastChat()).toBeDefined());
    const sent = h.fake.sentFrames().filter((frame) => frame.type === "chat").length;
    const spoken = voice.spoken.length;
    remount();
    await new Promise((resolve) => setTimeout(resolve, 20));
    remount();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.fake.sentFrames().filter((frame) => frame.type === "chat")).toHaveLength(sent);
    expect(voice.spoken).toHaveLength(spoken);
    act(() =>
      voice.emit({
        type: "final",
        turn: 2,
        text: "and now",
        source: "wake",
        latencyMs: 5,
        language: "en",
      }),
    );
    await waitFor(() =>
      expect(h.fake.sentFrames().filter((frame) => frame.type === "chat")).toHaveLength(sent + 1),
    );
  });

  it("leaves the turn to the overlay when it is showing", async () => {
    const { h, voice } = await mount(true);
    act(() =>
      voice.emit({
        type: "final",
        turn: 1,
        text: "what time is it",
        source: "wake",
        latencyMs: 5,
        language: "en",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.lastChat()).toBeUndefined();
  });

  it("speaks the reply to text typed on presence", async () => {
    const { h, voice } = await mount();
    fireEvent.change(screen.getByLabelText("Message Jarvis"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(h.lastChat()).toBeDefined());
    const requestId = h.lastChat().id as string;
    act(() => h.emit({ type: "token", requestId, content: "Good morning.", kind: "assistant" }));
    act(() => h.emit({ type: "stream_end", requestId, fullResponse: "Good morning.", model: "m" }));
    expect(voice.spoken).toEqual(["Good morning."]);
    act(() => voice.emitState({ phase: "speaking", micLive: true }));
    expect(mic()).toHaveAttribute("data-state", "speaking");
    fireEvent.click(mic());
    expect(voice.api.stopSpeaking).toHaveBeenCalled();
  });
});
