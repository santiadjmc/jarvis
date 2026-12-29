import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toBridgeError } from "./bridgeError";
import type { Language } from "./language";

export type VoiceLocation = "local" | "server";
export type SpeechDevice = "auto" | "gpu" | "cpu";
export type SpeakMode = "always" | "voice" | "never";
export type VoicePhase = "off" | "armed" | "listening" | "transcribing" | "speaking" | "followUp";
export type WakeEngine = "neural" | "keywords";
export type FollowUpMode = "question" | "always";
export type WakeOutcome = "confident" | "verified" | "unverified" | "rejected";
export type VoiceSource = "wake" | "talk" | "mic" | "test";

export interface VoiceSettings {
  location: VoiceLocation;
  wakeEnabled: boolean;
  wakePhrase: string;
  wakeSensitivity: number;
  wakeEngine: WakeEngine;
  wakeVerify: boolean;
  wakeOwnerPeak: number | null;
  followUp: boolean;
  followUpMode: FollowUpMode;
  followUpSecs: number;
  followUpChain: number;
  pttEnabled: boolean;
  talkShortcut: string | null;
  inputDevice: string | null;
  outputDevice: string | null;
  speakMode: SpeakMode;
  language: string | null;
  localStt: string;
  localTts: string;
  localTtsVoice: number;
  englishVoice: string;
  spanishVoice: string;
  speechDevice: SpeechDevice;
  serverSttEngine: string | null;
  serverTtsEngine: string | null;
  serverTtsVoice: string | null;
  keepRecordings: boolean;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  location: "local",
  wakeEnabled: false,
  wakePhrase: "Hey Jarvis",
  wakeSensitivity: 0.5,
  wakeEngine: "neural",
  wakeVerify: true,
  wakeOwnerPeak: null,
  followUp: true,
  followUpMode: "question",
  followUpSecs: 6,
  followUpChain: 3,
  pttEnabled: true,
  talkShortcut: null,
  inputDevice: null,
  outputDevice: null,
  speakMode: "voice",
  language: null,
  localStt: "zipformer-en-20m",
  localTts: "piper-lessac",
  localTtsVoice: 0,
  englishVoice: "bm_george",
  spanishVoice: "em_alex",
  speechDevice: "auto",
  serverSttEngine: null,
  serverTtsEngine: null,
  serverTtsVoice: null,
  keepRecordings: false,
};

export interface VoiceStateInfo {
  phase: VoicePhase;
  source: VoiceSource | null;
  paused: boolean;
  micLive: boolean;
  wakeReady: boolean;
  error: string | null;
  location: VoiceLocation;
}

export type VoiceEvent =
  | ({ type: "state" } & VoiceStateInfo)
  | { type: "level"; level: number; speaking: boolean }
  | { type: "partial"; turn: number; text: string; source: VoiceSource }
  | {
      type: "final";
      turn: number;
      text: string;
      source: VoiceSource;
      latencyMs: number;
      language: Language;
    }
  | { type: "notice"; code: string; message: string; source: VoiceSource | null }
  | { type: "spoke"; firstAudioMs: number; location: VoiceLocation }
  | { type: "wakeScore"; score: number; low: number; high: number }
  | { type: "wakeHeard"; score: number; outcome: WakeOutcome; heard: string | null };

export interface AudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface AudioDevices {
  inputs: AudioDevice[];
  outputs: AudioDevice[];
}

export const MULTILINGUAL_VOICE_MODEL = "kokoro-multi-fp32";
export const LANGUAGE_NOTICE = "language_model_missing";

export const ENGLISH_VOICES: { id: string; label: string }[] = [
  { id: "bm_george", label: "George (British, male)" },
  { id: "bm_lewis", label: "Lewis (British, male)" },
  { id: "bm_daniel", label: "Daniel (British, male)" },
  { id: "bm_fable", label: "Fable (British, male)" },
  { id: "bf_emma", label: "Emma (British, female)" },
  { id: "bf_alice", label: "Alice (British, female)" },
  { id: "bf_isabella", label: "Isabella (British, female)" },
  { id: "bf_lily", label: "Lily (British, female)" },
  { id: "am_adam", label: "Adam (American, male)" },
  { id: "am_michael", label: "Michael (American, male)" },
  { id: "am_echo", label: "Echo (American, male)" },
  { id: "am_eric", label: "Eric (American, male)" },
  { id: "am_liam", label: "Liam (American, male)" },
  { id: "am_onyx", label: "Onyx (American, male)" },
  { id: "af_heart", label: "Heart (American, female)" },
  { id: "af_bella", label: "Bella (American, female)" },
  { id: "af_nicole", label: "Nicole (American, female)" },
  { id: "af_sarah", label: "Sarah (American, female)" },
  { id: "af_sky", label: "Sky (American, female)" },
];

export const SPANISH_VOICES: { id: string; label: string }[] = [
  { id: "em_alex", label: "Alex (male)" },
  { id: "em_santa", label: "Santa (male)" },
  { id: "ef_dora", label: "Dora (female)" },
];

export type ModelKind = "stt" | "tts" | "wake" | "runtime";

