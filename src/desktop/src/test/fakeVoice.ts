import { vi } from "vitest";
import {
  DEFAULT_VOICE_SETTINGS,
  NO_GPU,
  type GpuStatus,
  type ModelProgress,
  type VoiceApi,
  type VoiceEvent,
  type VoiceModel,
  type VoiceSettings,
  type VoiceStateInfo,
} from "@/lib/voice";
import type { Language } from "@/lib/language";

export function voiceModel(
  overrides: Partial<VoiceModel> & Pick<VoiceModel, "id" | "kind">,
): VoiceModel {
  return {
    family: "x",
    label: overrides.id,
    detail: "",
    sizeBytes: 100_000_000,
    languages: ["en"],
    partials: false,
    voices: [],
    installed: false,
    downloading: false,
    diskBytes: 0,
    ...overrides,
  };
}

export const MODELS: VoiceModel[] = [
  voiceModel({
    id: "zipformer-en-20m",
    kind: "stt",
    label: "Zipformer English (streaming)",
    sizeBytes: 107_569_151,
    partials: true,
    installed: true,
  }),
  voiceModel({
    id: "whisper-tiny-en",
    kind: "stt",
    label: "Whisper tiny (English)",
    sizeBytes: 118_071_777,
  }),
  voiceModel({
    id: "piper-lessac",
    kind: "tts",
    label: "Piper Lessac (US English)",
    sizeBytes: 20_969_179,
    installed: true,
  }),
  voiceModel({
    id: "kokoro-en",
    kind: "tts",
    label: "Kokoro (English, 11 voices)",
    sizeBytes: 103_248_205,
    voices: ["Default", "Bella", "Nicole"],
  }),
  voiceModel({
    id: "kws-zipformer",
    kind: "wake",
    label: "Wake word model",
    sizeBytes: 17_626_723,
  }),
];

export function voiceState(overrides: Partial<VoiceStateInfo> = {}): VoiceStateInfo {
  return {
    phase: "off",
    source: null,
    paused: false,
    micLive: false,
    wakeReady: false,
    error: null,
    location: "local",
    ...overrides,
  };
}

export interface FakeVoiceOptions {
  settings?: Partial<VoiceSettings>;
  models?: VoiceModel[];
  state?: VoiceStateInfo | null;
  gpu?: GpuStatus;
  updateError?: { code: string; message: string };
}

export function createFakeVoice(options: FakeVoiceOptions = {}) {
  let settings: VoiceSettings = { ...DEFAULT_VOICE_SETTINGS, ...options.settings };
  let models = options.models ?? MODELS;
  const events = new Set<(event: VoiceEvent) => void>();
  const progress = new Set<(progress: ModelProgress) => void>();
  const spoken: string[] = [];
  const spokenLanguages: Array<Language | undefined> = [];
  const meter: boolean[] = [];
  const wakeTest: boolean[] = [];
  const origins: boolean[] = [];
  const expects: boolean[] = [];
  const subscribe =
    <T>(set: Set<(value: T) => void>) =>
    async (handler: (value: T) => void) => {
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    };
  const api: VoiceApi = {
    state: vi.fn(async () => options.state ?? null),
    settings: vi.fn(async () => settings),
    setSettings: vi.fn(async (patch) => {
      if (options.updateError) throw options.updateError;
      settings = { ...settings, ...patch };
      return settings;
    }),
    devices: vi.fn(async () => ({
      inputs: [
        { id: "alsa:default", name: "Default mic", isDefault: true },
        { id: "alsa:usb", name: "USB headset", isDefault: false },
      ],
      outputs: [{ id: "alsa:out", name: "Speakers", isDefault: true }],
    })),
    models: vi.fn(async () => models),
    gpuStatus: vi.fn(async () => options.gpu ?? NO_GPU),
    restart: vi.fn(async () => undefined),
    downloadModel: vi.fn(async () => undefined),
    cancelModel: vi.fn(async () => undefined),
    removeModel: vi.fn(async () => undefined),
    wakeSupports: vi.fn(async () => true),
    meter: vi.fn(async (on: boolean) => {
      meter.push(on);
    }),
    wakeTest: vi.fn(async (on: boolean) => {
      wakeTest.push(on);
    }),
    turnOrigin: vi.fn(async (spoken: boolean) => {
      origins.push(spoken);
    }),
    testListen: vi.fn(async () => undefined),
    listen: vi.fn(async () => undefined),
    finish: vi.fn(async () => undefined),
    presence: vi.fn(async () => undefined),
    speak: vi.fn(async (text: string, language?: Language) => {
      spoken.push(text);
      spokenLanguages.push(language);
    }),
    speakMore: vi.fn(async (text: string, language?: Language) => {
      spoken.push(text);
      spokenLanguages.push(language);
    }),
    replyExpects: vi.fn(async (value: boolean) => {
      expects.push(value);
    }),
    stopSpeaking: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    onEvent: subscribe(events),
    onModel: subscribe(progress),
  };
  return {
    api,
    spoken,
    spokenLanguages,
    meter,
    wakeTest,
    origins,
    expects,
    emit: (event: VoiceEvent) => events.forEach((handler) => handler(event)),
    emitState: (overrides: Partial<VoiceStateInfo>) =>
      events.forEach((handler) => handler({ type: "state", ...voiceState(overrides) })),
    emitProgress: (value: ModelProgress) => progress.forEach((handler) => handler(value)),
    setModels: (next: VoiceModel[]) => {
      models = next;
    },
    settings: () => settings,
  };
}
