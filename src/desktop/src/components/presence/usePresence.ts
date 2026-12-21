import { useMemo } from "react";
import { deriveCoreState, latestTurn, type CoreState } from "@/lib/coreState";
import { toolTitle } from "@/lib/approvals";
import { useChat, useConnection, useProactive, useSubagents, useUi } from "@/state/context";
import { assistantText, isActive, type AssistantItem } from "@/state/chatModel";
import { selectActiveChat, type Approval } from "@/state/chatStore";
import { isActive as runActive, type RunView } from "@/state/subagentsStore";
import type { ProactiveEntry } from "@shared/protocol";

export interface ToolActivity {
  callId: string;
  name: string;
  summary: string;
}

export interface Presence {
  core: CoreState;
  online: boolean;
  level: number;
  reply: string;
  replying: boolean;
  tools: ToolActivity[];
  runs: RunView[];
  approval: Approval | null;
  approvalsWaiting: number;
  proactive: ProactiveEntry | null;
  unread: boolean;
  error: string | null;
}

const REPLY_TAIL = 360;

export function summariseParams(params: Record<string, unknown>): string {
  const first = Object.entries(params)[0];
  if (!first) return "";
  const [key, value] = first;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return `${key}: ${flat.length > 80 ? `${flat.slice(0, 79)}…` : flat}`;
}

export function tailText(text: string, limit: number = REPLY_TAIL): string {
  const flat = text.trim();
  return flat.length > limit ? `…${flat.slice(flat.length - limit + 1)}` : flat;
}

function liveAssistant(items: AssistantItem[]): AssistantItem | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (isActive(items[index].status)) return items[index];
  }
  return null;
}

export function usePresence(): Presence {
  const phase = useConnection((state) => state.phase);
  const online = useChat((state) => state.online) && phase === "connected";
  const approvals = useChat((state) => state.approvals);
  const active = useChat(selectActiveChat);
  const runs = useSubagents((state) => state.runs);
  const proactive = useProactive((state) => state.recent[0] ?? null);
  const unread = useProactive((state) => state.unread.length > 0);
  const input = useUi((state) => state.coreInput);

  return useMemo(() => {
    const assistants = active.items.filter(
      (item): item is AssistantItem => item.kind === "assistant",
    );
    const turn = latestTurn(active.items);
    const live = liveAssistant(assistants);
    const running = Object.values(runs).filter((run) => runActive(run.status));
    const core = deriveCoreState({
      online,
      approvals: approvals.length,
      turn: turn.status,
      toolRunning: turn.toolRunning,
      replying: turn.replying,
      subagentsRunning: running.length,
      listening: input.listening,
      speaking: input.speaking,
    });
    const tools = live
      ? Object.values(live.tools)
          .filter((tool) => tool.status === "running")
          .map((tool) => ({
            callId: tool.callId,
            name: toolTitle(tool.tool),
            summary: summariseParams(tool.params),
          }))
      : [];
    const last = assistants[assistants.length - 1];
    return {
      core,
      online,
      level: input.level,
      reply: live ? tailText(assistantText(live)) : "",
      replying: !!live && live.status === "generating",
      tools,
      runs: running,
      approval: approvals[0] ?? null,
      approvalsWaiting: Math.max(0, approvals.length - 1),
      proactive,
      unread,
      error:
        online && last?.status === "error"
          ? (last.error?.title ?? "That did not go through.")
          : null,
    };
  }, [active.items, approvals, runs, online, proactive, unread, input]);
}
