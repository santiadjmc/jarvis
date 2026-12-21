import { vi } from "vitest";
import {
  DEFAULT_BRIEFING_SETTINGS,
  type BriefingApi,
  type BriefingCard,
  type BriefingDue,
  type BriefingSettings,
} from "@/lib/briefing";
import {
  DEFAULT_WIDGET_SETTINGS,
  sanitiseWidgetSettings,
  type MonitorInfo,
  type WidgetFeed,
  type WidgetSettings,
  type WidgetsApi,
} from "@/lib/widgets";

export interface FakeBriefingOptions {
  settings?: Partial<BriefingSettings>;
  quiet?: boolean;
  pending?: BriefingDue[];
  setError?: { code: string; message: string };
}

export function createFakeBriefing(options: FakeBriefingOptions = {}) {
  let settings: BriefingSettings = { ...DEFAULT_BRIEFING_SETTINGS, ...options.settings };
  let card: BriefingCard | null = null;
  let quiet = options.quiet ?? false;
  let pending = options.pending ?? [];
  const due = new Set<(due: BriefingDue) => void>();
  const cards = new Set<(card: BriefingCard | null) => void>();
  const changed = new Set<(settings: BriefingSettings) => void>();
  const published: BriefingCard[] = [];
  const snoozed: Array<{ id: string; minutes: number }> = [];
  const dismissed: string[] = [];
  const subscribe =
    <T>(set: Set<(value: T) => void>) =>
    async (handler: (value: T) => void) => {
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    };
  const api: BriefingApi = {
    settings: vi.fn(async () => settings),
    setSettings: vi.fn(async (next) => {
      if (options.setError) throw options.setError;
      settings = next;
      return settings;
    }),
    ready: vi.fn(async () => {
      const taken = pending;
      pending = [];
      return taken;
    }),
    quietNow: vi.fn(async () => quiet),
    now: vi.fn(async () => undefined),
    publish: vi.fn(async (next) => {
      card = next;
      published.push(next);
      cards.forEach((handler) => handler(next));
    }),
    current: vi.fn(async () => card),
    dismiss: vi.fn(async (id) => {
      dismissed.push(id);
      card = null;
      cards.forEach((handler) => handler(null));
    }),
    snooze: vi.fn(async (id, minutes) => {
      snoozed.push({ id, minutes });
      card = null;
      cards.forEach((handler) => handler(null));
      return 0;
    }),
    onDue: subscribe(due),
    onCard: subscribe(cards),
    onSettings: subscribe(changed),
  };
  return {
    api,
    published,
    snoozed,
    dismissed,
    setQuiet: (value: boolean) => {
      quiet = value;
    },
    settings: () => settings,
    emitDue: (next: BriefingDue) => due.forEach((handler) => handler(next)),
    emitCard: (next: BriefingCard | null) => {
      card = next;
      cards.forEach((handler) => handler(next));
    },
    emitSettings: (next: BriefingSettings) => {
      settings = next;
      changed.forEach((handler) => handler(next));
    },
  };
}

export interface FakeWidgetsOptions {
  settings?: Partial<WidgetSettings>;
  monitors?: MonitorInfo[];
  feed?: WidgetFeed | null;
  setError?: { code: string; message: string };
}

export function createFakeWidgets(options: FakeWidgetsOptions = {}) {
  let settings: WidgetSettings = { ...DEFAULT_WIDGET_SETTINGS, ...options.settings };
  let feed: WidgetFeed | null = options.feed ?? null;
  const changed = new Set<(settings: WidgetSettings) => void>();
  const feeds = new Set<(feed: WidgetFeed) => void>();
  const heights: number[] = [];
  const subscribe =
    <T>(set: Set<(value: T) => void>) =>
    async (handler: (value: T) => void) => {
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    };
  const api: WidgetsApi = {
    get: vi.fn(async () => settings),
    set: vi.fn(async (next) => {
      if (options.setError) throw options.setError;
      settings = sanitiseWidgetSettings(next);
      return settings;
    }),
    resize: vi.fn(async (height) => {
      heights.push(height);
    }),
    monitors: vi.fn(async () => options.monitors ?? []),
    publishFeed: vi.fn(async (next) => {
      feed = next;
    }),
    feed: vi.fn(async () => feed),
    onChanged: subscribe(changed),
    onFeed: subscribe(feeds),
  };
  return {
    api,
    heights,
    settings: () => settings,
    feed: () => feed,
    emitChanged: (next: WidgetSettings) => {
      settings = next;
      changed.forEach((handler) => handler(next));
    },
    emitFeed: (next: WidgetFeed) => feeds.forEach((handler) => handler(next)),
  };
}
