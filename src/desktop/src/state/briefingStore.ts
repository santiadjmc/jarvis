import { createStore, type StoreApi } from "zustand/vanilla";
import { toBridgeError } from "@/lib/bridgeError";
import {
  assembleBriefing,
  DEFAULT_BRIEFING_SETTINGS,
  speakDecision,
  type BriefingApi,
  type BriefingCard,
  type BriefingDue,
  type BriefingSettings,
  type SpeakReason,
  type WeatherInfo,
} from "@/lib/briefing";
import type { AgendaStore } from "./agendaStore";
import type { ConnectionStore } from "./connectionStore";
import type { DesktopStore } from "./desktopStore";
import type { ProactiveStore } from "./proactiveStore";
import type { UiStore } from "./uiStore";
import type { VoiceStore } from "./voiceStore";
import type { WeatherStore } from "./weatherStore";
import type { WidgetsStore } from "./widgetsStore";

export const WAITING_LIMIT_MS = 3 * 60 * 60_000;
export const WEATHER_TIMEOUT_MS = 8_000;
export const SNOOZE_CHOICES = [15, 60] as const;

export interface BriefingState {
  settings: BriefingSettings;
  card: BriefingCard | null;
  loaded: boolean;
  error: string | null;
  lastSpeech: SpeakReason | null;
  lastNotified: boolean | null;
  start(deliver?: boolean): () => void;
  load(): Promise<void>;
  update(patch: Partial<BriefingSettings>): Promise<void>;
  receive(due: BriefingDue): Promise<void>;
  briefNow(): Promise<void>;
  dismiss(): void;
  snooze(minutes: number): void;
}

export type BriefingStore = StoreApi<BriefingState>;

export interface BriefingDeps {
  api: BriefingApi;
  connection: ConnectionStore;
  agenda: AgendaStore;
  proactive: ProactiveStore;
  weather: WeatherStore;
  voice: VoiceStore;
  ui: UiStore;
  desktop: DesktopStore;
  widgets: WidgetsStore;
  notify?(title: string, body?: string): void;
  windowFocused?(): boolean;
  now?(): number;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

export function createBriefingStore(deps: BriefingDeps): BriefingStore {
  const { api } = deps;
  const now = deps.now ?? (() => Date.now());
  let waiting: Array<{ due: BriefingDue; at: number }> = [];
  let speakingId: string | null = null;
  let chain: Promise<void> = Promise.resolve();

  return createStore<BriefingState>()((set, get) => {
    const connected = () => deps.connection.getState().phase === "connected";

    const flush = () => {
      if (!connected() || waiting.length === 0) return;
      const ready = waiting.filter((entry) => now() - entry.at <= WAITING_LIMIT_MS);
      waiting = [];
      for (const entry of ready) void get().receive(entry.due);
    };

    const quiet = () => api.quietNow().catch(() => false);

    const assemble = async (due: BriefingDue): Promise<BriefingCard> => {
      await deps.agenda.getState().load();
      const { settings } = get();
      let weather: WeatherInfo | null = null;
      if (settings.weather && due.kind !== "evening") {
        const location = deps.widgets.getState().settings.weatherLocation;
        weather = await withTimeout(deps.weather.getState().load(location), WEATHER_TIMEOUT_MS);
      }
      const agenda = deps.agenda.getState();
      const proactive = deps.proactive.getState();
      return assembleBriefing({
        kind: due.kind,
        now: now(),
        events: agenda.events,
        tasks: agenda.tasks,
        unread: proactive.unread,
        recent: proactive.recent,
        weather,
      });
    };

    const present = async (due: BriefingDue) => {
      const card = await assemble(due);
      set({ card });
      await api.publish(card).catch(() => undefined);
      const { settings } = get();
      const isQuiet = await quiet();
      const notifications =
        deps.ui.getState().notifications && !deps.desktop.getState().settings.notificationsPaused;
      const focused = deps.windowFocused?.() ?? false;
      const notify =
        settings.notify && notifications && !isQuiet && !(due.reason === "manual" && focused);
      if (notify) deps.notify?.(card.title, card.headline);
      set({ lastNotified: notify });

      const voice = deps.voice.getState();
      const plan = voice.plan(true);
      const model = voice.models.find((entry) => entry.id === voice.settings.localTts);
      const decision = speakDecision({
        briefing: settings,
        voice: voice.settings,
        phase: voice.info?.phase ?? "off",
        quiet: isQuiet,
        notificationsPaused: deps.desktop.getState().settings.notificationsPaused,
        canSpeak: plan.serverSpeech !== null || (plan.local && model?.installed === true),
      });
      set({ lastSpeech: decision.reason });
      if (decision.speak) {
        speakingId = card.id;
        voice.speak(card.spoken);
      }
    };

    const stopSpeech = (id: string | null) => {
      if (id !== null && speakingId === id) {
        speakingId = null;
        deps.voice.getState().stopSpeaking();
      }
    };

    return {
      settings: DEFAULT_BRIEFING_SETTINGS,
      card: null,
      loaded: false,
      error: null,
      lastSpeech: null,
      lastNotified: null,

      start(deliver = false) {
        void get().load();
        let stopped = false;
        const stops: Array<() => void> = [];
        const keep = (promise: Promise<() => void>) =>
          promise.then((stop) => (stopped ? stop() : stops.push(stop))).catch(() => undefined);
        const listeners: Array<Promise<() => void>> = [
          api.onCard((card) => set({ card })),
          api.onSettings((settings) => set({ settings })),
        ];
        api
          .current()
          .then((card) => set({ card }))
          .catch(() => undefined);
        if (deliver) {
          listeners.push(api.onDue((due) => void get().receive(due)));
          stops.push(deps.connection.subscribe(flush));
        }
        listeners.forEach(keep);
        if (deliver) {
          Promise.allSettled(listeners)
            .then(() => api.ready())
            .then((dues) => dues.forEach((due) => void get().receive(due)))
            .catch(() => undefined);
        }
        return () => {
          stopped = true;
          stops.forEach((stop) => stop());
        };
      },

      async load() {
        try {
          set({ settings: await api.settings(), loaded: true, error: null });
        } catch (error) {
          set({ loaded: true, error: toBridgeError(error).message });
        }
      },

      async update(patch) {
        const previous = get().settings;
        const next = { ...previous, ...patch };
        set({ settings: next, error: null });
        try {
          set({ settings: await api.setSettings(next) });
        } catch (error) {
          set({ settings: previous, error: toBridgeError(error).message });
        }
      },

      receive(due) {
        if (!connected()) {
          waiting = [...waiting.filter((entry) => entry.due.kind !== due.kind), { due, at: now() }];
          return Promise.resolve();
        }
        chain = chain.then(() => present(due)).catch(() => undefined);
        return chain;
      },

      async briefNow() {
        try {
          await api.now();
        } catch (error) {
          set({ error: toBridgeError(error).message });
        }
      },

      dismiss() {
        const { card } = get();
        if (!card) return;
        set({ card: null });
        stopSpeech(card.id);
        api.dismiss(card.id).catch(() => undefined);
      },

      snooze(minutes) {
        const { card } = get();
        if (!card) return;
        set({ card: null });
        stopSpeech(card.id);
        api.snooze(card.id, minutes).catch(() => undefined);
      },
    };
  });
}
