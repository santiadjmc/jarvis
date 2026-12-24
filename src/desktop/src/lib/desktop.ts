import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toBridgeError } from "./bridgeError";

export interface DesktopSettings {
  hotkey: string;
  overlayBlurHide: boolean;
  closeToTray: boolean;
  startMinimized: boolean;
  notificationsPaused: boolean;
}

export interface DesktopInfo {
  settings: DesktopSettings;
  trayAvailable: boolean;
  autostart: boolean;
}

export type SettingsPatch = Partial<Omit<DesktopSettings, "hotkey">>;

export type HotkeyBackend = "evdev" | "plugin" | "none";
export type InputAccess = "granted" | "denied" | "no-devices" | "not-applicable";

export interface Guidance {
  summary: string;
  steps: string[];
  commands: string[];
}

export interface HotkeyStatus {
  backend: HotkeyBackend;
  accelerator: string;
  registered: boolean;
  session: "x11" | "wayland" | "unknown" | "native";
  access: InputAccess;
  message: string | null;
  guidance: Guidance | null;
  holdThresholdMs: number;
}

export interface Conflict {
  severity: "blocked" | "warning";
  reason: string;
}

export interface Validation {
  canonical: string | null;
  error: string | null;
  conflict: Conflict | null;
}

export interface HotkeyEvent {
  phase: "down" | "up";
  heldMs: number;
  kind: "tap" | "hold" | null;
}

export type TrayState = "offline" | "connecting" | "idle" | "busy" | "approval";

export type TrayAutonomy = "ask" | "on" | "full";

export type MainView = "presence" | "settings";

export type Unlisten = () => void;

export interface DesktopApi {
  info(): Promise<DesktopInfo>;
  setSettings(patch: SettingsPatch): Promise<DesktopInfo>;
  setAutostart(enabled: boolean): Promise<DesktopInfo>;
  hotkeyStatus(): Promise<HotkeyStatus>;
  validateHotkey(accelerator: string): Promise<Validation>;
  setHotkey(accelerator: string): Promise<HotkeyStatus>;
  resetHotkey(): Promise<HotkeyStatus>;
  showOverlay(): Promise<void>;
  hideOverlay(): Promise<void>;
  overlayVisible(): Promise<boolean>;
  showMain(view?: MainView): Promise<void>;
  setTrayState(state: TrayState): Promise<void>;
  setTrayAutonomy(level: TrayAutonomy | null): Promise<void>;
  setTrayAlerts(count: number): Promise<void>;
  onHotkey(handler: (event: HotkeyEvent) => void): Promise<Unlisten>;
  onSettings(handler: (settings: DesktopSettings) => void): Promise<Unlisten>;
  onNavigate(handler: (view: string) => void): Promise<Unlisten>;
  onAutonomyLower(handler: () => void): Promise<Unlisten>;
  onOverlayShown(handler: () => void): Promise<Unlisten>;
  onOverlayHidden(handler: () => void): Promise<Unlisten>;
  onConnectionStarted(handler: () => void): Promise<Unlisten>;
}

export const DEFAULT_HOTKEY = "Ctrl+Alt+Space";

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  hotkey: DEFAULT_HOTKEY,
  overlayBlurHide: true,
  closeToTray: false,
  startMinimized: false,
  notificationsPaused: false,
};

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw toBridgeError(error);
  }
}

function subscribe<T>(event: string, handler: (payload: T) => void): Promise<Unlisten> {
  return listen<T>(event, (message) => handler(message.payload));
}

export function createTauriDesktop(): DesktopApi {
  return {
    info: () => call("desktop_info"),
    setSettings: (patch) => call("desktop_settings_set", { patch }),
    setAutostart: (enabled) => call("autostart_set", { enabled }),
    hotkeyStatus: () => call("hotkey_status"),
    validateHotkey: (accelerator) => call("hotkey_validate", { accelerator }),
    setHotkey: (accelerator) => call("hotkey_set", { accelerator }),
    resetHotkey: () => call("hotkey_reset"),
    showOverlay: () => call("overlay_show"),
    hideOverlay: () => call("overlay_hide"),
    overlayVisible: () => call("overlay_visible"),
    showMain: (view) => call("window_show_main", { view: view ?? null }),
    setTrayState: (state) => call("tray_set_state", { state }),
    setTrayAutonomy: (level) => call("tray_set_autonomy", { level }),
    setTrayAlerts: (count) => call("tray_set_alerts", { count }),
    onHotkey: (handler) => subscribe("jarvis://hotkey", handler),
    onSettings: (handler) => subscribe("jarvis://settings-changed", handler),
    onNavigate: (handler) => subscribe("jarvis://navigate", handler),
    onAutonomyLower: (handler) => subscribe<null>("jarvis://autonomy-lower", () => handler()),
    onOverlayShown: (handler) => subscribe<null>("jarvis://overlay-shown", () => handler()),
    onOverlayHidden: (handler) => subscribe<null>("jarvis://overlay-hidden", () => handler()),
    onConnectionStarted: (handler) =>
      subscribe<null>("jarvis://connection-started", () => handler()),
  };
}

export function createBrowserDesktop(): DesktopApi {
  let settings = DEFAULT_DESKTOP_SETTINGS;
  const info = (): DesktopInfo => ({ settings, trayAvailable: false, autostart: false });
  const status = (): HotkeyStatus => ({
    backend: "none",
    accelerator: settings.hotkey,
    registered: false,
    session: "unknown",
    access: "not-applicable",
    message: "The summon shortcut is only available in the desktop app.",
    guidance: null,
    holdThresholdMs: 350,
  });
  const none = async (): Promise<Unlisten> => () => undefined;
  return {
    info: async () => info(),
    setSettings: async (patch) => {
      settings = { ...settings, ...patch };
      return info();
    },
    setAutostart: async () => info(),
    hotkeyStatus: async () => status(),
    validateHotkey: async (accelerator) => ({
      canonical: accelerator,
      error: null,
      conflict: null,
    }),
    setHotkey: async (accelerator) => {
      settings = { ...settings, hotkey: accelerator };
      return status();
    },
    resetHotkey: async () => status(),
    showOverlay: async () => undefined,
    hideOverlay: async () => undefined,
    overlayVisible: async () => false,
    showMain: async () => undefined,
    setTrayState: async () => undefined,
    setTrayAutonomy: async () => undefined,
    setTrayAlerts: async () => undefined,
    onHotkey: none,
    onSettings: none,
    onNavigate: none,
    onAutonomyLower: none,
    onOverlayShown: none,
    onOverlayHidden: none,
    onConnectionStarted: none,
  };
}
