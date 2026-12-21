import { createStore, type StoreApi } from "zustand/vanilla";
import type {
  JarvisClient,
  SubagentEventMessage,
  SubagentRunSummary,
  SubagentStatus,
} from "@shared/protocol";
import { liveClient, watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";

export const OUTPUT_LIMIT = 4000;
export const LIST_LIMIT = 50;

export interface RunView {
  runId: string;
  parentRunId?: string;
  agent: string;
  status: SubagentStatus;
  mode: "sync" | "background";
  model?: string;
  task: string;
  result?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  usage?: { promptTokens: number; completionTokens: number };
  step?: number;
  tool?: string;
  output: string;
  tainted?: boolean;
}

export interface SubagentsState {
  runs: Record<string, RunView>;
  order: string[];
  loaded: boolean;
  loading: boolean;
  error: string | null;
  cancelling: string[];
  start(): () => void;
  load(): Promise<void>;
  cancel(runId: string): boolean;
  applyEvent(event: SubagentEventMessage): void;
  activeCount(): number;
}

export type SubagentsStore = StoreApi<SubagentsState>;

export const ACTIVE: readonly SubagentStatus[] = ["queued", "running"];

export function isActive(status: SubagentStatus): boolean {
  return ACTIVE.includes(status);
}

function fromSummary(run: SubagentRunSummary, previous?: RunView): RunView {
  return {
    runId: run.runId,
    parentRunId: run.parentRunId,
    agent: run.agent,
    status: run.status,
    mode: run.mode,
    model: run.model,
    task: run.task,
    result: run.result,
    error: run.error,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    usage: run.usage,
    step: previous?.step,
    tool: previous?.tool,
    output: previous?.output ?? "",
    tainted: previous?.tainted,
  };
}

function sortOrder(runs: Record<string, RunView>): string[] {
  return Object.values(runs)
    .sort((a, b) => b.createdAt - a.createdAt || a.runId.localeCompare(b.runId))
    .map((run) => run.runId);
}

export function createSubagentsStore(connection: ConnectionStore): SubagentsStore {
  let current: JarvisClient | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;

  return createStore<SubagentsState>()((set, get) => {
    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void get().load();
      }, 400);
    };

    return {
      runs: {},
      order: [],
      loaded: false,
      loading: false,
      error: null,
      cancelling: [],

      start() {
        return watchLink(connection, {
          attach(client) {
            current = client;
            const off = client.on("subagent_event", (event) => get().applyEvent(event));
            void get().load();
            return () => {
              off();
              if (current === client) current = null;
              if (refreshTimer) clearTimeout(refreshTimer);
              refreshTimer = null;
            };
          },
          lost: () => undefined,
        });
      },

      async load() {
        const client = current ?? liveClient(connection);
        if (!client) return;
        set({ loading: true, error: null });
        try {
          const reply = await client.request({ type: "subagent_list", limit: LIST_LIMIT });
          if (current !== client) return;
          set((state) => {
            const runs = { ...state.runs };
            for (const summary of reply.runs) {
              runs[summary.runId] = fromSummary(summary, runs[summary.runId]);
            }
            return { runs, order: sortOrder(runs), loaded: true, loading: false };
          });
        } catch (error) {
          if (current !== client) return;
          set({
            loading: false,
            loaded: true,
            error: error instanceof Error ? error.message : "Could not load subagent runs",
          });
        }
      },

      cancel(runId) {
        const client = current;
        if (!client) return false;
        try {
          client.send({ type: "subagent_cancel", runId });
        } catch {
          return false;
        }
        set((state) => ({ cancelling: [...state.cancelling, runId] }));
        return true;
      },

      applyEvent(event) {
        if (event.v > 1) return;
        const known = get().runs[event.runId];
        const base: RunView = known ?? {
          runId: event.runId,
          parentRunId: event.parentRunId,
          agent: event.agent,
          status: event.status,
          mode: event.mode,
          task: "",
          createdAt: event.timestamp,
          output: "",
        };
        const next: RunView = {
          ...base,
          status: event.status,
          model: event.model ?? base.model,
          step: event.step ?? base.step,
          tool: event.tool ?? base.tool,
          tainted: event.tainted ?? base.tainted,
          usage: event.usage ?? base.usage,
        };
        if (event.event === "started") next.startedAt = event.timestamp;
        if (event.delta) next.output = (base.output + event.delta).slice(-OUTPUT_LIMIT);
        if (event.result !== undefined) next.result = event.result;
        if (event.error !== undefined) next.error = event.error;
        if (!isActive(event.status)) {
          next.finishedAt = event.timestamp;
          next.tool = undefined;
        }
        set((state) => {
          const runs = { ...state.runs, [event.runId]: next };
          return {
            runs,
            order: known ? state.order : sortOrder(runs),
            cancelling: isActive(next.status)
              ? state.cancelling
              : state.cancelling.filter((id) => id !== event.runId),
          };
        });
        if (!known || (known.task === "" && event.event !== "progress")) scheduleRefresh();
      },

      activeCount() {
        return Object.values(get().runs).filter((run) => isActive(run.status)).length;
      },
    };
  });
}