export interface GpuStatus {
  supported: boolean;
  runtimeInstalled: boolean;
  missingSystem: string[];
  hint: string;
  active: boolean;
  failed: boolean;
}

export const NO_GPU: GpuStatus = {
  supported: false,
  runtimeInstalled: false,
  missingSystem: [],
  hint: "",
  active: false,
  failed: false,
};

export interface VoiceModel {
  id: string;
  kind: ModelKind;
  family: string;
  label: string;
  detail: string;
  sizeBytes: number;
  languages: string[];
  partials: boolean;
  voices: string[];
  installed: boolean;
  downloading: boolean;
  diskBytes: number;
}

export type ModelProgressState =
  "downloading" | "unpacking" | "ready" | "failed" | "cancelled" | "removed";

export interface ModelProgress {
  id: string;
  state: ModelProgressState;
  received: number;
  total: number;
  error: string | null;
}

export type Unlisten = () => void;

export interface VoiceApi {
  state(): Promise<VoiceStateInfo | null>;
  settings(): Promise<VoiceSettings>;
  setSettings(patch: Partial<VoiceSettings>): Promise<VoiceSettings>;
  devices(): Promise<AudioDevices>;
  models(): Promise<VoiceModel[]>;
  gpuStatus(): Promise<GpuStatus>;
  restart(): Promise<void>;
  downloadModel(id: string): Promise<void>;
  cancelModel(id: string): Promise<void>;
  removeModel(id: string): Promise<void>;
  wakeSupports(phrase: string): Promise<boolean | null>;
  meter(on: boolean): Promise<void>;
  wakeTest(on: boolean): Promise<void>;
  turnOrigin(spoken: boolean): Promise<void>;
  testListen(): Promise<void>;
  listen(): Promise<void>;
  finish(): Promise<void>;
  presence(active: boolean): Promise<void>;
  speak(text: string, language?: Language): Promise<void>;
  speakMore(text: string, language?: Language): Promise<void>;
  replyExpects(expects: boolean): Promise<void>;
  stopSpeaking(): Promise<void>;
  cancel(): Promise<void>;
  pause(paused: boolean): Promise<void>;
  onEvent(handler: (event: VoiceEvent) => void): Promise<Unlisten>;
  onModel(handler: (progress: ModelProgress) => void): Promise<Unlisten>;
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw toBridgeError(error);
  }
}

export function createTauriVoice(): VoiceApi {
  return {
    state: () => call("voice_state"),
    settings: () => call("voice_settings_get"),
    setSettings: (patch) => call("voice_settings_set", { patch }),
    devices: () => call("voice_devices"),
    models: () => call("voice_models"),
    gpuStatus: () => call("voice_gpu_status"),
    restart: () => call("voice_restart"),
    downloadModel: (id) => call("voice_model_download", { id }),
    cancelModel: (id) => call("voice_model_cancel", { id }),
    removeModel: (id) => call("voice_model_remove", { id }),
    wakeSupports: (phrase) => call("voice_wake_supports", { phrase }),
    meter: (on) => call("voice_meter", { on }),
    wakeTest: (on) => call("voice_wake_test", { on }),
    turnOrigin: (spoken) => call("voice_turn_origin", { spoken }),
    testListen: () => call("voice_test_listen"),
    listen: () => call("voice_listen"),
    finish: () => call("voice_finish"),
    presence: (active) => call("voice_presence", { active }),
    speak: (text, language) => call("voice_speak", { text, language: language ?? null }),
    speakMore: (text, language) => call("voice_speak_more", { text, language: language ?? null }),
    replyExpects: (expects) => call("voice_reply_expects", { expects }),
    stopSpeaking: () => call("voice_stop_speaking"),
    cancel: () => call("voice_cancel"),
    pause: (paused) => call("voice_pause", { paused }),
    onEvent: (handler) =>
      listen<VoiceEvent>("jarvis://voice", (message) => handler(message.payload)),
    onModel: (handler) =>
      listen<ModelProgress>("jarvis://voice-model", (message) => handler(message.payload)),
  };
}

export function createBrowserVoice(): VoiceApi {
  let settings = DEFAULT_VOICE_SETTINGS;
  const none = async (): Promise<Unlisten> => () => undefined;
  return {
    state: async () => null,
    settings: async () => settings,
    setSettings: async (patch) => {
      settings = { ...settings, ...patch };
      return settings;
    },
    devices: async () => ({ inputs: [], outputs: [] }),
    models: async () => [],
    gpuStatus: async () => NO_GPU,
    restart: async () => undefined,
    downloadModel: async () => undefined,
    cancelModel: async () => undefined,
    removeModel: async () => undefined,
    wakeSupports: async () => null,
    meter: async () => undefined,
    wakeTest: async () => undefined,
    turnOrigin: async () => undefined,
    testListen: async () => undefined,
    listen: async () => undefined,
    finish: async () => undefined,
    presence: async () => undefined,
    speak: async () => undefined,
    speakMore: async () => undefined,
    replyExpects: async () => undefined,
    stopSpeaking: async () => undefined,
    cancel: async () => undefined,
    pause: async () => undefined,
    onEvent: none,
    onModel: none,
  };
}
