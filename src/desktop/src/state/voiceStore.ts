import { createStore, type StoreApi } from "zustand/vanilla";
import { toBridgeError } from "@/lib/bridgeError";
import {
  DEFAULT_VOICE_SETTINGS,
  NO_GPU,
  type AudioDevices,
  type GpuStatus,
  type ModelProgress,
  type VoiceApi,
  type VoiceEvent,
  type VoiceModel,
  type VoiceSettings,
  type VoiceSource,
  type VoiceStateInfo,
  type WakeOutcome,
} from "@/lib/voice";
import type { Language } from "@/lib/language";
import type { UiStore } from "./uiStore";

export const SAMPLE_TEXT = "Hello, I am Jarvis. This is how I sound.";

export interface ServerSpeech {
  engine?: string;
  voice?: string;
  language?: string;
}

export interface VoicePlan {
  serverSpeech: ServerSpeech | null;
  local: boolean;
}

export const NO_SPEECH: VoicePlan = { serverSpeech: null, local: false };

export interface VoiceNotice {
  code: string;
  message: string;
  source: VoiceSource | null;
  at: number;
}

export interface FinalTurn {
  turn: number;
  text: string;
  source: VoiceSource;
  latencyMs: number;
  language: Language;
}

export interface WakeTestState {
  active: boolean;
  scores: number[];
  low: number;
  high: number;
  last: { score: number; outcome: WakeOutcome; heard: string | null; at: number } | null;
  peak: number;
}

export const WAKE_SCORE_HISTORY = 60;

export const IDLE_WAKE_TEST: WakeTestState = {
  active: false,
  scores: [],
  low: 0.18,
  high: 0.55,
  last: null,
  peak: 0,
};

export interface VoiceState {
  settings: VoiceSettings;
  loaded: boolean;
  info: VoiceStateInfo | null;
  level: number;
  partial: string;
  notice: VoiceNotice | null;
  lastFinal: FinalTurn | null;
  handledTurn: number | null;
  lastSpoke: { firstAudioMs: number; location: string } | null;
  devices: AudioDevices;
  models: VoiceModel[];
  gpu: GpuStatus;
  progress: Record<string, ModelProgress>;
  wakeTest: WakeTestState;
  testing: boolean;
  testResult: string | null;
  error: string | null;
  start(): () => void;
  load(): Promise<void>;
  update(patch: Partial<VoiceSettings>): Promise<boolean>;
  pause(paused: boolean): Promise<void>;
  refreshDevices(): Promise<void>;
  refreshModels(): Promise<void>;
  refreshGpu(): Promise<void>;
  restart(): void;
  claimFinal(): FinalTurn | null;
  downloadModel(id: string): Promise<void>;
  cancelModel(id: string): Promise<void>;
  removeModel(id: string): Promise<void>;
  meter(on: boolean): Promise<void>;
  startWakeTest(): Promise<void>;
  stopWakeTest(): Promise<void>;
  resetWakePeak(): void;
  noteTurn(spoken: boolean): void;
  testListen(): Promise<void>;
  listen(): void;
  finish(): void;
  tapMic(): void;
  setPresence(active: boolean): void;
  playSample(): Promise<void>;
  wakeSupports(phrase: string): Promise<boolean | null>;
  speak(text: string, language?: Language): void;
  speakMore(text: string, language?: Language): void;
  replyExpects(expects: boolean): void;
  stopSpeaking(): void;
  cancel(): void;
  plan(spoken: boolean, speak?: boolean, language?: Language): VoicePlan;
  dismissNotice(): void;
}

export type VoiceStore = StoreApi<VoiceState>;

export interface VoiceDeps {
  api: VoiceApi;
  ui: UiStore;
  serverCanSpeak: () => boolean;
  now?: () => number;
}

export function wantsSpeech(
  settings: VoiceSettings,
  spoken: boolean,
  speak: boolean = false,
): boolean {
  if (settings.speakMode === "never") return false;
  return settings.speakMode === "always" || spoken || speak;
}

