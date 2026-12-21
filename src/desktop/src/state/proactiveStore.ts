import { createStore, type StoreApi } from "zustand/vanilla";
import type { JarvisClient, ProactiveEntry } from "@shared/protocol";
import { liveClient, watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";
import type { UiStore } from "./uiStore";

export const ACK_BATCH = 100;
export const RECENT_LIMIT = 20;

export interface ProactiveState {
  unread: ProactiveEntry[];
  recent: ProactiveEntry[];
  acked: string[];
  start(): () => void;
  receive(entries: ProactiveEntry[], announce: boolean): void;
  reportSeen(): number;
  unreadCount(): number;
}

export type ProactiveStore = StoreApi<ProactiveState>;

export interface ProactiveDeps {
  connection: ConnectionStore;
  ui: UiStore;
  openJarvis(): void;
  notify?(title: string, body?: string): void;
  windowFocused?(): boolean;
}

export function entryLabel(entry: ProactiveEntry): string {
  return entry.title.trim() !== "" ? entry.title : "Jarvis";
}

export function toastCopy(entries: ProactiveEntry[]): { title: string; message?: string } {
  if (entries.length === 1) {
    const [entry] = entries;
    return { title: entryLabel(entry), message: entry.content.replace(/\s+/g, " ").slice(0, 140) };
  }
  return { title: `${entries.length} new messages from Jarvis` };
}

export function createProactiveStore(deps: ProactiveDeps): ProactiveStore {
  const { connection, ui } = deps;
  return createStore<ProactiveState>()((set, get) => {
    const attach = (client: JarvisClient) => {
      const offPending = client.on("proactive_pending", (frame) =>
        get().receive(frame.messages, true),
      );
      const offLive = client.on("proactive_message", (frame) =>
        get().receive([frame.message], true),
      );
      return () => {
        offPending();
        offLive();
      };
    };

    return {
      unread: [],
      recent: [],
      acked: [],

      start() {
        return watchLink(connection, { attach, lost: () => undefined });
      },

      receive(entries, announce) {
        const known = new Set([...get().unread.map((entry) => entry.id), ...get().acked]);
        const fresh = entries.filter((entry) => !known.has(entry.id));
        if (fresh.length === 0) return;
        set((state) => ({
          unread: [...state.unread, ...fresh],
          recent: [...fresh, ...state.recent].slice(0, RECENT_LIMIT),
        }));
        if (announce) {
          const copy = toastCopy(fresh);
          const focused = deps.windowFocused?.() ?? true;
          if (ui.getState().notifications && !focused) deps.notify?.(copy.title, copy.message);
          ui.getState().pushToast({
            tone: fresh.some((entry) => entry.status === "failed") ? "warning" : "info",
            title: copy.title,
            message: copy.message,
            durationMs: 8000,
            action: { label: "Open", run: deps.openJarvis },
          });
        }
      },

      reportSeen() {
        const { unread } = get();
        if (unread.length === 0) return 0;
        const client = liveClient(connection);
        if (!client) return 0;
        const batch = unread.slice(0, ACK_BATCH);
        const ids = batch.map((entry) => entry.id);
        try {
          client.send({ type: "proactive_ack", ids });
        } catch {
          return 0;
        }
        const sent = new Set(ids);
        set((state) => ({
          unread: state.unread.filter((entry) => !sent.has(entry.id)),
          acked: [...state.acked, ...ids].slice(-500),
        }));
        return ids.length;
      },

      unreadCount() {
        return get().unread.length;
      },
    };
  });
}
