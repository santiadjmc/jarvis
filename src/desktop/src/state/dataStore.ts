import { createStore, type StoreApi } from "zustand/vanilla";
import {
  ServerError,
  type DataStats,
  type HistoryMessage,
  type JarvisClient,
  type MemoryItem,
  type SessionSummary,
} from "@shared/protocol";
import type { NativeBridge } from "@/lib/bridge";
import { liveClient, watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";

export const MEMORY_PAGE = 30;
export const SESSION_PAGE = 100;
export const HISTORY_PAGE = 200;

export type DataProblem = "unsupported" | "forbidden" | "failed";

export interface ChatExport {
  exportedAt: string;
  sessions: Array<SessionSummary & { messages: HistoryMessage[] }>;
}

export interface DataState {
  stats: DataStats | null;
  statsProblem: DataProblem | null;
  memories: MemoryItem[];
  query: string;
  hasMore: boolean;
  memoriesLoading: boolean;
  memoriesProblem: DataProblem | null;
  memoriesError: string | null;
  deleting: string[];
  working: "export" | "clear" | null;
  progress: string | null;
  lastExport: string | null;
  actionError: string | null;
  start(): () => void;
  loadStats(): Promise<void>;
  loadMemories(reset?: boolean): Promise<void>;
  search(query: string): Promise<void>;
  removeMemory(id: string): Promise<boolean>;
  exportChats(): Promise<string | null>;
  clearChats(): Promise<number | null>;
}

export type DataStore = StoreApi<DataState>;

export function classify(error: unknown): DataProblem {
  if (error instanceof ServerError) {
    if (error.code === "PERMISSION_DENIED") return "forbidden";
    if (error.code === "UNKNOWN_TYPE" || error.code === "VALIDATION_ERROR") return "unsupported";
  }
  return "failed";
}

export function problemText(problem: DataProblem | null, detail?: string | null): string | null {
  switch (problem) {
    case "unsupported":
      return "This server is too old for memory tools. Update the Jarvis server to see them here.";
    case "forbidden":
      return "Memory tools need the admin key.";
    case "failed":
      return detail || "Could not reach the server.";
    default:
      return null;
  }
}

export function exportFileName(now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `jarvis-chats-${stamp}.json`;
}

async function allSessions(
  client: JarvisClient,
  onPage: (count: number) => void,
): Promise<SessionSummary[]> {
  const out: SessionSummary[] = [];
  let before: string | undefined;
  for (let page = 0; page < 1000; page += 1) {
    const reply = await client.request({ type: "sessions_list", limit: SESSION_PAGE, before });
    out.push(...reply.sessions);
    onPage(out.length);
    if (!reply.nextCursor) break;
    before = reply.nextCursor;
  }
  return out;
}

async function fullHistory(client: JarvisClient, sessionId: string): Promise<HistoryMessage[]> {
  const chunks: HistoryMessage[][] = [];
  let before: string | undefined;
  for (let page = 0; page < 1000; page += 1) {
    const reply = await client.request({
      type: "history_get",
      sessionId,
      limit: HISTORY_PAGE,
      before,
    });
    chunks.unshift(reply.messages);
    if (!reply.nextCursor) break;
    before = reply.nextCursor;
  }
  return chunks.flat();
}

export interface DataDeps {
  connection: ConnectionStore;
  bridge: NativeBridge;
  now?: () => Date;
}

export function createDataStore({
  connection,
  bridge,
  now = () => new Date(),
}: DataDeps): DataStore {
  let current: JarvisClient | null = null;
  return createStore<DataState>()((set, get) => ({
    stats: null,
    statsProblem: null,
    memories: [],
    query: "",
    hasMore: false,
    memoriesLoading: false,
    memoriesProblem: null,
    memoriesError: null,
    deleting: [],
    working: null,
    progress: null,
    lastExport: null,
    actionError: null,

    start() {
      return watchLink(connection, {
        attach(client) {
          current = client;
          return () => {
            if (current === client) current = null;
          };
        },
        lost: () => set({ stats: null, memories: [], hasMore: false }),
      });
    },

    async loadStats() {
      const client = current ?? liveClient(connection);
      if (!client) return;
      try {
        const reply = await client.request({ type: "data_stats" });
        set({ stats: reply.stats, statsProblem: null });
      } catch (error) {
        set({ statsProblem: classify(error) });
      }
    },

    async loadMemories(reset = true) {
      const client = current ?? liveClient(connection);
      if (!client) return;
      const { query, memories } = get();
      set({ memoriesLoading: true, memoriesProblem: null, memoriesError: null });
      try {
        const reply = await client.request({
          type: "memories_list",
          limit: MEMORY_PAGE,
          offset: reset || query ? 0 : memories.length,
          ...(query ? { query } : {}),
        });
        if (get().query !== query) return;
        set((state) => ({
          memories: reset || query ? reply.memories : [...state.memories, ...reply.memories],
          hasMore: reply.hasMore && !query,
          memoriesLoading: false,
        }));
      } catch (error) {
        set({
          memoriesLoading: false,
          memoriesProblem: classify(error),
          memoriesError: error instanceof Error ? error.message : null,
        });
      }
    },

    async search(query) {
      set({ query: query.trim() });
      await get().loadMemories(true);
    },

    async removeMemory(id) {
      const client = current ?? liveClient(connection);
      if (!client) return false;
      set((state) => ({ deleting: [...state.deleting, id], actionError: null }));
      try {
        const reply = await client.request({ type: "memory_delete", memoryId: id });
        set((state) => ({
          deleting: state.deleting.filter((item) => item !== id),
          memories: state.memories.filter((item) => item.id !== id),
        }));
        void get().loadStats();
        return reply.deleted;
      } catch (error) {
        set((state) => ({
          deleting: state.deleting.filter((item) => item !== id),
          actionError: error instanceof Error ? error.message : "Could not delete the memory.",
        }));
        return false;
      }
    },

    async exportChats() {
      const client = current ?? liveClient(connection);
      if (!client || get().working) return null;
      set({ working: "export", progress: "Reading your chats", actionError: null });
      try {
        const sessions = await allSessions(client, (count) =>
          set({ progress: `Found ${count} chats` }),
        );
        const exported: ChatExport["sessions"] = [];
        for (const [index, session] of sessions.entries()) {
          set({ progress: `Reading chat ${index + 1} of ${sessions.length}` });
          exported.push({ ...session, messages: await fullHistory(client, session.sessionId) });
        }
        const payload: ChatExport = { exportedAt: now().toISOString(), sessions: exported };
        const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
        const path = await bridge.saveExport(exportFileName(now()), bytes);
        set({ working: null, progress: null, lastExport: path });
        return path;
      } catch (error) {
        set({
          working: null,
          progress: null,
          actionError: error instanceof Error ? error.message : "The export failed.",
        });
        return null;
      }
    },

    async clearChats() {
      const client = current ?? liveClient(connection);
      if (!client || get().working) return null;
      set({ working: "clear", progress: "Looking for chats", actionError: null });
      let removed = 0;
      try {
        const sessions = await allSessions(client, () => undefined);
        for (const session of sessions) {
          set({ progress: `Deleting chat ${removed + 1} of ${sessions.length}` });
          await client.request({ type: "session_delete", sessionId: session.sessionId });
          removed += 1;
        }
        set({ working: null, progress: null });
        void get().loadStats();
        return removed;
      } catch (error) {
        set({
          working: null,
          progress: null,
          actionError:
            `${error instanceof Error ? error.message : "Clearing failed."}` +
            (removed > 0 ? ` ${removed} chats were deleted before it stopped.` : ""),
        });
        return null;
      }
    },
  }));
}
