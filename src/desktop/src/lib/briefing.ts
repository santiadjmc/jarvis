import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AgendaEvent, AgendaTask, ProactiveEntry } from "@shared/protocol";
import { toBridgeError } from "./bridgeError";
import type { VoicePhase, VoiceSettings } from "./voice";

export type BriefingKind = "morning" | "evening" | "manual";
export type DueReason = "scheduled" | "snooze" | "manual";

export interface BriefingSlot {
  enabled: boolean;
  time: string;
}

export interface QuietHours {
  enabled: boolean;
  start: string;
  end: string;
}

export interface BriefingSettings {
  morning: BriefingSlot;
  evening: BriefingSlot;
  speak: boolean;
  notify: boolean;
  weather: boolean;
  quiet: QuietHours;
}

export const DEFAULT_BRIEFING_SETTINGS: BriefingSettings = {
  morning: { enabled: false, time: "08:00" },
  evening: { enabled: false, time: "18:30" },
  speak: false,
  notify: true,
  weather: true,
  quiet: { enabled: true, start: "22:00", end: "07:00" },
};

export interface BriefingDue {
  kind: BriefingKind;
  reason: DueReason;
}

export interface BriefingItem {
  text: string;
  detail?: string;
  tone?: "warning";
}

export type SectionId =
  "agenda" | "tasks" | "results" | "weather" | "highlights" | "tomorrow" | "today";

export interface BriefingSection {
  id: SectionId;
  title: string;
  items: BriefingItem[];
}

export interface BriefingCard {
  id: string;
  kind: BriefingKind;
  title: string;
  headline: string;
  createdAt: number;
  sections: BriefingSection[];
  spoken: string;
}

export interface WeatherInfo {
  location: string;
  tempC: number;
  feelsLikeC: number;
  description: string;
}

export interface BriefingInput {
  kind: BriefingKind;
  now: number;
  events: AgendaEvent[];
  tasks: AgendaTask[];
  unread: ProactiveEntry[];
  recent: ProactiveEntry[];
  weather: WeatherInfo | null;
  locale?: string;
  id?: string;
}

export type Unlisten = () => void;

export interface BriefingApi {
  settings(): Promise<BriefingSettings>;
  setSettings(settings: BriefingSettings): Promise<BriefingSettings>;
  ready(): Promise<BriefingDue[]>;
  quietNow(): Promise<boolean>;
  now(): Promise<void>;
  publish(card: BriefingCard): Promise<void>;
  current(): Promise<BriefingCard | null>;
  dismiss(id: string): Promise<void>;
  snooze(id: string, minutes: number): Promise<number | null>;
  onDue(handler: (due: BriefingDue) => void): Promise<Unlisten>;
  onCard(handler: (card: BriefingCard | null) => void): Promise<Unlisten>;
  onSettings(handler: (settings: BriefingSettings) => void): Promise<Unlisten>;
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw toBridgeError(error);
  }
}

export function createTauriBriefing(): BriefingApi {
  return {
    settings: () => call("briefing_settings_get"),
    setSettings: (settings) => call("briefing_settings_set", { settings }),
    ready: () => call("briefing_ready"),
    quietNow: () => call("briefing_quiet_now"),
    now: () => call("briefing_now"),
    publish: (card) => call("briefing_publish", { card }),
    current: () => call("briefing_current"),
    dismiss: (id) => call("briefing_dismiss", { id }),
    snooze: (id, minutes) => call("briefing_snooze", { id, minutes }),
    onDue: (handler) =>
      listen<BriefingDue>("jarvis://briefing-due", (message) => handler(message.payload)),
    onCard: (handler) =>
      listen<BriefingCard | null>("jarvis://briefing-card", (message) => handler(message.payload)),
    onSettings: (handler) =>
      listen<BriefingSettings>("jarvis://briefing-settings", (message) => handler(message.payload)),
  };
}

export function createBrowserBriefing(): BriefingApi {
  let settings = DEFAULT_BRIEFING_SETTINGS;
  let card: BriefingCard | null = null;
  const none = async (): Promise<Unlisten> => () => undefined;
  return {
    settings: async () => settings,
    setSettings: async (next) => {
      settings = next;
      return settings;
    },
    ready: async () => [],
    quietNow: async () => false,
    now: async () => undefined,
    publish: async (next) => {
      card = next;
    },
    current: async () => card,
    dismiss: async () => {
      card = null;
    },
    snooze: async () => {
      card = null;
      return null;
    },
    onDue: none,
    onCard: none,
    onSettings: none,
  };
}

