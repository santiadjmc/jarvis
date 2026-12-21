import { createStore, type StoreApi } from "zustand/vanilla";
import { toBridgeError } from "@/lib/bridgeError";
import {
  DEFAULT_DESKTOP_SETTINGS,
  type DesktopApi,
  type DesktopInfo,
  type DesktopSettings,
  type HotkeyStatus,
  type SettingsPatch,
  type Validation,
} from "@/lib/desktop";

export interface HotkeyOutcome {
  ok: boolean;
  message: string | null;
}

export interface DesktopState {
  settings: DesktopSettings;
  trayAvailable: boolean;
  autostart: boolean;
  hotkey: HotkeyStatus | null;
  loaded: boolean;
  error: string | null;
  start(): () => void;
  load(): Promise<void>;
  update(patch: SettingsPatch): Promise<void>;
  setAutostart(enabled: boolean): Promise<void>;
  validate(accelerator: string): Promise<Validation>;
  rebind(accelerator: string): Promise<HotkeyOutcome>;
  resetHotkey(): Promise<HotkeyOutcome>;
}

export type DesktopStore = StoreApi<DesktopState>;

export function createDesktopStore(api: DesktopApi): DesktopStore {
  return createStore<DesktopState>()((set, get) => {
    const adopt = (info: DesktopInfo) =>
      set({
        settings: info.settings,
        trayAvailable: info.trayAvailable,
        autostart: info.autostart,
        error: null,
      });

    const rebindWith = async (action: () => Promise<HotkeyStatus>): Promise<HotkeyOutcome> => {
      try {
        const hotkey = await action();
        set((state) => ({ hotkey, settings: { ...state.settings, hotkey: hotkey.accelerator } }));
        return { ok: true, message: null };
      } catch (error) {
        return { ok: false, message: toBridgeError(error).message };
      }
    };

    return {
      settings: DEFAULT_DESKTOP_SETTINGS,
      trayAvailable: false,
      autostart: false,
      hotkey: null,
      loaded: false,
      error: null,
      start() {
        void get().load();
        let stopped = false;
        const stops: Array<() => void> = [];
        api
          .onSettings((settings) => set({ settings }))
          .then((stop) => (stopped ? stop() : stops.push(stop)))
          .catch(() => undefined);
        return () => {
          stopped = true;
          stops.forEach((stop) => stop());
        };
      },
      async load() {
        try {
          const [info, hotkey] = await Promise.all([api.info(), api.hotkeyStatus()]);
          adopt(info);
          set({ hotkey, loaded: true });
        } catch (error) {
          set({ loaded: true, error: toBridgeError(error).message });
        }
      },
      async update(patch) {
        const previous = get().settings;
        set({ settings: { ...previous, ...patch } });
        try {
          adopt(await api.setSettings(patch));
        } catch (error) {
          set({ settings: previous, error: toBridgeError(error).message });
        }
      },
      async setAutostart(enabled) {
        const previous = get().autostart;
        set({ autostart: enabled });
        try {
          adopt(await api.setAutostart(enabled));
        } catch (error) {
          set({ autostart: previous, error: toBridgeError(error).message });
        }
      },
      validate: (accelerator) => api.validateHotkey(accelerator),
      rebind: (accelerator) => rebindWith(() => api.setHotkey(accelerator)),
      resetHotkey: () => rebindWith(() => api.resetHotkey()),
    };
  });
}
