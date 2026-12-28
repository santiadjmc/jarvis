import { createStore, type StoreApi } from "zustand/vanilla";
import type {
  AlertAckAction,
  AlertMessage,
  AlertPayload,
  AlertUpdateMessage,
  DigestMessage,
  JarvisClient,
} from "@shared/protocol";
import { liveClient, watchLink } from "@/lib/link";
import type { ConnectionStore } from "./connectionStore";
import type { UiStore } from "./uiStore";

export const SNOOZE_MS = 15 * 60_000;
export const LIST_LIMIT = 50;

export type AlertRole = "main" | "overlay";

export interface AlertItem extends AlertPayload {
  receivedAt: number;
}

export interface AlertsState {
  alerts: AlertItem[];
  digest: DigestMessage | null;
  digestPending: boolean;
  speakingId: string | null;
  start(): () => void;
  receive(alert: AlertPayload, live: boolean, step?: number): void;
  applyUpdate(frame: AlertUpdateMessage): void;
  act(id: string, action: AlertAckAction, snoozeMs?: number, suggestionId?: string): void;
  requestDigest(): boolean;
  pendingCount(): number;
  interrupts(): AlertItem[];
}

export type AlertsStore = StoreApi<AlertsState>;

export interface AlertsDeps {
  connection: ConnectionStore;
  ui: UiStore;
  role: AlertRole;
  notify?(title: string, body?: string): void;
  windowFocused?(): boolean;
  notificationsPaused?(): boolean;
  speak?(text: string): void;
  stopSpeaking?(): void;
  showOverlay?(): void;
  hideOverlay?(): void;
  openMain?(): void;
  setTrayCount?(count: number): void;
  now?(): number;
}

const CLOSED = new Set(["acked", "resolved", "expired", "suppressed"]);

function sorted(items: AlertItem[]): AlertItem[] {
  return [...items]
    .sort((a, b) => b.urgency - a.urgency || b.createdAt - a.createdAt)
    .slice(0, LIST_LIMIT);
}

export function pendingTotal(alerts: AlertItem[]): number {
  return alerts.filter((alert) => alert.urgency >= 2 && alert.state !== "expired_unacked").length;
}

