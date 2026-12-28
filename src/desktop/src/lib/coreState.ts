import { assistantText, isActive, type ChatItem, type TurnStatus } from "@/state/chatModel";

export type CoreState =
  "idle" | "listening" | "thinking" | "streaming" | "tool" | "approval" | "error" | "offline";

export const CORE_STATES: readonly CoreState[] = [
  "idle",
  "listening",
  "thinking",
  "streaming",
  "tool",
  "approval",
  "error",
  "offline",
];

export interface CoreSignals {
  online: boolean;
  approvals: number;
  turn: TurnStatus | null;
  toolRunning: boolean;
  replying?: boolean;
  subagentsRunning: number;
  listening?: boolean;
  speaking?: boolean;
}

export function deriveCoreState(signals: CoreSignals): CoreState {
  if (!signals.online) return "offline";
  if (signals.approvals > 0) return "approval";
  if (signals.turn === "error") return "error";
  if (signals.toolRunning || signals.turn === "tool_calling") return "tool";
  if (signals.turn === "generating" && signals.replying !== false) return "streaming";
  if (signals.turn !== null && isActive(signals.turn)) return "thinking";
  if (signals.speaking) return "streaming";
  if (signals.listening) return "listening";
  if (signals.subagentsRunning > 0) return "thinking";
  return "idle";
}

export interface LatestTurn {
  status: TurnStatus | null;
  toolRunning: boolean;
  replying: boolean;
}

export function latestTurn(items: ChatItem[]): LatestTurn {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== "assistant") continue;
    const running = Object.values(item.tools).some((tool) => tool.status === "running");
    if (isActive(item.status) || item.status === "error") {
      return {
        status: item.status,
        toolRunning: running && isActive(item.status),
        replying: assistantText(item).trim() !== "",
      };
    }
    return { status: null, toolRunning: false, replying: false };
  }
  return { status: null, toolRunning: false, replying: false };
}

export interface CoreLook {
  label: string;
  hue: string;
  accent: string;
  speed: number;
  particles: number;
  pulse: number;
  gaps: number;
  fps: number;
}

export const CORE_LOOKS: Record<CoreState, CoreLook> = {
  idle: {
    label: "Idle",
    hue: "#38d6ff",
    accent: "#9bebff",
    speed: 0.25,
    particles: 0.35,
    pulse: 0.1,
    gaps: 0,
    fps: 60,
  },
  listening: {
    label: "Listening",
    hue: "#9bebff",
    accent: "#ffffff",
    speed: 0.5,
    particles: 0.6,
    pulse: 0.5,
    gaps: 0,
    fps: 60,
  },
  thinking: {
    label: "Thinking",
    hue: "#6c7cff",
    accent: "#38d6ff",
    speed: 1.6,
    particles: 0.8,
    pulse: 0.2,
    gaps: 1,
    fps: 60,
  },
  streaming: {
    label: "Replying",
    hue: "#38d6ff",
    accent: "#ffe3a3",
    speed: 1.1,
    particles: 1,
    pulse: 0.35,
    gaps: 0,
    fps: 60,
  },
  tool: {
    label: "Using a tool",
    hue: "#4de3a6",
    accent: "#9bebff",
    speed: 2.1,
    particles: 0.7,
    pulse: 0.15,
    gaps: 2,
    fps: 60,
  },
  approval: {
    label: "Needs your approval",
    hue: "#ffe3a3",
    accent: "#ffffff",
    speed: 0.3,
    particles: 0.3,
    pulse: 0.7,
    gaps: 0,
    fps: 60,
  },
  error: {
    label: "Something went wrong",
    hue: "#ff7a3d",
    accent: "#ffd2b8",
    speed: 0.15,
    particles: 0.15,
    pulse: 0.05,
    gaps: 3,
    fps: 60,
  },
  offline: {
    label: "Offline",
    hue: "#7f9bb3",
    accent: "#7f9bb3",
    speed: 0.05,
    particles: 0,
    pulse: 0,
    gaps: 2,
    fps: 30,
  },
};
