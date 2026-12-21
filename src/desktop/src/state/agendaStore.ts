import { createStore, type StoreApi } from "zustand/vanilla";
import type { AgendaEvent, AgendaTask, JarvisClient } from "@shared/protocol";
import { liveClient, watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";

export interface AgendaState {
  tasks: AgendaTask[];
  events: AgendaEvent[];
  loaded: boolean;
  unsupported: boolean;
  error: string | null;
  start(): () => void;
  load(): Promise<void>;
}

export type AgendaStore = StoreApi<AgendaState>;

export function createAgendaStore(connection: ConnectionStore): AgendaStore {
  let current: JarvisClient | null = null;
  return createStore<AgendaState>()((set, get) => ({
    tasks: [],
    events: [],
    loaded: false,
    unsupported: false,
    error: null,

    start() {
      return watchLink(connection, {
        attach(client) {
          current = client;
          void get().load();
          return () => {
            if (current === client) current = null;
          };
        },
        lost: () => undefined,
      });
    },

    async load() {
      const client = current ?? liveClient(connection);
      if (!client) return;
      try {
        const reply = await client.request({ type: "agenda_get" });
        set({
          tasks: reply.tasks,
          events: reply.events,
          loaded: true,
          unsupported: false,
          error: null,
        });
      } catch (error) {
        const code = (error as { code?: string }).code;
        set({
          loaded: true,
          unsupported: code === "UNKNOWN_TYPE" || code === "VALIDATION_ERROR",
          error: error instanceof Error ? error.message : "Could not load your agenda",
        });
      }
    },
  }));
}
