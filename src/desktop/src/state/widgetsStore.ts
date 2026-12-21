import { createStore, type StoreApi } from "zustand/vanilla";
import { toBridgeError } from "@/lib/bridgeError";
import {
  DEFAULT_WIDGET_SETTINGS,
  sanitiseWidgetSettings,
  type MonitorInfo,
  type WidgetFeed,
  type WidgetKind,
  type WidgetSettings,
  type WidgetsApi,
} from "@/lib/widgets";

export interface WidgetsState {
  settings: WidgetSettings;
  monitors: MonitorInfo[];
  feed: WidgetFeed;
  loaded: boolean;
  error: string | null;
  start(): () => void;
  load(): Promise<void>;
  update(patch: Partial<WidgetSettings>): Promise<void>;
  toggleItem(kind: WidgetKind, on: boolean): Promise<void>;
  refreshMonitors(): Promise<void>;
  setFeed(feed: WidgetFeed): void;
  publishFeed(feed: WidgetFeed): void;
}

export type WidgetsStore = StoreApi<WidgetsState>;

export const EMPTY_FEED: WidgetFeed = { proactive: null, unread: 0 };

export function createWidgetsStore(api: WidgetsApi): WidgetsStore {
  return createStore<WidgetsState>()((set, get) => ({
    settings: DEFAULT_WIDGET_SETTINGS,
    monitors: [],
    feed: EMPTY_FEED,
    loaded: false,
    error: null,

    start() {
      void get().load();
      let stopped = false;
      const stops: Array<() => void> = [];
      const keep = (promise: Promise<() => void>) =>
        promise.then((stop) => (stopped ? stop() : stops.push(stop))).catch(() => undefined);
      keep(api.onChanged((settings) => set({ settings: sanitiseWidgetSettings(settings) })));
      keep(api.onFeed((feed) => set({ feed })));
      api
        .feed()
        .then((feed) => {
          if (feed && get().feed === EMPTY_FEED) set({ feed });
        })
        .catch(() => undefined);
      return () => {
        stopped = true;
        stops.forEach((stop) => stop());
      };
    },

    async load() {
      try {
        set({ settings: sanitiseWidgetSettings(await api.get()), loaded: true, error: null });
      } catch (error) {
        set({ loaded: true, error: toBridgeError(error).message });
      }
    },

    async update(patch) {
      const previous = get().settings;
      const next = sanitiseWidgetSettings({ ...previous, ...patch });
      set({ settings: next, error: null });
      try {
        set({ settings: sanitiseWidgetSettings(await api.set(next)) });
      } catch (error) {
        set({ settings: previous, error: toBridgeError(error).message });
      }
    },

    async toggleItem(kind, on) {
      const items = get().settings.items.filter((item) => item !== kind);
      await get().update({ items: on ? [...items, kind] : items });
    },

    async refreshMonitors() {
      try {
        set({ monitors: await api.monitors() });
      } catch {
        set({ monitors: [] });
      }
    },

    setFeed(feed) {
      set({ feed });
    },

    publishFeed(feed) {
      set({ feed });
      api.publishFeed(feed).catch(() => undefined);
    },
  }));
}
