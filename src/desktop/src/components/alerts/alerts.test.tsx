import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { OverlayView } from "@/overlay/OverlayApp";
import { StoresProvider } from "@/state/StoresProvider";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { createHarness, type Harness } from "@/test/harness";
import { AlertList } from "./AlertList";
import { DigestPanel } from "./DigestPanel";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

const alert = (id: string, urgency: number, extra: Record<string, unknown> = {}) => ({
  type: "alert",
  id,
  alertKey: id,
  urgency,
  title: urgency >= 3 ? "Atlas is down" : "Disk at 87%",
  body: urgency >= 3 ? "Atlas failed 3 checks in a row." : "Disk (/) is at 87%.",
  eventCount: 1,
  createdAt: Date.now(),
  state: "delivered",
  requireAck: urgency >= 3,
  actions: ["ack", "snooze", "open"],
  route: { speak: false, overlay: urgency >= 3, fullScreen: false },
  ...extra,
});

async function mount(ui: React.ReactNode) {
  const desktop = createFakeDesktop();
  const h = (harness = await createHarness({ desktop: desktop.api }));
  render(<StoresProvider stores={h.stores}>{ui}</StoresProvider>);
  return { h, desktop };
}

describe("alert list", () => {
  it("renders nothing when there are no alerts", async () => {
    await mount(<AlertList />);
    expect(screen.queryByRole("region", { name: "Alerts" })).toBeNull();
  });

  it("lists alerts with their level and repeat count and acknowledges one", async () => {
    const { h } = await mount(<AlertList />);
    act(() => {
      h.emit(alert("a1", 3, { eventCount: 3 }));
      h.emit(alert("a2", 2));
    });
    const region = screen.getByRole("region", { name: "Alerts" });
    expect(within(region).getByText("Atlas is down")).toBeInTheDocument();
    expect(within(region).getByLabelText("3 occurrences")).toBeInTheDocument();
    expect(within(region).getByText("Interrupt")).toBeInTheDocument();
    expect(within(region).getByText("Notify")).toBeInTheDocument();
    const first = within(region).getAllByRole("button", { name: "Acknowledge" })[0];
    fireEvent.click(first);
    const frames = h.fake.sentFrames().filter((frame) => frame.type === "alert_ack");
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ ids: ["a1"], action: "ack" });
    expect(within(region).queryByText("Atlas is down")).toBeNull();
  });

  it("snoozes and opens from the card", async () => {
    const { h } = await mount(<AlertList />);
    act(() => h.emit(alert("a1", 2)));
    fireEvent.click(screen.getByRole("button", { name: "Snooze 15 min" }));
    expect(h.fake.sentFrames().find((f) => f.type === "alert_ack")).toMatchObject({
      action: "snooze",
      snoozeMs: 900000,
    });
    act(() => h.emit(alert("a2", 2)));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(h.fake.sentFrames().filter((f) => f.type === "alert_ack")[1]).toMatchObject({
      action: "open",
    });
  });

  it("shows only interrupts in the overlay and clears when another device acknowledges", async () => {
    const { h } = await mount(<OverlayView />);
    act(() => {
      h.emit(alert("n1", 2));
      h.emit(alert("i1", 3));
    });
    const dialog = screen.getByRole("alertdialog", { name: "Alerts" });
    expect(within(dialog).getByText("Atlas is down")).toBeInTheDocument();
    expect(within(dialog).queryByText("Disk at 87%")).toBeNull();
    act(() => h.emit({ type: "alert_update", id: "i1", state: "acked", action: "ack" }));
    expect(screen.queryByRole("alertdialog", { name: "Alerts" })).toBeNull();
  });
});

describe("alert suggestions and digest", () => {
  it("shows suggestion buttons that acknowledge with the suggestion", async () => {
    const { h } = await mount(<AlertList />);
    act(() =>
      h.emit(
        alert("a1", 3, { ackToken: "tok", suggestions: [{ id: "s1", label: "Restart Atlas" }] }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Restart Atlas" }));
    expect(h.fake.sentFrames().find((f) => f.type === "alert_ack")).toMatchObject({
      ids: ["a1"],
      action: "ack",
      suggestionId: "s1",
      ackToken: "tok",
    });
  });

  it("marks an expired alert that nobody acknowledged", async () => {
    const { h } = await mount(<AlertList />);
    act(() => h.emit(alert("a1", 3, { state: "expired_unacked" })));
    expect(screen.getByText("Expired, not acknowledged")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Acknowledge" })).toBeInTheDocument();
  });

  it("requests a digest and renders it", async () => {
    const { h } = await mount(<DigestPanel />);
    expect(screen.getByText("No digest yet.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Digest now" }));
    expect(h.fake.sentFrames().some((f) => f.type === "digest_request")).toBe(true);
    act(() =>
      h.emit({
        type: "digest",
        id: "d1",
        generatedAt: Date.now(),
        since: Date.now() - 1000,
        held: [{ id: "h1", title: "Held thing", urgency: 2, createdAt: 1, state: "pending" }],
        expiredUnacked: [],
        lowPriority: [],
        watchers: {
          total: 1,
          enabled: 1,
          failing: [{ name: "router", error: "timeout" }],
          events: {},
          alerts: 1,
        },
        suggestions: [
          { alertId: "a1", alertTitle: "Disk", suggestionId: "s1", label: "Free space" },
        ],
        text: "Quiet night",
      }),
    );
    expect(screen.getByText("Quiet night")).toBeInTheDocument();
    expect(screen.getByText("Held thing")).toBeInTheDocument();
    expect(screen.getByText("router")).toBeInTheDocument();
    expect(screen.getByText("Free space (Disk)")).toBeInTheDocument();
  });
});
