import type { AgendaEvent, AgendaTask } from "@shared/protocol";
import { clockTime } from "@/lib/format";
import type { VoicePhase } from "@/lib/voice";
import type { Autonomy } from "@/state/serverStore";

export interface NextItem {
  key: string;
  kind: "event" | "task";
  at: number;
  title: string;
  detail: string | null;
}

export function nextItems(
  events: AgendaEvent[],
  tasks: AgendaTask[],
  now: number,
  limit = 3,
): NextItem[] {
  const items: NextItem[] = [
    ...events
      .filter((event) => (event.endAt ?? event.startAt) >= now)
      .map((event) => ({
        key: `e-${event.id}`,
        kind: "event" as const,
        at: event.startAt,
        title: event.title,
        detail: event.location,
      })),
    ...tasks.map((task) => ({
      key: `t-${task.id}`,
      kind: "task" as const,
      at: task.dueAt,
      title: task.instructions,
      detail: task.status === "failed" ? task.lastError : null,
    })),
  ];
  return items.sort((a, b) => a.at - b.at).slice(0, limit);
}

export function untilLabel(at: number, now: number): string {
  const minutes = Math.round((at - now) / 60_000);
  if (minutes < -5) return "overdue";
  if (minutes <= 0) return "now";
  if (minutes < 60) return `in ${minutes} min`;
  if (new Date(at).toDateString() === new Date(now).toDateString()) return clockTime(at);
  const day = new Date(at).toLocaleDateString(undefined, { weekday: "short" });
  return `${day} ${clockTime(at)}`;
}

export function autonomyLabel(level: Autonomy | null): string {
  if (level === null) return "Unknown";
  if (level === "full") return "Full autonomous";
  return level === "on" ? "Autonomous" : "Asks first";
}

const VOICE_LABEL: Record<VoicePhase, string> = {
  off: "Voice is off",
  armed: "Listening for the wake word",
  listening: "Listening",
  transcribing: "Transcribing",
  speaking: "Speaking",
};

export function voiceSummary(
  phase: VoicePhase,
  paused: boolean,
  wake: boolean,
  ptt: boolean,
): string {
  if (phase === "off") {
    if (paused) return "Paused";
    return wake || ptt ? "Ready" : "Voice is off";
  }
  return VOICE_LABEL[phase];
}
