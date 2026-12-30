import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditEntry, ControlApi, ControlStatus } from "@/lib/control";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

const entry = (seq: number): AuditEntry => ({
  seq,
  ts: 1_766_200_000_000 + seq,
  deviceId: "pc-1",
  sessionId: "",
  tool: "pc_media",
  risk: "R1",
  outcome: "ok",
  durationMs: 4,
  args: "{}",
  summary: "ok",
  prevHash: "0".repeat(64),
  hash: "1".repeat(64),
});

function fakeControl(initial: Partial<ControlStatus> = {}, pending: AuditEntry[] = []) {
  let status: ControlStatus = {
    killed: false,
    since: null,
    source: null,
    deviceId: "pc-1",
    auditEntries: 0,
    ...initial,
  };
  let listener: ((status: ControlStatus) => void) | null = null;
  const change = (next: Partial<ControlStatus>) => {
    status = { ...status, ...next };
    listener?.(status);
    return status;
  };
  const api: Partial<ControlApi> = {
    status: async () => status,
    kill: vi.fn(async (source?: string) =>
      change({ killed: true, source: source ?? "ui", since: 1 }),
    ),
    resume: vi.fn(async () => change({ killed: false, source: null, since: null })),
    onChange: async (handler) => {
      listener = handler;
      return () => {
        listener = null;
      };
    },
    auditPending: vi.fn(async () => pending),
    auditAck: vi.fn(async () => undefined),
  };
  return { api, change, status: () => status };
}

const frames = (h: Harness, type: string) => h.fake.sentFrames().filter((f) => f.type === type);

describe("control store", () => {
  it("reads the local state and tells the server when the switch is pulled and released", async () => {
    const control = fakeControl();
    const h = (harness = await createHarness({ control: control.api }));
    await vi.waitFor(() => expect(h.stores.control.getState().local?.killed).toBe(false));
    await h.stores.control.getState().kill();
    expect(control.api.kill).toHaveBeenCalledWith("ui");
    await vi.waitFor(() => expect(frames(h, "device_control_state")).toHaveLength(1));
    expect(frames(h, "device_control_state")[0]).toMatchObject({ killed: true, source: "ui" });
    await h.stores.control.getState().resume();
    await vi.waitFor(() => expect(frames(h, "device_control_state")).toHaveLength(2));
    expect(frames(h, "device_control_state")[1]).toMatchObject({ killed: false, source: "resume" });
  });

  it("reports a shortcut press that happened outside the window", async () => {
    const control = fakeControl();
    const h = (harness = await createHarness({ control: control.api }));
    await vi.waitFor(() => expect(h.stores.control.getState().local).not.toBeNull());
    control.change({ killed: true, source: "hotkey" });
    await vi.waitFor(() => expect(frames(h, "device_control_state")).toHaveLength(1));
    expect(frames(h, "device_control_state")[0]).toMatchObject({ killed: true, source: "hotkey" });
  });

  it("stops locally when the server revokes control and keeps it stopped until resumed", async () => {
    const control = fakeControl();
    const h = (harness = await createHarness({ control: control.api }));
    await vi.waitFor(() => expect(h.stores.control.getState().local).not.toBeNull());
    h.emit({ type: "control_revoke", id: "r1", kill: true, reason: "kill_switch" });
    await vi.waitFor(() => expect(h.stores.control.getState().local?.killed).toBe(true));
    expect(control.api.kill).toHaveBeenCalledWith("remote");
    expect(control.status().killed).toBe(true);
  });

  it("starts up stopped and says so to the server", async () => {
    const control = fakeControl({ killed: true, source: "tray", since: 5 });
    const h = (harness = await createHarness({ control: control.api }));
    await vi.waitFor(() => expect(frames(h, "device_control_state").length).toBeGreaterThan(0));
    expect(frames(h, "device_control_state")[0]).toMatchObject({ killed: true, source: "tray" });
  });

  it("keeps the sessions the server reports and lists only this device's", async () => {
    const control = fakeControl();
    const h = (harness = await createHarness({ control: control.api }));
    await vi.waitFor(() => expect(h.stores.control.getState().local).not.toBeNull());
    h.emit({
      type: "control_state",
      id: "c1",
      killedAll: false,
      killedDevices: [],
      sessions: [
        {
          id: "s1",
          deviceId: "pc-1",
          scopes: ["pc:*"],
          maxRisk: "R2",
          startedAt: 1,
          expiresAt: 2,
          startedBy: "cli",
        },
        {
          id: "s2",
          deviceId: "phone",
          scopes: ["*"],
          maxRisk: "R1",
          startedAt: 1,
          expiresAt: 2,
          startedBy: "cli",
        },
      ],
    });
    await vi.waitFor(() => expect(h.stores.control.getState().sessions).toHaveLength(2));
    expect(
      h.stores.control
        .getState()
        .mySessions()
        .map((s) => s.id),
    ).toEqual(["s1"]);
    expect(h.stores.control.getState().endSession("s1")).toBe(true);
    expect(
      frames(h, "control_command").some((f) => f.action === "stop" && f.sessionId === "s1"),
    ).toBe(true);
  });

  it("sends pending audit entries and acknowledges them once the server stored them", async () => {
    const pending = [entry(0), entry(1)];
    const control = fakeControl({}, pending);
    const h = (harness = await createHarness({ control: control.api }));
    await vi.waitFor(() => expect(frames(h, "audit_sync")).toHaveLength(1));
    const sync = frames(h, "audit_sync")[0];
    expect((sync.entries as unknown[]).length).toBe(2);
    h.emit({ type: "audit_sync_ack", id: "a1", requestId: sync.id, accepted: 2, lastSeq: 1 });
    await vi.waitFor(() => expect(control.api.auditAck).toHaveBeenCalledWith(1));
  });

  it("does not acknowledge a batch the server rejected", async () => {
    const control = fakeControl({}, [entry(0)]);
    const h = (harness = await createHarness({ control: control.api }));
    await vi.waitFor(() => expect(frames(h, "audit_sync")).toHaveLength(1));
    h.emit({
      type: "audit_sync_ack",
      id: "a1",
      requestId: "x",
      accepted: 0,
      lastSeq: -1,
      rejected: "nope",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(control.api.auditAck).not.toHaveBeenCalled();
  });
});