export function parseHm(text: string): number | null {
  const match = /^(\d{2}):(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

export function startOfDay(at: number, offsetDays = 0): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offsetDays).getTime();
}

export type SpeakReason =
  "ok" | "disabled" | "voice-never" | "quiet" | "paused" | "busy" | "unavailable";

export interface SpeakGate {
  briefing: BriefingSettings;
  voice: VoiceSettings;
  phase: VoicePhase;
  quiet: boolean;
  notificationsPaused: boolean;
  canSpeak: boolean;
}

export function speakDecision(gate: SpeakGate): { speak: boolean; reason: SpeakReason } {
  const no = (reason: SpeakReason) => ({ speak: false, reason });
  if (!gate.briefing.speak) return no("disabled");
  if (gate.voice.speakMode === "never") return no("voice-never");
  if (gate.quiet) return no("quiet");
  if (gate.notificationsPaused) return no("paused");
  if (
    gate.phase === "listening" ||
    gate.phase === "transcribing" ||
    gate.phase === "speaking" ||
    gate.phase === "followUp"
  ) {
    return no("busy");
  }
  if (!gate.canSpeak) return no("unavailable");
  return { speak: true, reason: "ok" };
}

const TASK_LIMIT = 5;
const EVENT_LIMIT = 6;
const RESULT_LIMIT = 4;

