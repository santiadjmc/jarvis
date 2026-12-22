import type { Autonomy } from "@/state/serverStore";

export interface AutonomyInfo {
  level: Autonomy;
  label: string;
  short: string;
  summary: string;
}

export const AUTONOMY_LEVELS: readonly AutonomyInfo[] = [
  {
    level: "ask",
    label: "Ask",
    short: "Ask",
    summary: "Jarvis asks before risky actions like shell commands and file writes.",
  },
  {
    level: "on",
    label: "Auto-approve",
    short: "Auto",
    summary:
      "Tool calls run without asking. File, secret and private-network protections stay in place.",
  },
  {
    level: "full",
    label: "Full",
    short: "Full",
    summary:
      "Nothing asks and the file, secret and private-network protections are lifted as well.",
  },
];

const RANK: Record<Autonomy, number> = { ask: 0, on: 1, full: 2 };

export function isRaise(from: Autonomy | null, to: Autonomy): boolean {
  return RANK[to] > RANK[from ?? "ask"];
}

export function autonomyLabel(level: Autonomy | null): string {
  if (level === null) return "Unknown";
  if (level === "full") return "Full autonomy";
  return level === "on" ? "Auto-approve" : "Asks first";
}

export function autonomyShort(level: Autonomy): string {
  return AUTONOMY_LEVELS.find((entry) => entry.level === level)?.short ?? level;
}
