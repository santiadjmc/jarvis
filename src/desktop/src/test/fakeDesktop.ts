import { vi } from "vitest";
import {
  DEFAULT_DESKTOP_SETTINGS,
  type DesktopApi,
  type DesktopInfo,
  type DesktopSettings,
  type HotkeyEvent,
  type HotkeyStatus,
  type TrayAutonomy,
  type TrayState,
  type Validation,
} from "@/lib/desktop";

export interface FakeDesktopOptions {
  settings?: Partial<DesktopSettings>;
  trayAvailable?: boolean;
  autostart?: boolean;
  status?: Partial<HotkeyStatus>;
  rebindError?: { code: string; message: string };
  validate?: (accelerator: string) => Validation;
}

export function hotkeyStatus(overrides: Partial<HotkeyStatus> = {}): HotkeyStatus {
  return {
    backend: "evdev",
    accelerator: "Ctrl+Alt+Space",
    registered: true,
    session: "wayland",
    access: "granted",
    message: null,
    guidance: null,
    holdThresholdMs: 350,
    ...overrides,
  };
}

export function createFakeDesktop(options: FakeDesktopOptions = {}) {
  let settings: DesktopSettings = { ...DEFAULT_DESKTOP_SETTINGS, ...options.settings };
  let autostart = options.autostart ?? false;
  let status = hotkeyStatus(options.status);
  const listeners = {
    hotkey: new Set<(event: HotkeyEvent) => void>(),
    settings: new Set<(settings: DesktopSettings) => void>(),
    navigate: new Set<(view: string) => void>(),
    lower: new Set<() => void>(),
    shown: new Set<() => void>(),
    hidden: new Set<() => void>(),
    started: new Set<() => void>(),
  };
  const info = (): DesktopInfo => ({
    settings,
    trayAvailable: options.trayAvailable ?? true,
    autostart,
  });
  const on = <T>(set: Set<T>) => {
    return async (handler: T) => {
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    };
  };
  const trayStates: TrayState[] = [];
  const trayAutonomy: Array<TrayAutonomy | null> = [];
  const trayAlerts: number[] = [];
  const rebind = async (accelerator: string) => {
    if (options.rebindError) throw options.rebindError;
    settings = { ...settings, hotkey: accelerator };
    status = { ...status, accelerator };
    return status;
  };
  const api: DesktopApi = {
    info: vi.fn(async () => info()),
    setSettings: vi.fn(async (patch) => {
      settings = { ...settings, ...patch };
      return info();
    }),
    setAutostart: vi.fn(async (enabled: boolean) => {
      autostart = enabled;
      return info();
    }),
    hotkeyStatus: vi.fn(async () => status),
    validateHotkey: vi.fn(async (accelerator: string) =>
      options.validate
        ? options.validate(accelerator)
        : { canonical: accelerator, error: null, conflict: null },
    ),
    setHotkey: vi.fn(rebind),
    resetHotkey: vi.fn(() => rebind("Ctrl+Alt+Space")),
    showOverlay: vi.fn(async () => undefined),
    hideOverlay: vi.fn(async () => undefined),
    overlayVisible: vi.fn(async () => true),
    showMain: vi.fn(async () => undefined),
    setTrayState: vi.fn(async (state: TrayState) => {
      trayStates.push(state);
    }),
    setTrayAutonomy: vi.fn(async (level: TrayAutonomy | null) => {
      trayAutonomy.push(level);
    }),
    setTrayAlerts: vi.fn(async (count: number) => {
      trayAlerts.push(count);
    }),
    onAutonomyLower: on(listeners.lower),
    onHotkey: on(listeners.hotkey),
    onSettings: on(listeners.settings),
    onNavigate: on(listeners.navigate),
    onOverlayShown: on(listeners.shown),
    onOverlayHidden: on(listeners.hidden),
    onConnectionStarted: on(listeners.started),
  };
  return {
    api,
    trayStates,
    trayAutonomy,
    trayAlerts,
    emitAutonomyLower: () => listeners.lower.forEach((handler) => handler()),
    emitNavigate: (view: string) => listeners.navigate.forEach((handler) => handler(view)),
    emitSettings: (next: DesktopSettings) => {
      settings = next;
      listeners.settings.forEach((handler) => handler(next));
    },
    emitConnectionStarted: () => listeners.started.forEach((handler) => handler()),
    emitShown: () => listeners.shown.forEach((handler) => handler()),
    emitHotkey: (event: HotkeyEvent) => listeners.hotkey.forEach((handler) => handler(event)),
  };
}
