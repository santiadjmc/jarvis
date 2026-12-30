import { createStore, type StoreApi } from "zustand/vanilla";
import { createPrefsStorage, DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import type { CoreIntensity, MotionPreference, PerformanceMode } from "@/lib/platform";

export type ToastTone = "info" | "success" | "warning" | "danger";

export interface ToastAction {
  label: string;
  run(): void;
}

export interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  message?: string;
  durationMs: number;
  action?: ToastAction;
}

export interface ToastInput {
  tone?: ToastTone;
  title: string;
  message?: string;
  durationMs?: number;
  action?: ToastAction;
}

export interface CoreInput {
  listening: boolean;
  speaking: boolean;
  level: number;
}

export type View =
  "home" | "chat" | "models" | "subagents" | "memory" | "control" | "settings" | "presence";

export interface UiState {
  performance: PerformanceMode;
  motion: MotionPreference;
  coreIntensity: CoreIntensity;
  showFrameRate: boolean;
  insecureLan: boolean;
  notifications: boolean;
  view: View;
  returnView: View;
  coreInput: CoreInput;
  searchFocus: number;
  composerFocus: number;
  pendingDelete: string | null;
  toasts: ToastItem[];
  loadPrefs(): Promise<void>;
  setPerformance(mode: PerformanceMode): void;
  setMotion(preference: MotionPreference): void;
  setCoreIntensity(intensity: CoreIntensity): void;
  setShowFrameRate(value: boolean): void;
  togglePresence(): void;
  setCoreInput(input: Partial<CoreInput>): void;
  setInsecureLan(value: boolean): void;
  setNotifications(value: boolean): void;
  openSettings(): void;
  setView(view: View): void;
  focusSearch(): void;
  focusComposer(): void;
  askDelete(sessionId: string): void;
  clearDelete(): void;
  pushToast(input: ToastInput): number;
  dismissToast(id: number): void;
}

export type UiStore = StoreApi<UiState>;

export function createUiStore(storage: PrefsStorage = createPrefsStorage()): UiStore {
  let nextToast = 1;
  return createStore<UiState>()((set, get) => {
    const persist = () => {
      const { performance, motion, coreIntensity, showFrameRate, insecureLan, notifications } =
        get();
      storage
        .save({ performance, motion, coreIntensity, showFrameRate, insecureLan, notifications })
        .catch(() => undefined);
    };
    return {
      ...DEFAULT_PREFS,
      view: "chat",
      returnView: "chat",
      coreInput: { listening: false, speaking: false, level: 0 },
      searchFocus: 0,
      composerFocus: 0,
      pendingDelete: null,
      toasts: [],
      async loadPrefs() {
        const prefs = await storage.load().catch(() => DEFAULT_PREFS);
        set({
          performance: prefs.performance,
          motion: prefs.motion,
          coreIntensity: prefs.coreIntensity,
          showFrameRate: prefs.showFrameRate,
          insecureLan: prefs.insecureLan,
          notifications: prefs.notifications,
        });
      },
      setPerformance(mode) {
        set({ performance: mode });
        persist();
      },
      setMotion(preference) {
        set({ motion: preference });
        persist();
      },
      setCoreIntensity(intensity) {
        set({ coreIntensity: intensity });
        persist();
      },
      setShowFrameRate(value) {
        set({ showFrameRate: value });
        persist();
      },
      setCoreInput(input) {
        set((state) => ({
          coreInput: {
            listening: input.listening ?? state.coreInput.listening,
            speaking: input.speaking ?? state.coreInput.speaking,
            level: Math.min(1, Math.max(0, input.level ?? state.coreInput.level)),
          },
        }));
      },
      togglePresence() {
        set((state) =>
          state.view === "presence"
            ? { view: state.returnView }
            : { view: "presence", returnView: state.view },
        );
      },
      setInsecureLan(value) {
        set({ insecureLan: value });
        persist();
      },
      setNotifications(value) {
        set({ notifications: value });
        persist();
      },
      openSettings() {
        set({ view: "settings" });
      },
      setView(view) {
        set((state) =>
          view === "presence" && state.view !== "presence"
            ? { view, returnView: state.view }
            : { view },
        );
      },
      focusSearch() {
        set((state) => ({ view: "chat", searchFocus: state.searchFocus + 1 }));
      },
      focusComposer() {
        set((state) => ({ view: "chat", composerFocus: state.composerFocus + 1 }));
      },
      askDelete(sessionId) {
        set({ pendingDelete: sessionId });
      },
      clearDelete() {
        set({ pendingDelete: null });
      },
      pushToast(input) {
        const id = nextToast++;
        const toast: ToastItem = {
          id,
          tone: input.tone ?? "info",
          title: input.title,
          message: input.message,
          durationMs: input.durationMs ?? 6000,
          action: input.action,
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
