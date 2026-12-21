import { load, type Store } from "@tauri-apps/plugin-store";
import { isTauri } from "./bridge";
import {
  CORE_INTENSITIES,
  MOTION_PREFERENCES,
  PERFORMANCE_MODES,
  type CoreIntensity,
  type MotionPreference,
  type PerformanceMode,
} from "./platform";

export interface Prefs {
  performance: PerformanceMode;
  motion: MotionPreference;
  coreIntensity: CoreIntensity;
  showFrameRate: boolean;
  insecureLan: boolean;
  notifications: boolean;
}

export const DEFAULT_PREFS: Prefs = {
  performance: "auto",
  motion: "system",
  coreIntensity: "full",
  showFrameRate: false,
  insecureLan: false,
  notifications: true,
};

export interface PrefsStorage {
  load(): Promise<Prefs>;
  save(prefs: Prefs): Promise<void>;
}

export function sanitisePrefs(
  raw: Partial<Record<keyof Prefs, unknown>> | null | undefined,
): Prefs {
  const performance = PERFORMANCE_MODES.find((mode) => mode === raw?.performance);
  const motion = MOTION_PREFERENCES.find((value) => value === raw?.motion);
  const coreIntensity = CORE_INTENSITIES.find((value) => value === raw?.coreIntensity);
  return {
    performance: performance ?? DEFAULT_PREFS.performance,
    motion: motion ?? DEFAULT_PREFS.motion,
    coreIntensity: coreIntensity ?? DEFAULT_PREFS.coreIntensity,
    showFrameRate: typeof raw?.showFrameRate === "boolean" ? raw.showFrameRate : false,
    insecureLan: typeof raw?.insecureLan === "boolean" ? raw.insecureLan : false,
    notifications: typeof raw?.notifications === "boolean" ? raw.notifications : true,
  };
}

const FILE = "prefs.json";
const LOCAL_KEY = "jarvis.prefs";

function tauriStorage(): PrefsStorage {
  let store: Promise<Store> | null = null;
  const open = () => (store ??= load(FILE, { defaults: {}, autoSave: false }));
  return {
    async load() {
      const handle = await open();
      return sanitisePrefs({
        performance: await handle.get("performance"),
        motion: await handle.get("motion"),
        coreIntensity: await handle.get("coreIntensity"),
        showFrameRate: await handle.get("showFrameRate"),
        insecureLan: await handle.get("insecureLan"),
        notifications: await handle.get("notifications"),
      });
    },
    async save(prefs) {
      const handle = await open();
      await handle.set("performance", prefs.performance);
      await handle.set("motion", prefs.motion);
      await handle.set("coreIntensity", prefs.coreIntensity);
      await handle.set("showFrameRate", prefs.showFrameRate);
      await handle.set("insecureLan", prefs.insecureLan);
      await handle.set("notifications", prefs.notifications);
      await handle.save();
    },
  };
}

function browserStorage(): PrefsStorage {
  return {
    async load() {
      try {
        return sanitisePrefs(JSON.parse(localStorage.getItem(LOCAL_KEY) ?? "null"));
      } catch {
        return DEFAULT_PREFS;
      }
    },
    async save(prefs) {
      localStorage.setItem(LOCAL_KEY, JSON.stringify(prefs));
    },
  };
}

export function createPrefsStorage(): PrefsStorage {
  return isTauri() ? tauriStorage() : browserStorage();
}
