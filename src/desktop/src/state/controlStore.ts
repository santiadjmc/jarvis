import { createStore, type StoreApi } from "zustand/vanilla";
import type { ControlStateMessage, JarvisClient } from "@shared/protocol";
import type { AuditCheck, AuditEntry, ControlApi, ControlStatus, KillHotkey } from "@/lib/control";
import { liveClient, watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";

export type ControlSession = ControlStateMessage["sessions"][number];

type ControlSource = "hotkey" | "tray" | "ui" | "notification" | "remote" | "resume" | "startup";

const REPORTED: ReadonlySet<string> = new Set<ControlSource>([
  "hotkey",
  "tray",
  "ui",
  "notification",
  "remote",
  "resume",
  "startup",
]);

const AUDIT_ROWS = 12;
const SYNC_INTERVAL_MS = 60_000;
const SYNC_DEBOUNCE_MS = 400;

export interface ControlState {
  local: ControlStatus | null;
  hotkey: KillHotkey | null;
  audit: AuditEntry[];
  check: AuditCheck | null;
  serverKilledAll: boolean;
  serverKilledDevices: string[];
  sessions: ControlSession[];
  serverKnown: boolean;
  start(): () => void;
  refresh(): Promise<void>;
  kill(): Promise<void>;
  resume(): Promise<void>;
  endSession(sessionId: string): boolean;
  setHotkey(accelerator: string): Promise<{ ok: true } | { ok: false; message: string }>;
  resetHotkey(): Promise<{ ok: true } | { ok: false; message: string }>;
  mySessions(): ControlSession[];
}

export type ControlStore = StoreApi<ControlState>;

export interface ControlDeps {
  connection: ConnectionStore;
  api: ControlApi;
  uuid?(): string;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return "That did not work.";
}

export function createControlStore(deps: ControlDeps): ControlStore {
  const { connection, api } = deps;
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  let lastKilled: boolean | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let flushing = false;

  return createStore<ControlState>()((set, get) => {
    const send = (frame: Parameters<JarvisClient["send"]>[0]) => {
      const client = liveClient(connection);
      if (!client) return false;
      try {
        client.send(frame);
        return true;
      } catch {
        return false;
      }
    };

    const tellServer = (killed: boolean, source: string) => {
      send({
        type: "device_control_state",
        id: uuid(),
        killed,
        source: REPORTED.has(source) ? (source as ControlSource) : "ui",
      });
    };

    const apply = (status: ControlStatus) => {
      const changed = lastKilled !== null && lastKilled !== status.killed;
      lastKilled = status.killed;
      set({ local: status });
      if (changed) {
        tellServer(status.killed, status.killed ? (status.source ?? "ui") : "resume");
      }
      void get().refresh();
    };

    const flush = async () => {
      if (flushing) return;
      flushing = true;
      try {
        const pending = await api.auditPending(100);
        if (pending.length === 0) return;
        send({ type: "audit_sync", id: uuid(), entries: pending });
      } catch {
        return;
      } finally {
        flushing = false;
      }
    };

    const scheduleFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flush();
      }, SYNC_DEBOUNCE_MS);
    };

    const attach = (client: JarvisClient) => {
      const offs = [
        client.on("control_state", (frame) => {
          set({
            serverKilledAll: frame.killedAll,
            serverKilledDevices: frame.killedDevices,
            sessions: frame.sessions,
            serverKnown: true,
          });
        }),
        client.on("control_revoke", (frame) => {
          if (frame.kill) void api.kill("remote").then(apply);
          else if (frame.sessionId) {
            set((state) => ({
              sessions: state.sessions.filter((session) => session.id !== frame.sessionId),
            }));
          }
        }),
        client.on("audit_sync_ack", (frame) => {
          if (frame.rejected || frame.lastSeq < 0) return;
          void api
            .auditAck(frame.lastSeq)
            .then(() => api.auditPending(1))
            .then((rest) => {
              if (rest.length > 0) scheduleFlush();
            })
            .catch(() => undefined);
        }),
        client.on("tool_result", scheduleFlush),
      ];
      const status = get().local;
      if (status?.killed) tellServer(true, status.source ?? "startup");
      send({ type: "control_command", id: uuid(), action: "status" });
      scheduleFlush();
      return () => offs.forEach((off) => off());
    };

    return {
      local: null,
      hotkey: null,
      audit: [],
      check: null,
      serverKilledAll: false,
      serverKilledDevices: [],
      sessions: [],
      serverKnown: false,

      start() {
        let stopped = false;
        let unlisten: (() => void) | null = null;
        api
          .status()
          .then((status) => {
            if (stopped) return;
            lastKilled = status.killed;
            set({ local: status });
            void get().refresh();
          })
          .catch(() => undefined);
        api
          .onChange(apply)
          .then((off) => (stopped ? off() : (unlisten = off)))
          .catch(() => undefined);
        const stopLink = watchLink(connection, { attach, lost: () => set({ serverKnown: false }) });
        const timer = setInterval(() => void flush(), SYNC_INTERVAL_MS);
        return () => {
          stopped = true;
          stopLink();
          unlisten?.();
          clearInterval(timer);
          if (flushTimer) clearTimeout(flushTimer);
          flushTimer = null;
        };
      },

      async refresh() {
        try {
          const [view, hotkey] = await Promise.all([api.auditRecent(AUDIT_ROWS), api.hotkey()]);
          set({ audit: view.entries, check: view.check, hotkey });
        } catch {
          return;
        }
      },

      async kill() {
        apply(await api.kill("ui"));
      },

      async resume() {
        apply(await api.resume());
      },

      endSession(sessionId) {
        return send({ type: "control_command", id: uuid(), action: "stop", sessionId });
      },

      async setHotkey(accelerator) {
        try {
          set({ hotkey: await api.setHotkey(accelerator) });
          return { ok: true };
        } catch (error) {
          return { ok: false, message: messageOf(error) };
        }
      },

      async resetHotkey() {
        try {
          set({ hotkey: await api.resetHotkey() });
          return { ok: true };
        } catch (error) {
          return { ok: false, message: messageOf(error) };
        }
      },

      mySessions() {
        const deviceId = get().local?.deviceId;
        return deviceId ? get().sessions.filter((session) => session.deviceId === deviceId) : [];
      },
    };
  });
}
