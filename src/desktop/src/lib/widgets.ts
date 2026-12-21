import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ProactiveEntry } from "@shared/protocol";
import { toBridgeError } from "./bridgeError";

export const WIDGET_KINDS = ["next", "weather", "status", "voice", "proactive"] as const;
export type WidgetKind = (typeof WIDGET_KINDS)[number];

export const ANCHORS = [
  "top-left",
  "top",
  "top-right",
  "left",
  "right",
  "bottom-left",
  "bottom",
  "bottom-right",
  "free",
] as const;
export type Anchor = (typeof ANCHORS)[number];

export const ANCHOR_LABELS: Record<Anchor, string> = {
  "top-left": "Top left",
  top: "Top",
  "top-right": "Top right",
  left: "Left",
  right: "Right",
  "bottom-left": "Bottom left",
  bottom: "Bottom",
  "bottom-right": "Bottom right",
  free: "Where I put it",
};

export const WIDGET_LABELS: Record<WidgetKind, { title: string; hint: string }> = {
  next: { title: "Up next", hint: "Your next event and tasks." },
  weather: { title: "Weather", hint: "Current conditions from your server." },
  status: { title: "Status", hint: "Connection, model, subagents and autonomy." },
  voice: { title: "Voice", hint: "Listening and speaking state." },
  proactive: { title: "Latest from Jarvis", hint: "The newest proactive message." },
};

export interface WidgetSettings {
  enabled: boolean;
  startWithApp: boolean;
  strip: boolean;
  items: WidgetKind[];
  anchor: Anchor;
  monitor: string | null;
  opacity: number;
  clickThrough: boolean;
  alwaysOnTop: boolean;
  weatherLocation: string;
}

export const DEFAULT_WIDGET_SETTINGS: WidgetSettings = {
  enabled: false,
  startWithApp: false,
  strip: true,
  items: ["next", "status", "voice", "proactive"],
  anchor: "top-right",
  monitor: null,
  opacity: 0.92,
  clickThrough: false,
  alwaysOnTop: true,
  weatherLocation: "",
};

export const MIN_OPACITY = 0.3;

export interface MonitorInfo {
  key: string;
  name: string;
  primary: boolean;
  width: number;
  height: number;
}

export interface WidgetFeed {
  proactive: ProactiveEntry | null;
  unread: number;
}

export function sanitiseWidgetSettings(raw: Partial<WidgetSettings> | null): WidgetSettings {
  const base = DEFAULT_WIDGET_SETTINGS;
  const items: WidgetKind[] = [];
  for (const item of Array.isArray(raw?.items) ? raw.items : base.items) {
    if (WIDGET_KINDS.includes(item) && !items.includes(item)) items.push(item);
  }
  const opacity =
    typeof raw?.opacity === "number" && Number.isFinite(raw.opacity)
      ? Math.min(1, Math.max(MIN_OPACITY, raw.opacity))
      : base.opacity;
  const flag = (value: unknown, fallback: boolean) =>
    typeof value === "boolean" ? value : fallback;
  return {
    enabled: flag(raw?.enabled, base.enabled),
    startWithApp: flag(raw?.startWithApp, base.startWithApp),
    strip: flag(raw?.strip, base.strip),
    items,
    anchor: ANCHORS.find((anchor) => anchor === raw?.anchor) ?? base.anchor,
    monitor: typeof raw?.monitor === "string" && raw.monitor !== "" ? raw.monitor : null,
    opacity,
    clickThrough: flag(raw?.clickThrough, base.clickThrough),
    alwaysOnTop: flag(raw?.alwaysOnTop, base.alwaysOnTop),
    weatherLocation:
      typeof raw?.weatherLocation === "string" ? raw.weatherLocation.trim().slice(0, 100) : "",
  };
}

export type Unlisten = () => void;

export interface WidgetsApi {
  get(): Promise<WidgetSettings>;
  set(settings: WidgetSettings): Promise<WidgetSettings>;
  resize(height: number): Promise<void>;
  monitors(): Promise<MonitorInfo[]>;
  publishFeed(feed: WidgetFeed): Promise<void>;
  feed(): Promise<WidgetFeed | null>;
  onChanged(handler: (settings: WidgetSettings) => void): Promise<Unlisten>;
  onFeed(handler: (feed: WidgetFeed) => void): Promise<Unlisten>;
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw toBridgeError(error);
  }
}

export function createTauriWidgets(): WidgetsApi {
  return {
    get: () => call("widgets_get"),
    set: (settings) => call("widgets_set", { settings }),
    resize: (height) => call("widgets_resize", { height }),
    monitors: () => call("widgets_monitors"),
    publishFeed: (feed) => call("widgets_feed_set", { feed }),
    feed: () => call("widgets_feed_get"),
    onChanged: (handler) =>
      listen<WidgetSettings>("jarvis://widgets-changed", (message) => handler(message.payload)),
    onFeed: (handler) =>
      listen<WidgetFeed>("jarvis://widget-feed", (message) => handler(message.payload)),
  };
}

export function createBrowserWidgets(): WidgetsApi {
  let settings = DEFAULT_WIDGET_SETTINGS;
  let feed: WidgetFeed | null = null;
  const none = async (): Promise<Unlisten> => () => undefined;
  return {
    get: async () => settings,
    set: async (next) => {
      settings = sanitiseWidgetSettings(next);
      return settings;
    },
    resize: async () => undefined,
    monitors: async () => [],
    publishFeed: async (next) => {
      feed = next;
    },
    feed: async () => feed,
    onChanged: none,
    onFeed: none,
  };
}