function trim(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function titleFor(kind: BriefingKind, now: number): string {
  if (kind === "morning") return "Good morning";
  if (kind === "evening") return "Evening wrap-up";
  const hour = new Date(now).getHours();
  return hour < 12 ? "Good morning" : hour < 18 ? "Your briefing" : "Evening briefing";
}

export function weatherLine(weather: WeatherInfo): string {
  const feels =
    Math.round(weather.feelsLikeC) !== Math.round(weather.tempC)
      ? `, feels like ${Math.round(weather.feelsLikeC)}°`
      : "";
  const sky = weather.description !== "" ? `${weather.description}, ` : "";
  return `${sky}${Math.round(weather.tempC)}°C${feels}`;
}

export function assembleBriefing(input: BriefingInput): BriefingCard {
  const { now, locale } = input;
  const time = (at: number) =>
    new Date(at).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  const dayEnd = startOfDay(now, 1);
  const nextDayEnd = startOfDay(now, 2);
  const evening = input.kind === "evening";
  const sections: BriefingSection[] = [];
  const unread = input.unread;
  const notableFailures = input.recent.filter(
    (entry) =>
      entry.status === "failed" &&
      now - entry.firedAt <= 86_400_000 &&
      !unread.some((item) => item.id === entry.id),
  );

  const upcoming = (event: AgendaEvent) => (event.endAt ?? event.startAt) >= now;
  const todaysEvents = input.events
    .filter((event) => event.startAt < dayEnd && upcoming(event))
    .sort((a, b) => a.startAt - b.startAt);
  const todaysTasks = input.tasks
    .filter((task) => task.dueAt < dayEnd)
    .sort((a, b) => a.dueAt - b.dueAt);

  const eventItem = (event: AgendaEvent): BriefingItem => ({
    text: `${time(event.startAt)} · ${event.title}`,
    ...(event.location ? { detail: event.location } : {}),
  });
  const taskItem = (task: AgendaTask): BriefingItem => ({
    text: trim(task.instructions, 110),
    detail:
      task.status === "failed"
        ? (task.lastError ?? "Failed last time")
        : task.dueAt < now
          ? "Overdue"
          : `Due ${time(task.dueAt)}`,
    ...(task.status === "failed" ? { tone: "warning" as const } : {}),
  });
  const entryItem = (entry: ProactiveEntry): BriefingItem => ({
    text: entry.title.trim() !== "" ? entry.title : "Jarvis",
    detail: trim(entry.content, 140),
    ...(entry.status === "failed" ? { tone: "warning" as const } : {}),
  });

  if (!evening) {
    if (todaysEvents.length > 0) {
      sections.push({
        id: "agenda",
        title: "Today",
        items: todaysEvents.slice(0, EVENT_LIMIT).map(eventItem),
      });
    }
    if (input.weather) {
      sections.push({
        id: "weather",
        title: `Weather in ${input.weather.location}`,
        items: [{ text: weatherLine(input.weather) }],
      });
    }
  }
  if (todaysTasks.length > 0) {
    sections.push({
      id: "tasks",
      title: evening ? "Still open today" : "Tasks",
      items: todaysTasks.slice(0, TASK_LIMIT).map(taskItem),
    });
  }
  if (unread.length > 0) {
    sections.push({
      id: "results",
      title: "New from Jarvis",
      items: unread.slice(0, RESULT_LIMIT).map(entryItem),
    });
  }
  if (notableFailures.length > 0) {
    sections.push({
      id: "highlights",
      title: "Worth a look",
      items: notableFailures.slice(0, RESULT_LIMIT).map(entryItem),
    });
  }
  let tomorrowEvents: AgendaEvent[] = [];
  if (evening) {
    const dayStart = startOfDay(now);
    const doneToday = input.recent.filter(
      (entry) => entry.firedAt >= dayStart && entry.status === "ok",
    );
    if (doneToday.length > 0) {
      sections.push({
        id: "today",
        title: "Done today",
        items: doneToday.slice(0, RESULT_LIMIT).map(entryItem),
      });
    }
    tomorrowEvents = input.events
      .filter((event) => event.startAt >= dayEnd && event.startAt < nextDayEnd)
      .sort((a, b) => a.startAt - b.startAt);
    if (tomorrowEvents.length > 0) {
      sections.push({
        id: "tomorrow",
        title: "Tomorrow",
        items: tomorrowEvents.slice(0, EVENT_LIMIT).map(eventItem),
      });
    }
  }

  const counts: string[] = [];
  if (todaysEvents.length > 0 && !evening) counts.push(plural(todaysEvents.length, "event"));
  if (todaysTasks.length > 0) {
    counts.push(`${plural(todaysTasks.length, "task")}${evening ? " still open" : ""}`);
  }
  if (unread.length > 0) counts.push(`${plural(unread.length, "new result")}`);
  if (evening && tomorrowEvents.length > 0) {
    counts.push(`${plural(tomorrowEvents.length, "event")} tomorrow`);
  }
  const headline =
    counts.length > 0
      ? counts.join(", ")
      : evening
        ? "All wrapped up for today."
        : "Nothing on your plate today.";

  const title = titleFor(input.kind, now);
  const spoken = spokenText({
    title,
    evening,
    events: todaysEvents,
    tasks: todaysTasks,
    unread,
    weather: input.weather,
    tomorrow: tomorrowEvents,
    time,
  });
  return {
    id: input.id ?? `briefing-${input.kind}-${now}`,
    kind: input.kind,
    title,
    headline,
    createdAt: now,
    sections,
    spoken,
  };
}

interface SpokenInput {
  title: string;
  evening: boolean;
  events: AgendaEvent[];
  tasks: AgendaTask[];
  unread: ProactiveEntry[];
  weather: WeatherInfo | null;
  tomorrow: AgendaEvent[];
  time(at: number): string;
}

function spokenText(input: SpokenInput): string {
  const parts: string[] = [`${input.title}.`];
  const { events, tasks, unread, weather, tomorrow, evening } = input;
  if (!evening) {
    if (events.length === 0) parts.push("You have no events left today.");
    else {
      const first = events[0];
      parts.push(
        `You have ${plural(events.length, "event")} today. First up, ${first.title} at ${input.time(first.startAt)}.`,
      );
    }
  }
  if (tasks.length > 0) {
    parts.push(
      `${plural(tasks.length, "task")} ${evening ? "still open" : "need attention"}. ${trim(tasks[0].instructions, 80)}.`,
    );
  }
  if (unread.length > 0) {
    parts.push(
      unread.length === 1
        ? `One new message from me: ${trim(unread[0].content, 100)}`
        : `${plural(unread.length, "new message")} from me, including ${trim(unread[0].title || unread[0].content, 60)}.`,
    );
  }
  if (!evening && weather) parts.push(`Outside it is ${weatherLine(weather)}.`);
  if (evening) {
    parts.push(
      tomorrow.length > 0
        ? `Tomorrow starts with ${tomorrow[0].title} at ${input.time(tomorrow[0].startAt)}.`
        : "Nothing is scheduled for tomorrow yet.",
    );
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}
