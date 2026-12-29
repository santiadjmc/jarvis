import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceSection } from "@/screens/VoiceSection";
import { StoresProvider } from "@/state/StoresProvider";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { createFakeVoice, voiceModel, type FakeVoiceOptions } from "@/test/fakeVoice";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
});

afterEach(() => {
  harness?.stop();
  harness = null;
  vi.unstubAllGlobals();
});

const serverVoice = {
  stt: {
    enabled: true,
    default: "whispercpp",
    engines: [
      {
        id: "whispercpp",
        label: "whisper.cpp",
        kind: "local",
        streaming: false,
        available: true,
        reason: "",
        default: true,
        languages: ["en"],
        encodings: ["pcm_s16le"],
      },
      {
        id: "deepgram",
        label: "Deepgram",
        kind: "cloud",
        streaming: true,
        available: false,
        reason: "No key",
        default: false,
        languages: ["en"],
        encodings: ["pcm_s16le"],
      },
    ],
  },
  tts: {
    enabled: true,
    default: "piper",
    engines: [
      {
        id: "piper",
        label: "Piper (local)",
        kind: "local",
        streaming: true,
        available: true,
        reason: "",
        default: true,
        languages: ["en"],
        formats: ["pcm_s16le"],
        voices: [
          { id: "amy", name: "Amy", language: "en" },
          { id: "ryan", name: "Ryan", language: "en" },
        ],
      },
    ],
  },
  limits: {} as never,
};

async function mount(options: FakeVoiceOptions = {}, server = true) {
  const desktop = createFakeDesktop();
  const voice = createFakeVoice(options);
  const h = (harness = await createHarness({ desktop: desktop.api, voice: voice.api }));
  h.stores.connection.setState({
    connected: {
      clientId: "c",
      deviceId: null,
      serverTime: 0,
      features: server ? ["chat", "voice"] : ["chat"],
    } as never,
  });
  if (server) h.stores.server.setState({ voice: serverVoice as never });
  const view = render(
    <StoresProvider stores={h.stores}>
      <VoiceSection />
    </StoresProvider>,
  );
  await waitFor(() => expect(h.stores.voice.getState().loaded).toBe(true));
  return { h, voice, desktop, view };
}