export function createVoiceStore(deps: VoiceDeps): VoiceStore {
  const { api, ui } = deps;
  const now = deps.now ?? (() => Date.now());
  return createStore<VoiceState>()((set, get) => {
    const fail = (error: unknown) => set({ error: toBridgeError(error).message });

    const apply = (event: VoiceEvent) => {
      switch (event.type) {
        case "state": {
          const { type: _type, ...info } = event;
          void _type;
          set({ info });
          ui.getState().setCoreInput({
            listening: info.phase === "listening" || info.phase === "followUp",
            speaking: info.phase === "speaking",
            ...(info.phase === "listening" || info.phase === "speaking" ? {} : { level: 0 }),
          });
          if (info.phase !== "listening" && info.phase !== "transcribing") set({ partial: "" });
          break;
        }
        case "level":
          set({ level: event.level });
          ui.getState().setCoreInput({ level: event.level });
          break;
        case "partial":
          set({ partial: event.text });
          break;
        case "final":
          set({
            partial: "",
            lastFinal: {
              turn: event.turn,
              text: event.text,
              source: event.source,
              latencyMs: event.latencyMs,
              language: event.language ?? "en",
            },
            ...(event.source === "test" ? { testing: false, testResult: event.text } : {}),
          });
          break;
        case "notice":
          set({
            notice: { code: event.code, message: event.message, source: event.source, at: now() },
            partial: "",
            ...(event.source === "test" || get().testing ? { testing: false } : {}),
          });
          break;
        case "spoke":
          set({ lastSpoke: { firstAudioMs: event.firstAudioMs, location: event.location } });
          break;
        case "wakeScore":
          set((state) => ({
            wakeTest: {
              ...state.wakeTest,
              scores: [...state.wakeTest.scores, event.score].slice(-WAKE_SCORE_HISTORY),
              low: event.low,
              high: event.high,
              peak: Math.max(state.wakeTest.peak, event.score),
            },
          }));
          break;
        case "wakeHeard":
          set((state) => ({
            wakeTest: {
              ...state.wakeTest,
              last: { score: event.score, outcome: event.outcome, heard: event.heard, at: now() },
            },
          }));
          break;
      }
    };

    const applyProgress = (progress: ModelProgress) => {
      set((state) => {
        const next = { ...state.progress, [progress.id]: progress };
        const finished =
          progress.state === "ready" ||
          progress.state === "removed" ||
          progress.state === "cancelled" ||
          progress.state === "failed";
        if (finished) {
          void get().refreshModels();
          void get().refreshGpu();
          if (progress.state !== "failed") delete next[progress.id];
        }
        return { progress: next };
      });
    };

    return {
      settings: DEFAULT_VOICE_SETTINGS,
      loaded: false,
      info: null,
      level: 0,
      partial: "",
      notice: null,
      lastFinal: null,
      handledTurn: null,
      lastSpoke: null,
      devices: { inputs: [], outputs: [] },
      models: [],
      gpu: NO_GPU,
      progress: {},
      wakeTest: IDLE_WAKE_TEST,
      testing: false,
      testResult: null,
      error: null,
      start() {
        void get().load();
        let stopped = false;
        const stops: Array<() => void> = [];
        const keep = (promise: Promise<() => void>) =>
          promise.then((stop) => (stopped ? stop() : stops.push(stop))).catch(() => undefined);
        keep(api.onEvent(apply));
        keep(api.onModel(applyProgress));
        return () => {
          stopped = true;
          stops.forEach((stop) => stop());
        };
      },
      async load() {
        try {
          const [settings, info] = await Promise.all([api.settings(), api.state()]);
          set({ settings, info, loaded: true, error: null });
          if (info) {
            ui.getState().setCoreInput({
              listening: info.phase === "listening",
              speaking: info.phase === "speaking",
            });
          }
          await Promise.all([get().refreshModels(), get().refreshGpu(), get().refreshDevices()]);
        } catch (error) {
          set({ loaded: true });
          fail(error);
        }
      },
      async update(patch) {
        const previous = get().settings;
        set({ settings: { ...previous, ...patch }, error: null });
        try {
          set({ settings: await api.setSettings(patch) });
          if (patch.speechDevice) void get().refreshGpu();
          return true;
        } catch (error) {
          set({ settings: previous });
          fail(error);
          return false;
        }
      },
      async pause(paused) {
        try {
          await api.pause(paused);
        } catch (error) {
          fail(error);
        }
      },
      async refreshDevices() {
        try {
          set({ devices: await api.devices() });
        } catch (error) {
          fail(error);
        }
      },
      async refreshModels() {
        try {
          set({ models: await api.models() });
        } catch (error) {
          fail(error);
        }
      },
      async refreshGpu() {
        try {
          set({ gpu: await api.gpuStatus() });
        } catch (error) {
          fail(error);
        }
      },
      claimFinal() {
        const { lastFinal, handledTurn } = get();
        if (!lastFinal || lastFinal.turn === handledTurn) return null;
        set({ handledTurn: lastFinal.turn });
        return lastFinal;
      },
      restart() {
        void api.restart().catch(fail);
      },
      async downloadModel(id) {
        set((state) => ({
          progress: {
            ...state.progress,
            [id]: { id, state: "downloading", received: 0, total: 0, error: null },
          },
        }));
        try {
          await api.downloadModel(id);
        } catch (error) {
          set((state) => {
            const next = { ...state.progress };
            delete next[id];
            return { progress: next };
          });
          fail(error);
        }
      },
      async cancelModel(id) {
        try {
          await api.cancelModel(id);
        } catch (error) {
          fail(error);
        }
      },
      async removeModel(id) {
        try {
          await api.removeModel(id);
          await get().refreshModels();
        } catch (error) {
          fail(error);
        }
      },
      async meter(on) {
        try {
          await api.meter(on);
        } catch (error) {
          fail(error);
        }
      },
      async startWakeTest() {
        set({ wakeTest: { ...IDLE_WAKE_TEST, active: true } });
        try {
          await api.wakeTest(true);
        } catch (error) {
          set({ wakeTest: IDLE_WAKE_TEST });
          fail(error);
        }
      },
      async stopWakeTest() {
        if (!get().wakeTest.active) return;
        set((state) => ({ wakeTest: { ...state.wakeTest, active: false } }));
        try {
          await api.wakeTest(false);
        } catch (error) {
          fail(error);
        }
      },
      resetWakePeak() {
        set((state) => ({ wakeTest: { ...state.wakeTest, peak: 0, last: null } }));
      },
      noteTurn(spoken) {
        api.turnOrigin(spoken).catch(() => undefined);
      },
      async testListen() {
        set({ testing: true, testResult: null, notice: null, partial: "" });
        try {
          await api.testListen();
        } catch (error) {
          set({ testing: false });
          fail(error);
        }
      },
      listen() {
        api.listen().catch((error) => fail(error));
      },
      finish() {
        api.finish().catch((error) => fail(error));
      },
      tapMic() {
        const phase = get().info?.phase ?? "off";
        if (phase === "listening") get().finish();
        else if (phase === "transcribing") get().cancel();
        else if (phase === "speaking") get().stopSpeaking();
        else get().listen();
      },
      setPresence(active) {
        api.presence(active).catch(() => undefined);
      },
      async playSample() {
        try {
          await api.speak(SAMPLE_TEXT);
        } catch (error) {
          fail(error);
        }
      },
      async wakeSupports(phrase) {
        try {
          return await api.wakeSupports(phrase);
        } catch {
          return null;
        }
      },
      speak(text, language) {
        api.speak(text, language).catch(() => undefined);
      },
      speakMore(text, language) {
        api.speakMore(text, language).catch(() => undefined);
      },
      replyExpects(expects) {
        api.replyExpects(expects).catch(() => undefined);
      },
      stopSpeaking() {
        api.stopSpeaking().catch(() => undefined);
      },
      cancel() {
        api.cancel().catch(() => undefined);
      },
      plan(spoken, speak = false, language) {
        const { settings } = get();
        if (!wantsSpeech(settings, spoken, speak)) return NO_SPEECH;
        if (settings.location === "server") {
          if (!deps.serverCanSpeak()) return NO_SPEECH;
          const replyLanguage = language ?? settings.language;
          return {
            local: false,
            serverSpeech: {
              ...(settings.serverTtsEngine ? { engine: settings.serverTtsEngine } : {}),
              ...(settings.serverTtsVoice ? { voice: settings.serverTtsVoice } : {}),
              ...(replyLanguage ? { language: replyLanguage } : {}),
            },
          };
        }
        return { serverSpeech: null, local: true };
      },
      dismissNotice() {
        set({ notice: null });
      },
    };
  });
}