export function createAlertsStore(deps: AlertsDeps): AlertsStore {
  const { connection, ui } = deps;
  const main = deps.role === "main";
  const now = deps.now ?? Date.now;
  const toasts = new Map<string, number>();
  const spoken = new Set<string>();
  let lastCount = -1;

  return createStore<AlertsState>()((set, get) => {
    const quiet = () => deps.notificationsPaused?.() === true || !ui.getState().notifications;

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

    const syncSide = () => {
      if (!main) return;
      const count = pendingTotal(get().alerts);
      if (count !== lastCount) {
        lastCount = count;
        deps.setTrayCount?.(count);
      }
      if (get().interrupts().length === 0) deps.hideOverlay?.();
    };

    const closeToast = (id: string) => {
      const toast = toasts.get(id);
      if (toast !== undefined) {
        ui.getState().dismissToast(toast);
        toasts.delete(id);
      }
    };

    const stopIfSpeaking = (id: string) => {
      if (get().speakingId === id) {
        set({ speakingId: null });
        deps.stopSpeaking?.();
      }
    };

    const announce = (alert: AlertItem, step: number) => {
      if (!main) return;
      send({ type: "alert_shown", alertId: alert.id });
      const critical = alert.urgency >= 3;
      if (step === 0 || !toasts.has(alert.id)) {
        const focused = deps.windowFocused?.() ?? true;
        if (!quiet() && !focused) deps.notify?.(alert.title, alert.body);
        closeToast(alert.id);
        const toast = ui.getState().pushToast({
          tone: critical ? "danger" : "warning",
          title: alert.title,
          message: alert.body,
          durationMs: critical ? 20_000 : 10_000,
          action: { label: "Open", run: () => get().act(alert.id, "open") },
        });
        toasts.set(alert.id, toast);
      }
      if (critical && alert.route.overlay) deps.showOverlay?.();
      const key = `${alert.id}:${step}`;
      if (
        critical &&
        alert.route.speak &&
        alert.spoken &&
        !spoken.has(key) &&
        !deps.notificationsPaused?.()
      ) {
        spoken.add(key);
        set({ speakingId: alert.id });
        deps.speak?.(alert.spoken);
      }
    };

    const attach = (client: JarvisClient) => {
      const offAlert = client.on("alert", (frame: AlertMessage) => {
        const { type, step, ...payload } = frame;
        void type;
        get().receive(payload, true, step ?? 0);
      });
      const offUpdate = client.on("alert_update", (frame) => get().applyUpdate(frame));
      const offPending = client.on("alert_pending", (frame) => {
        for (const alert of frame.alerts) get().receive(alert, false);
      });
      const offDigest = client.on("digest", (frame) =>
        set({ digest: frame, digestPending: false }),
      );
      return () => {
        offAlert();
        offUpdate();
        offPending();
        offDigest();
      };
    };

    return {
      alerts: [],
      digest: null,
      digestPending: false,
      speakingId: null,

      start() {
        const stop = watchLink(connection, { attach, lost: () => undefined });
        return () => {
          stop();
          for (const id of [...toasts.keys()]) closeToast(id);
        };
      },

      receive(payload, live, step = 0) {
        if (CLOSED.has(payload.state)) {
          get().applyUpdate({ type: "alert_update", id: payload.id, state: payload.state });
          return;
        }
        const existing = get().alerts.find((alert) => alert.id === payload.id);
        const item: AlertItem = { ...payload, receivedAt: existing?.receivedAt ?? now() };
        set((state) => ({
          alerts: sorted([item, ...state.alerts.filter((alert) => alert.id !== payload.id)]),
        }));
        if (item.state === "expired_unacked") {
          stopIfSpeaking(item.id);
          closeToast(item.id);
        } else if (live && item.urgency >= 2) announce(item, step);
        else if (!live && main && item.urgency >= 3 && item.route.overlay) deps.showOverlay?.();
        syncSide();
      },

      applyUpdate(frame) {
        const closed = CLOSED.has(frame.state) || frame.state === "snoozed";
        if (closed) {
          stopIfSpeaking(frame.id);
          closeToast(frame.id);
          set((state) => ({ alerts: state.alerts.filter((alert) => alert.id !== frame.id) }));
        } else {
          set((state) => ({
            alerts: sorted(
              state.alerts.map((alert) =>
                alert.id === frame.id
                  ? {
                      ...alert,
                      state: frame.state,
                      urgency: frame.urgency ?? alert.urgency,
                      title: frame.title ?? alert.title,
                      body: frame.body ?? alert.body,
                      eventCount: frame.eventCount ?? alert.eventCount,
                    }
                  : alert,
              ),
            ),
          }));
          if (
            (frame.urgency ?? 3) < 3 ||
            frame.action === "expired" ||
            frame.state === "expired_unacked"
          ) {
            stopIfSpeaking(frame.id);
            closeToast(frame.id);
          }
        }
        syncSide();
      },

      act(id, action, snoozeMs, suggestionId) {
        const alert = get().alerts.find((entry) => entry.id === id);
        if (!alert) return;
        send({
          type: "alert_ack",
          ids: [id],
          action,
          ...(action === "snooze" ? { snoozeMs: snoozeMs ?? SNOOZE_MS } : {}),
          ...(suggestionId ? { suggestionId } : {}),
          ...(alert.ackToken ? { ackToken: alert.ackToken } : {}),
        });
        stopIfSpeaking(id);
        closeToast(id);
        set((state) => ({ alerts: state.alerts.filter((entry) => entry.id !== id) }));
        if (action === "open") {
          ui.getState().setView("presence");
          deps.openMain?.();
        }
        syncSide();
      },

      requestDigest() {
        const sent = send({ type: "digest_request" });
        if (sent) set({ digestPending: true });
        return sent;
      },

      pendingCount() {
        return pendingTotal(get().alerts);
      },

      interrupts() {
        return get().alerts.filter(
          (alert) => alert.urgency >= 3 && alert.state !== "expired_unacked",
        );
      },
    };
  });
}
