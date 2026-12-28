import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { createFakeVoice } from "@/test/fakeVoice";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

const base = {
  alertKey: "svc:1",
  eventCount: 1,
  createdAt: 1_766_200_000_000,
  actions: ["ack", "snooze", "open"],
};

const interrupt = (id: string, extra: Record<string, unknown> = {}) => ({
  ...base,
  id,
  type: "alert",
  urgency: 3,
  title: "Atlas is down",
  body: "Atlas failed 3 checks in a row.",
  spoken: "Sir, Atlas has stopped responding on port 443.",
  state: "delivered",
  requireAck: true,
  route: { speak: true, overlay: true, fullScreen: false },
  step: 0,
  ...extra,
});

const notify = (id: string, extra: Record<string, unknown> = {}) => ({
  ...base,
  id,
  type: "alert",
  urgency: 2,
  title: "Disk at 87%",
  body: "Disk (/) is at 87%.",
  state: "delivered",
  requireAck: false,
  route: { speak: false, overlay: false, fullScreen: false },
  ...extra,
});

async function mount() {
  const desktop = createFakeDesktop();
  const voice = createFakeVoice();
  const h = (harness = await createHarness({ desktop: desktop.api, voice: voice.api }));
  await vi.waitFor(() => expect(h.stores.voice.getState().loaded).toBe(true));
  return { h, desktop, voice };
}

const sentAcks = (h: Harness) => h.fake.sentFrames().filter((frame) => frame.type === "alert_ack");