describe("voice settings", () => {
  it("lets the user pick where voice is processed and saves it", async () => {
    const { voice } = await mount();
    const server = screen.getByRole("radio", { name: "Server" });
    expect(server).toBeEnabled();
    expect(screen.getByRole("radio", { name: "This computer" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(server);
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ location: "server" }));
    expect(screen.getByRole("radio", { name: "Server" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(/sent to your Jarvis server/)).toBeInTheDocument();
  });

  it("disables the server option when the server has no speech engine", async () => {
    await mount({}, false);
    expect(screen.getByRole("radio", { name: "Server" })).toBeDisabled();
    expect(screen.getByText(/no speech engine set up/)).toBeInTheDocument();
  });

  it("lists local speech models with sizes and downloads one with progress", async () => {
    const { voice, h } = await mount();
    expect(screen.getByText("Zipformer English (streaming)")).toBeInTheDocument();
    expect(screen.getByText("108 MB")).toBeInTheDocument();
    const row = screen.getByText("Whisper tiny (English)").closest(".voice-model") as HTMLElement;
    expect(within(row).getByRole("radio")).toBeDisabled();
    fireEvent.click(within(row).getByRole("button", { name: "Download" }));
    await waitFor(() => expect(voice.api.downloadModel).toHaveBeenCalledWith("whisper-tiny-en"));
    act(() =>
      voice.emitProgress({
        id: "whisper-tiny-en",
        state: "downloading",
        received: 59_000_000,
        total: 118_000_000,
        error: null,
      }),
    );
    const bar = within(row).getByRole("progressbar");
    expect(bar).toHaveAttribute("aria-valuenow", "50");
    expect(within(row).getByRole("status")).toHaveTextContent("of");
    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    expect(voice.api.cancelModel).toHaveBeenCalledWith("whisper-tiny-en");
    voice.setModels([
      voiceModel({
        id: "zipformer-en-20m",
        kind: "stt",
        installed: true,
        label: "Zipformer English (streaming)",
      }),
      voiceModel({
        id: "whisper-tiny-en",
        kind: "stt",
        installed: true,
        label: "Whisper tiny (English)",
      }),
    ]);
    act(() =>
      voice.emitProgress({
        id: "whisper-tiny-en",
        state: "ready",
        received: 1,
        total: 1,
        error: null,
      }),
    );
    await waitFor(() => expect(within(row).getByRole("radio")).toBeEnabled());
    fireEvent.click(within(row).getByRole("radio"));
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ localStt: "whisper-tiny-en" }),
    );
    expect(h.stores.voice.getState().settings.localStt).toBe("whisper-tiny-en");
  });

  it("removes an installed model", async () => {
    const { voice } = await mount();
    const row = screen
      .getByText("Zipformer English (streaming)")
      .closest(".voice-model") as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
    expect(voice.api.removeModel).toHaveBeenCalledWith("zipformer-en-20m");
  });

  it("shows a failed download with its reason", async () => {
    const { voice } = await mount();
    act(() =>
      voice.emitProgress({
        id: "kokoro-en",
        state: "failed",
        received: 0,
        total: 0,
        error: "download failed: the server answered 404",
      }),
    );
    expect(await screen.findByText(/the server answered 404/)).toBeInTheDocument();
  });

  it("offers the server engines and voices in server mode, marking cloud ones", async () => {
    const { voice } = await mount({ settings: { location: "server" } });
    const stt = screen.getByLabelText("Server speech to text engine");
    expect(within(stt).getByText(/whisper.cpp \(on the server\)/)).toBeInTheDocument();
    const cloud = within(stt).getByText(/Deepgram \(cloud\)/) as HTMLOptionElement;
    expect(cloud.disabled).toBe(true);
    fireEvent.change(stt, { target: { value: "whispercpp" } });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ serverSttEngine: "whispercpp" }),
    );
    const voices = screen.getByLabelText("Server voice");
    expect(within(voices).getByText("Amy (en)")).toBeInTheDocument();
    fireEvent.change(voices, { target: { value: "ryan" } });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ serverTtsVoice: "ryan" }),
    );
    expect(screen.queryByText("Whisper tiny (English)")).not.toBeInTheDocument();
  });

  it("picks the local voice and the Kokoro speaker", async () => {
    const { voice } = await mount({
      models: [
        voiceModel({ id: "piper-lessac", kind: "tts", installed: true, label: "Piper Lessac" }),
        voiceModel({
          id: "kokoro-en",
          kind: "tts",
          installed: true,
          label: "Kokoro",
          voices: ["Default", "Bella"],
        }),
      ],
      settings: { localTts: "kokoro-en" },
    });
    const speaker = screen.getByLabelText("Local voice");
    fireEvent.change(speaker, { target: { value: "1" } });
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ localTtsVoice: 1 }));
    fireEvent.click(screen.getByRole("radio", { name: "Use Piper Lessac" }));
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({
        localTts: "piper-lessac",
        localTtsVoice: 0,
      }),
    );
  });

  it("picks the English and Spanish voices of the multilingual model", async () => {
    const multilingual = voiceModel({
      id: "kokoro-multi-fp32",
      kind: "tts",
      installed: true,
      label: "Kokoro multilingual",
      languages: ["en", "es"],
    });
    const { voice } = await mount({
      models: [voiceModel({ id: "piper-lessac", kind: "tts", installed: true }), multilingual],
      settings: { localTts: "kokoro-multi-fp32" },
    });
    expect(screen.getByLabelText("English voice")).toHaveValue("bm_george");
    expect(screen.getByLabelText("Spanish voice")).toHaveValue("em_alex");
    const spanish = screen.getByLabelText("Spanish voice");
    expect(within(spanish).getByText("Dora (female)")).toBeInTheDocument();
    expect(within(spanish).getByText("Santa (male)")).toBeInTheDocument();
    fireEvent.change(spanish, { target: { value: "ef_dora" } });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ spanishVoice: "ef_dora" }),
    );
    fireEvent.change(screen.getByLabelText("English voice"), { target: { value: "am_adam" } });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ englishVoice: "am_adam" }),
    );
  });

  it("asks for the multilingual voice before the Spanish voice can be chosen", async () => {
    await mount({
      models: [
        voiceModel({ id: "piper-lessac", kind: "tts", installed: true }),
        voiceModel({ id: "kokoro-multi-fp32", kind: "tts", installed: false }),
      ],
      settings: { localTts: "piper-lessac" },
    });
    expect(screen.getByLabelText("Spanish voice")).toBeDisabled();
    expect(screen.getByLabelText("English voice")).toBeDisabled();
    expect(screen.getByText(/Download the multilingual voice/)).toBeInTheDocument();
  });

  it("picks the speech device and installs the GPU runtime", async () => {
    const runtime = voiceModel({
      id: "gpu-cuda13",
      kind: "runtime",
      label: "GPU speech runtime",
    });
    const { voice, h } = await mount(
      {
        models: [voiceModel({ id: "piper-lessac", kind: "tts", installed: true }), runtime],
        gpu: {
          supported: true,
          runtimeInstalled: false,
          missingSystem: [],
          hint: "",
          active: false,
          failed: false,
        },
      },
      false,
    );
    expect(screen.getByText(/Install the GPU speech runtime below/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Speech device"), { target: { value: "cpu" } });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ speechDevice: "cpu" }),
    );
    expect(h.stores.voice.getState().settings.speechDevice).toBe("cpu");
    fireEvent.click(screen.getByRole("button", { name: /Download/ }));
    await waitFor(() => expect(voice.api.downloadModel).toHaveBeenCalledWith("gpu-cuda13"));
  });

  it("offers a restart once the GPU runtime is ready", async () => {
    const { voice } = await mount(
      {
        models: [
          voiceModel({ id: "piper-lessac", kind: "tts", installed: true }),
          voiceModel({ id: "gpu-cuda13", kind: "runtime", installed: true }),
        ],
        gpu: {
          supported: true,
          runtimeInstalled: true,
          missingSystem: [],
          hint: "",
          active: false,
          failed: false,
        },
      },
      false,
    );
    fireEvent.click(screen.getByRole("button", { name: "Restart Jarvis" }));
    expect(voice.api.restart).toHaveBeenCalled();
  });

  it("sets when replies are read aloud", async () => {
    const { voice } = await mount();
    fireEvent.click(screen.getByRole("radio", { name: "Always" }));
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ speakMode: "always" }),
    );
    expect(screen.getByText(/including ones to messages you type/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Never" }));
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ speakMode: "never" }));
  });

  it("turns the wake word on and asks for its model first", async () => {
    const { voice } = await mount();
    expect(screen.queryByLabelText("Phrase")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: /^Say "Hey Jarvis" to talk/ }));
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ wakeEnabled: true }));
    const row = (await screen.findByText("Wake word model")).closest(".voice-model") as HTMLElement;
    expect(within(row).getByRole("button", { name: "Download" })).toBeInTheDocument();
    const phrase = screen.getByLabelText("Phrase");
    expect(phrase).toHaveValue("Hey Jarvis");
    fireEvent.change(phrase, { target: { value: "Computer" } });
    fireEvent.blur(phrase);
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ wakePhrase: "Computer" }),
    );
    fireEvent.change(screen.getByLabelText("Sensitivity"), { target: { value: "0.8" } });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ wakeSensitivity: 0.8 }),
    );
  });

  it("checks that the wake phrase can be spelled once the model is installed", async () => {
    const { voice } = await mount({
      settings: { wakeEnabled: true },
      models: [voiceModel({ id: "kws-zipformer", kind: "wake", installed: true })],
    });
    vi.mocked(voice.api.wakeSupports).mockResolvedValue(false);
    fireEvent.change(screen.getByLabelText("Phrase"), { target: { value: "Zzzz" } });
    expect(await screen.findByText(/cannot spell/)).toBeInTheDocument();
    expect(voice.api.wakeSupports).toHaveBeenCalledWith("Zzzz");
  });

  it("pauses and resumes listening", async () => {
    const { voice } = await mount({ settings: { wakeEnabled: true } });
    fireEvent.click(screen.getByRole("button", { name: "Pause listening" }));
    expect(voice.api.pause).toHaveBeenCalledWith(true);
    act(() => voice.emitState({ phase: "off", paused: true }));
    expect(await screen.findByRole("button", { name: "Resume listening" })).toBeInTheDocument();
  });

  it("toggles push to talk and sets an optional dedicated shortcut", async () => {
    const { voice, desktop } = await mount();
    const toggle = screen.getByRole("switch", { name: /Hold the summon shortcut/ });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ pttEnabled: false }));
    fireEvent.click(screen.getByRole("button", { name: "Set a shortcut" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Press the talk shortcut" }), {
      code: "KeyT",
      ctrlKey: true,
      altKey: true,
    });
    await waitFor(() => expect(desktop.api.validateHotkey).toHaveBeenCalledWith("Ctrl+Alt+T"));
    const save = screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ talkShortcut: "Ctrl+Alt+T" }),
    );
    expect(await screen.findByRole("button", { name: "Turn off" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ talkShortcut: null }));
  });

  it("does not take the summon shortcut for the talk shortcut", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "Set a shortcut" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Press the talk shortcut" }), {
      code: "Space",
      ctrlKey: true,
      altKey: true,
    });
    const save = screen.getByRole("button", { name: "Save" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    expect(await screen.findByText(/already the summon shortcut/)).toBeInTheDocument();
  });

  it("picks the microphone and tests it", async () => {
    const { voice } = await mount();
    await waitFor(() => expect(voice.meter).toEqual([true]));
    const select = await screen.findByLabelText("Input device");
    await waitFor(() => expect(within(select).getByText("USB headset")).toBeInTheDocument());
    fireEvent.change(select, { target: { value: "alsa:usb" } });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ inputDevice: "alsa:usb" }),
    );
    act(() => voice.emit({ type: "level", level: 0.5, speaking: false }));
    expect(screen.getByRole("meter", { name: "Microphone level" })).toHaveAttribute(
      "aria-valuenow",
      "0.5",
    );
    fireEvent.click(screen.getByRole("button", { name: "Say something" }));
    expect(voice.api.testListen).toHaveBeenCalled();
    act(() => voice.emit({ type: "partial", turn: 1, text: "testing", source: "test" }));
    act(() => voice.emitState({ phase: "listening", source: "test", micLive: true }));
    expect(await screen.findByText("testing")).toBeInTheDocument();
    act(() =>
      voice.emit({
        type: "final",
        turn: 1,
        text: "testing one two",
        source: "test",
        latencyMs: 140,
        language: "en",
      }),
    );
    expect(await screen.findByText(/Heard: testing one two \(140 ms/)).toBeInTheDocument();
  });

  it("plays a sample and stops it", async () => {
    const { voice } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Play sample" }));
    await waitFor(() => expect(voice.spoken).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(voice.api.stopSpeaking).toHaveBeenCalled();
  });

  it("explains how to fix a blocked microphone", async () => {
    const { voice } = await mount();
    act(() =>
      voice.emit({
        type: "notice",
        code: "mic_permission",
        message: "Open System Settings, Privacy and turn Jarvis on.",
        source: null,
      }),
    );
    expect(await screen.findByText(/turn Jarvis on/)).toBeInTheDocument();
  });

  it("stores recordings only when asked and says the mic is otherwise closed", async () => {
    const { voice } = await mount();
    const toggle = screen.getByRole("switch", { name: "Keep recordings of what I say" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(/microphone is closed unless/)).toBeInTheDocument();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ keepRecordings: true }),
    );
  });

  it("releases the meter when the section goes away", async () => {
    const { voice, view } = await mount();
    await waitFor(() => expect(voice.meter).toEqual([true]));
    view.unmount();
    expect(voice.meter).toEqual([true, false]);
  });
  it("offers the neural detector and the second check", async () => {
    const { voice } = await mount({
      settings: { wakeEnabled: true },
      models: [
        voiceModel({ id: "oww-hey-jarvis", kind: "wake", installed: true }),
        voiceModel({ id: "kws-zipformer", kind: "wake", installed: true }),
      ],
    });
    fireEvent.change(screen.getByLabelText("Wake word detector"), {
      target: { value: "keywords" },
    });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({ wakeEngine: "keywords" }),
    );
    fireEvent.click(screen.getByRole("switch", { name: /Double check with speech recognition/ }));
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ wakeVerify: false }));
  });

  it("offers the neural download when it is missing", async () => {
    await mount({
      settings: { wakeEnabled: true },
      models: [
        voiceModel({ id: "oww-hey-jarvis", kind: "wake", label: "Hey Jarvis detector" }),
        voiceModel({ id: "kws-zipformer", kind: "wake", installed: true }),
      ],
    });
    expect(screen.getByText("Hey Jarvis detector")).toBeInTheDocument();
    expect(screen.getByText("Neural (not downloaded)")).toBeInTheDocument();
  });

  it("shows live wake scores and the last detection in the test", async () => {
    const { voice } = await mount({ settings: { wakeEnabled: true } });
    const panel = screen.getByTestId("wake-test");
    fireEvent.click(within(panel).getByRole("button", { name: "Start test" }));
    await waitFor(() => expect(voice.wakeTest).toEqual([true]));
    act(() => voice.emit({ type: "wakeScore", score: 0.42, low: 0.18, high: 0.55 }));
    expect(within(panel).getByRole("meter", { name: "Wake word score" })).toHaveAttribute(
      "aria-valuenow",
      "0.42",
    );
    expect(within(panel).getByText(/Waiting for the wake word/)).toBeInTheDocument();
    act(() =>
      voice.emit({ type: "wakeHeard", score: 0.42, outcome: "verified", heard: "Hey Jarvis" }),
    );
    expect(within(panel).getByText(/confirmed by speech recognition/)).toBeInTheDocument();
    expect(within(panel).getByText(/Highest score so far 0.42/)).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Stop test" }));
    await waitFor(() => expect(voice.wakeTest).toEqual([true, false]));
  });

  it("trains the trigger from five samples of the owner's voice", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { voice } = await mount({ settings: { wakeEnabled: true } });
      const panel = screen.getByTestId("wake-test");
      fireEvent.click(within(panel).getByRole("button", { name: "Start test" }));
      await waitFor(() => expect(voice.wakeTest).toEqual([true]));
      const peaks = [0.3, 0.1, 0.5, 0.2, 0.4];
      for (const [index, peak] of peaks.entries()) {
        fireEvent.click(
          within(panel).getByRole("button", { name: `Record sample ${index + 1} of 5` }),
        );
        act(() => voice.emit({ type: "wakeScore", score: peak, low: 0.18, high: 0.55 }));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3100);
        });
      }
      await waitFor(() =>
        expect(voice.api.setSettings).toHaveBeenCalledWith({ wakeOwnerPeak: 0.3 }),
      );
      expect(await within(panel).findByText(/Trained, typical score 0.30/)).toBeInTheDocument();
      fireEvent.click(within(panel).getByRole("button", { name: "Reset training" }));
      await waitFor(() =>
        expect(voice.api.setSettings).toHaveBeenCalledWith({ wakeOwnerPeak: null }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("changes the follow-up window and turns it off", async () => {
    const { voice } = await mount();
    expect(screen.getByLabelText("Follow-up mode")).toHaveValue("question");
    expect(screen.getByRole("option", { name: "When Jarvis asks" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Follow-up mode"), { target: { value: "always" } });
    await waitFor(() =>
      expect(voice.api.setSettings).toHaveBeenCalledWith({
        followUp: true,
        followUpMode: "always",
      }),
    );
    fireEvent.change(screen.getByLabelText(/Wait 6 s/), { target: { value: "10" } });
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ followUpSecs: 10 }));
    fireEvent.change(screen.getByLabelText(/In a row 3/), { target: { value: "5" } });
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ followUpChain: 5 }));
    fireEvent.change(screen.getByLabelText("Follow-up mode"), { target: { value: "off" } });
    await waitFor(() => expect(voice.api.setSettings).toHaveBeenCalledWith({ followUp: false }));
    await waitFor(() => expect(screen.queryByLabelText(/Wait \d+ s/)).not.toBeInTheDocument());
    expect(screen.getByLabelText("Follow-up mode")).toHaveValue("off");
  });
});
