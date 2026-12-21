import { createStore, type StoreApi } from "zustand/vanilla";
import type { JarvisClient, SessionSummary } from "@shared/protocol";
import { liveClient, watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";

export const PROACTIVE_SESSION_ID = "jarvis-proactive";
export const PAGE_SIZE = 30;

export interface SessionsState {
  items: SessionSummary[];
  query: string;
  nextCursor: string | null;
  loaded: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  busy: Record<string, "renaming" | "deleting">;
  start(): () => void;
  reload(): Promise<void>;
  loadMore(): Promise<void>;
  setQuery(query: string): Promise<void>;
  rename(sessionId: string, title: string): Promise<boolean>;
  remove(sessionId: string): Promise<boolean>;
  applyUpdated(
    update: Pick<SessionSummary, "sessionId" | "title" | "updatedAt" | "messageCount">,
  ): void;
  applyDeleted(sessionId: string): void;
  setModel(sessionId: string, model: string | null): void;
}

export type SessionsStore = StoreApi<SessionsState>;

export function sortSessions(items: SessionSummary[]): SessionSummary[] {
  return [...items].sort(
    (a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId),
  );
}

export function pinProactive(items: SessionSummary[]): SessionSummary[] {
  const index = items.findIndex((item) => item.sessionId === PROACTIVE_SESSION_ID);
  if (index <= 0) return items;
  return [items[index], ...items.slice(0, index), ...items.slice(index + 1)];
}

export function mergePage(existing: SessionSummary[], page: SessionSummary[]): SessionSummary[] {
  const byId = new Map(existing.map((item) => [item.sessionId, item]));
  for (const item of page) {
    const known = byId.get(item.sessionId);
    byId.set(item.sessionId, known && known.updatedAt > item.updatedAt ? known : item);
  }
  return sortSessions([...byId.values()]);
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

export function createSessionsStore(connection: ConnectionStore): SessionsStore {
  let generation = 0;

  return createStore<SessionsState>()((set, get) => {
    const fetchPage = async (client: JarvisClient, reset: boolean, mine: number) => {
      const { query, nextCursor } = get();
      const reply = await client.request({
        type: "sessions_list",
        limit: PAGE_SIZE,
        ...(reset || !nextCursor ? {} : { before: nextCursor }),
        ...(query.trim() ? { query: query.trim() } : {}),
      });
      if (mine !== generation) return;
      set((state) => ({
        items: reset ? sortSessions(reply.sessions) : mergePage(state.items, reply.sessions),
        nextCursor: reply.nextCursor ?? null,
        loaded: true,
        loading: false,
        loadingMore: false,
        error: null,
      }));
    };

    const run = async (reset: boolean) => {
      const client = liveClient(connection);
      if (!client) return;
      generation += 1;
      const mine = generation;
      set(reset ? { loading: true, error: null } : { loadingMore: true });
      try {
        await fetchPage(client, reset, mine);
      } catch (error) {
        if (mine !== generation) return;
        set({
          loading: false,
          loadingMore: false,
          loaded: true,
          error: error instanceof Error ? error.message : "Could not load your chats",
        });
      }
    };

    const attach = (client: JarvisClient) => {
      const offUpdated = client.on("session_updated", (frame) => get().applyUpdated(frame));
      const offDeleted = client.on("session_deleted", (frame) =>
        get().applyDeleted(frame.sessionId),
      );
      void get().reload();
      return () => {
        offUpdated();
        offDeleted();
      };
    };

    return {
      items: [],
      query: "",
      nextCursor: null,
      loaded: false,
      loading: false,
      loadingMore: false,
      error: null,
      busy: {},

      start() {
        return watchLink(connection, { attach, lost: () => undefined });
      },

      reload() {
        return run(true);
      },

      async loadMore() {
        const { nextCursor, loading, loadingMore } = get();
        if (!nextCursor || loading || loadingMore) return;
        await run(false);
      },

      async setQuery(query) {
        if (query === get().query) return;
        set({ query, nextCursor: null });
        await run(true);
      },

      async rename(sessionId, title) {
        const client = liveClient(connection);
        const clean = title.trim();
        if (!client || clean === "") return false;
        set((state) => ({ busy: { ...state.busy, [sessionId]: "renaming" } }));
        try {
          const reply = await client.request({ type: "session_rename", sessionId, title: clean });
          set((state) => ({
            items: state.items.map((item) =>
              item.sessionId === sessionId ? { ...item, title: reply.title } : item,
            ),
          }));
          return true;
        } catch {
          return false;
        } finally {
          set((state) => ({ busy: without(state.busy, sessionId) }));
        }
      },

      async remove(sessionId) {
        const client = liveClient(connection);
        if (!client) return false;
        set((state) => ({ busy: { ...state.busy, [sessionId]: "deleting" } }));
        try {
          await client.request({ type: "session_delete", sessionId });
          get().applyDeleted(sessionId);
          return true;
        } catch {
          return false;
        } finally {
          set((state) => ({ busy: without(state.busy, sessionId) }));
        }
      },

      applyUpdated(update) {
        set((state) => {
          const known = state.items.find((item) => item.sessionId === update.sessionId);
          if (known) {
            return {
              items: sortSessions(
                state.items.map((item) =>
                  item.sessionId === update.sessionId
                    ? {
                        ...item,
                        title: update.title,
                        updatedAt: update.updatedAt,
                        messageCount: update.messageCount,
                      }
                    : item,
                ),
              ),
            };
          }
          if (state.query.trim() !== "") return state;
          const created: SessionSummary = {
            sessionId: update.sessionId,
            title: update.title,
            createdAt: update.updatedAt,
            updatedAt: update.updatedAt,
            messageCount: update.messageCount,
            preview: "",
          };
          return { items: sortSessions([created, ...state.items]) };
        });
      },

      applyDeleted(sessionId) {
        set((state) =>
          state.items.some((item) => item.sessionId === sessionId)
            ? { items: state.items.filter((item) => item.sessionId !== sessionId) }
            : state,
        );
      },

      setModel(sessionId, model) {
        set((state) => ({
          items: state.items.map((item) =>
            item.sessionId === sessionId ? { ...item, model: model ?? undefined } : item,
          ),
        }));
      },
    };
  });
}
