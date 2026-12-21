import { createStore, type StoreApi } from "zustand/vanilla";
import { createPrefsStorage, DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import type { MotionPreference, PerformanceMode } from "@/lib/platform";

export type ToastTone = "info" | "success" | "warning" | "danger";

export interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  message?: string;
  durationMs: number;
}

export interface ToastInput {
  tone?: ToastTone;
  title: string;
  message?: string;
  durationMs?: number;
}

export interface UiState {
  performance: PerformanceMode;
  motion: MotionPreference;
  settingsOpen: boolean;
  toasts: ToastItem[];
  loadPrefs(): Promise<void>;
  setPerformance(mode: PerformanceMode): void;
  setMotion(preference: MotionPreference): void;
  openSettings(): void;
  closeSettings(): void;
  pushToast(input: ToastInput): number;
  dismissToast(id: number): void;
}

export type UiStore = StoreApi<UiState>;

export function createUiStore(storage: PrefsStorage = createPrefsStorage()): UiStore {
  let nextToast = 1;
  return createStore<UiState>()((set, get) => {
    const persist = () => {
      const { performance, motion } = get();
      storage.save({ performance, motion }).catch(() => undefined);
    };
    return {
      ...DEFAULT_PREFS,
      settingsOpen: false,
      toasts: [],
      async loadPrefs() {
        const prefs = await storage.load().catch(() => DEFAULT_PREFS);
        set({ performance: prefs.performance, motion: prefs.motion });
      },
      setPerformance(mode) {
        set({ performance: mode });
        persist();
      },
      setMotion(preference) {
        set({ motion: preference });
        persist();
      },
      openSettings() {
        set({ settingsOpen: true });
      },
      closeSettings() {
        set({ settingsOpen: false });
      },
      pushToast(input) {
        const id = nextToast++;
        const toast: ToastItem = {
          id,
          tone: input.tone ?? "info",
          title: input.title,
          message: input.message,
          durationMs: input.durationMs ?? 6000,
        };
        set((state) => ({ toasts: [...state.toasts.slice(-3), toast] }));
        return id;
      },
      dismissToast(id) {
        set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }));
      },
    };
  });
}