describe("alerts", () => {
  it("announces the desktop to the server as alert-capable", async () => {
    const { h } = await mount();
    await vi.waitFor(() =>
      expect(h.fake.sentFrames().some((frame) => frame.type === "device_hello")).toBe(true),
    );
    const hello = h.fake.sentFrames().find((frame) => frame.type === "device_hello")!;
    expect(hello.features).toEqual(["alerts"]);
  });

  it("shows a toast for a notify alert and reports it as shown, without speaking or opening the overlay", async () => {
    const { h, desktop, voice } = await mount();
    h.emit(notify("a1"));
    expect(h.stores.alerts.getState().alerts.map((alert) => alert.id)).toEqual(["a1"]);
    const toast = h.ui.getState().toasts[0];
    expect(toast.title).toBe("Disk at 87%");
    expect(toast.action?.label).toBe("Open");
    expect(h.fake.sentFrames().some((f) => f.type === "alert_shown" && f.alertId === "a1")).toBe(
      true,
    );
    expect(desktop.api.showOverlay).not.toHaveBeenCalled();
    expect(voice.spoken).toEqual([]);
    expect(desktop.trayAlerts.at(-1)).toBe(1);
  });

  it("opens the overlay and speaks an interrupt once, then again when it escalates", async () => {
    const { h, desktop, voice } = await mount();
    h.emit(interrupt("a1"));
    expect(desktop.api.showOverlay).toHaveBeenCalledTimes(1);
    expect(voice.spoken).toEqual(["Sir, Atlas has stopped responding on port 443."]);
    h.emit(interrupt("a1"));
    expect(voice.spoken).toHaveLength(1);
    h.emit(interrupt("a1", { step: 1 }));
    expect(voice.spoken).toHaveLength(2);
    expect(h.stores.alerts.getState().alerts).toHaveLength(1);
    expect(h.stores.alerts.getState().interrupts()).toHaveLength(1);
  });

  it("does not speak when the route says no or notifications are paused", async () => {
    const { h, voice } = await mount();
    h.emit(interrupt("quiet", { route: { speak: false, overlay: true, fullScreen: false } }));
    expect(voice.spoken).toEqual([]);
    await h.stores.desktop.getState().update({ notificationsPaused: true });
    h.emit(interrupt("paused"));
    expect(voice.spoken).toEqual([]);
  });

  it("clears the alert everywhere when another device acknowledges it", async () => {
    const { h, desktop, voice } = await mount();
    h.emit(interrupt("a1"));
    expect(h.ui.getState().toasts).toHaveLength(1);
    desktop.api.hideOverlay = vi.fn(async () => undefined);
    h.emit({ type: "alert_update", id: "a1", state: "acked", action: "ack", deviceId: "phone" });
    expect(h.stores.alerts.getState().alerts).toHaveLength(0);
    expect(h.ui.getState().toasts).toHaveLength(0);
    expect(voice.api.stopSpeaking).toHaveBeenCalled();
    await vi.waitFor(() => expect(desktop.trayAlerts.at(-1)).toBe(0));
  });

  it("sends ack, snooze, dismiss and open, and removes the alert locally", async () => {
    const { h, desktop } = await mount();
    for (const id of ["a1", "a2", "a3", "a4"]) h.emit(notify(id, { alertKey: id }));
    const alerts = h.stores.alerts.getState();
    alerts.act("a1", "ack");
    alerts.act("a2", "snooze");
    alerts.act("a3", "dismiss");
    alerts.act("a4", "open");
    const frames = sentAcks(h);
    expect(frames.map((f) => [f.ids, f.action])).toEqual([
      [["a1"], "ack"],
      [["a2"], "snooze"],
      [["a3"], "dismiss"],
      [["a4"], "open"],
    ]);
    expect(frames[1].snoozeMs).toBe(15 * 60_000);
    expect(frames[0].snoozeMs).toBeUndefined();
    expect(h.stores.alerts.getState().alerts).toHaveLength(0);
    expect(h.ui.getState().view).toBe("presence");
    expect(desktop.api.showMain).toHaveBeenCalledWith("presence");
  });

  it("merges updates into the list and keeps digest-level leftovers after an interrupt expires", async () => {
    const { h } = await mount();
    h.emit(interrupt("a1"));
    h.emit({
      type: "alert_update",
      id: "a1",
      state: "delivered",
      action: "updated",
      eventCount: 4,
    });
    expect(h.stores.alerts.getState().alerts[0].eventCount).toBe(4);
    h.emit({ type: "alert_update", id: "a1", state: "delivered", action: "expired", urgency: 1 });
    const left = h.stores.alerts.getState().alerts[0];
    expect(left.urgency).toBe(1);
    expect(h.stores.alerts.getState().interrupts()).toHaveLength(0);
    expect(h.stores.alerts.getState().pendingCount()).toBe(0);
  });

  it("keeps an interrupt that expired without an acknowledgement as a closed-out entry", async () => {
    const { h, desktop } = await mount();
    h.emit(interrupt("a1"));
    h.emit({ type: "alert_update", id: "a1", state: "expired_unacked", action: "expired" });
    const alerts = h.stores.alerts.getState();
    expect(alerts.alerts.map((a) => [a.id, a.state])).toEqual([["a1", "expired_unacked"]]);
    expect(alerts.interrupts()).toHaveLength(0);
    expect(alerts.pendingCount()).toBe(0);
    expect(desktop.api.hideOverlay).toHaveBeenCalled();
  });

  it("lists an expired_unacked alert from alert_pending without interrupting", async () => {
    const { h, desktop } = await mount();
    h.emit({ type: "alert_pending", alerts: [interrupt("p1", { state: "expired_unacked" })] });
    expect(h.stores.alerts.getState().alerts.map((a) => a.state)).toEqual(["expired_unacked"]);
    expect(desktop.api.showOverlay).not.toHaveBeenCalled();
    expect(h.ui.getState().toasts).toHaveLength(0);
  });

  it("acknowledges with the suggestion id and ack token", async () => {
    const { h } = await mount();
    h.emit(
      interrupt("a1", {
        ackToken: "tok-1",
        suggestions: [{ id: "s1", label: "Restart Atlas" }],
      }),
    );
    h.stores.alerts.getState().act("a1", "ack", undefined, "s1");
    expect(sentAcks(h)).toHaveLength(1);
    expect(sentAcks(h)[0]).toMatchObject({
      ids: ["a1"],
      action: "ack",
      suggestionId: "s1",
      ackToken: "tok-1",
    });
    expect(h.stores.alerts.getState().alerts).toHaveLength(0);
  });

  it("requests a digest and stores the reply", async () => {
    const { h } = await mount();
    expect(h.stores.alerts.getState().requestDigest()).toBe(true);
    expect(h.fake.sentFrames().some((f) => f.type === "digest_request")).toBe(true);
    expect(h.stores.alerts.getState().digestPending).toBe(true);
    h.emit({
      type: "digest",
      id: "d1",
      generatedAt: 1_766_200_000_000,
      since: 1_766_100_000_000,
      held: [],
      expiredUnacked: [],
      lowPriority: [],
      watchers: { total: 1, enabled: 1, failing: [], events: {}, alerts: 0 },
      suggestions: [],
      text: "All quiet",
    });
    expect(h.stores.alerts.getState().digest?.text).toBe("All quiet");
    expect(h.stores.alerts.getState().digestPending).toBe(false);
  });

  it("restores open alerts from alert_pending without toasting, and reopens the overlay for unacknowledged interrupts", async () => {
    const { h, desktop, voice } = await mount();
    h.emit({
      type: "alert_pending",
      alerts: [
        { ...interrupt("p1"), route: { speak: false, overlay: true, fullScreen: false } },
        notify("p2", { alertKey: "p2" }),
      ],
    });
    expect(h.stores.alerts.getState().alerts.map((a) => a.id)).toEqual(["p1", "p2"]);
    expect(h.ui.getState().toasts).toHaveLength(0);
    expect(voice.spoken).toEqual([]);
    expect(desktop.api.showOverlay).toHaveBeenCalled();
    expect(desktop.trayAlerts.at(-1)).toBe(2);
  });

  it("ignores alerts that arrive already closed", async () => {
    const { h } = await mount();
    h.emit(interrupt("gone", { state: "resolved" }));
    expect(h.stores.alerts.getState().alerts).toHaveLength(0);
    expect(h.ui.getState().toasts).toHaveLength(0);
  });

  it("orders interrupts before notifies and merges repeats of the same id", async () => {
    const { h } = await mount();
    h.emit(notify("n1", { alertKey: "n1" }));
    h.emit(interrupt("i1"));
    h.emit(notify("n1", { alertKey: "n1", eventCount: 3 }));
    const list = h.stores.alerts.getState().alerts;
    expect(list.map((a) => a.id)).toEqual(["i1", "n1"]);
    expect(list[1].eventCount).toBe(3);
  });
});
