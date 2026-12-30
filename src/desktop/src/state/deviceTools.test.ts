import { afterEach, describe, expect, it, vi } from "vitest";
import type { PcCallMeta, PcOutcome } from "@/lib/pc";
import { APPROVAL_TIMEOUT_MS } from "@/state/chatStore";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

type Execute = (
  callId: string,
  tool: string,
  params: Record<string, unknown>,
  meta?: PcCallMeta,
) => Promise<PcOutcome>;

async function setup(execute: Execute = async () => ({ success: true, data: { ok: true } })) {
  const run = vi.fn(execute);
  harness = await createHarness({
    pc: { capabilities: async () => ["pc:media", "pc:volume"], execute: run },
  });
  return { h: harness, run };
}

function resultFrames(h: Harness) {
  return h.fake.sentFrames().filter((frame) => frame.type === "tool_execute_result");
}

function call(h: Harness, overrides: Record<string, unknown> = {}) {
  h.chat().setDraftText("pause the music");
  h.chat().send();
  const items = h.active().items;
  const requestId = (items[items.length - 1] as { requestId: string }).requestId;
  h.emit({
    type: "tool_call",
    requestId,
    tool: "pc_media",
    callId: "c1",
    params: { action: "pause" },
    approvalRequired: false,
    executor: "device",
    ...overrides,
  });
  return requestId;
}

describe("computer control calls", () => {
  it("tells the server which computer tools it can run", async () => {
    const { h } = await setup();
    await vi.waitFor(() =>
      expect(h.fake.sentFrames().some((frame) => frame.type === "device_hello")).toBe(true),
    );
    const hello = h.fake.sentFrames().find((frame) => frame.type === "device_hello")!;
    expect(hello.capabilities).toEqual(["pc:media", "pc:volume"]);
  });

  it("hands the control session and risk tier to the desktop with the call", async () => {
    const { h, run } = await setup();
    call(h, { sessionId: "s1", risk: "R2" });
    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(run).toHaveBeenCalledWith(
      "c1",
      "pc_media",
      { action: "pause" },
      { sessionId: "s1", risk: "R2" },
    );
  });

  it("tells the desktop which device id it is audited under", async () => {
    const setDevice = vi.fn(async () => undefined);
    harness = await createHarness({
      pc: { capabilities: async () => ["pc:media"] },
      control: { setDevice },
    });
    await vi.waitFor(() => expect(setDevice).toHaveBeenCalledTimes(1));
    const hello = harness.fake.sentFrames().find((frame) => frame.type === "device_hello")!;
    expect(setDevice).toHaveBeenCalledWith(hello.deviceId);
  });

  it("runs a call that needs no approval and reports the result", async () => {
    const { h, run } = await setup();
    const requestId = call(h);
    await vi.waitFor(() => expect(resultFrames(h)).toHaveLength(1));
    expect(run).toHaveBeenCalledWith("c1", "pc_media", { action: "pause" }, {});
    expect(resultFrames(h)[0]).toMatchObject({
      requestId,
      callId: "c1",
      success: true,
      data: { ok: true },
    });
    expect(h.chat().approvals).toHaveLength(0);
  });

  it("holds an approval call until the user approves", async () => {
    const { h, run } = await setup();
    const requestId = call(h, { tool: "pc_lock_screen", params: {}, approvalRequired: true });
    expect(h.chat().approvals).toEqual([
      expect.objectContaining({ requestId, callId: "c1", tool: "pc_lock_screen" }),
    ]);
    expect(run).not.toHaveBeenCalled();
    h.chat().respondApproval("c1", "approve");
    await vi.waitFor(() => expect(resultFrames(h)).toHaveLength(1));
    expect(run).toHaveBeenCalledWith("c1", "pc_lock_screen", {}, {});
    expect(h.fake.sentFrames().some((frame) => frame.type === "tool_response")).toBe(false);
    expect(h.chat().approvals).toHaveLength(0);
  });

  it("answers a denial with a failed result and never runs the tool", async () => {
    const { h, run } = await setup();
    call(h, { tool: "pc_windows", approvalRequired: true });
    h.chat().respondApproval("c1", "deny");
    expect(run).not.toHaveBeenCalled();
    expect(resultFrames(h)).toHaveLength(1);
    expect(resultFrames(h)[0]).toMatchObject({
      callId: "c1",
      success: false,
      error: "Denied by the user",
    });
  });

  it("tells the server when an approval expires and never runs the tool", async () => {
    const { h, run } = await setup();
    const requestId = call(h, { tool: "pc_windows", approvalRequired: true });
    const approval = h.chat().approvals[0];
    h.chat().expireApprovals(approval.expiresAt - 1);
    expect(resultFrames(h)).toHaveLength(0);
    h.chat().expireApprovals(approval.expiresAt);
    expect(run).not.toHaveBeenCalled();
    expect(resultFrames(h)).toHaveLength(1);
    expect(resultFrames(h)[0]).toMatchObject({
      requestId,
      callId: "c1",
      success: false,
      error: "Approval expired: nobody approved this request in time",
    });
    h.chat().respondApproval("c1", "approve");
    expect(run).not.toHaveBeenCalled();
    expect(resultFrames(h)).toHaveLength(1);
  });

  it("sends only the real result for an approved call after the approval window passes", async () => {
    vi.useFakeTimers();
    try {
      const { h, run } = await setup();
      const requestId = call(h, {
        tool: "pc_launch",
        params: { app: "calculator" },
        approvalRequired: true,
      });
      const approval = h.chat().approvals[0];
      vi.setSystemTime(approval.receivedAt + 30_000);
      h.chat().respondApproval("c1", "approve");
      expect(h.chat().approvals).toHaveLength(0);
      await vi.waitFor(() => expect(resultFrames(h)).toHaveLength(1));
      vi.advanceTimersByTime(APPROVAL_TIMEOUT_MS + 5_000);
      h.chat().expireApprovals(approval.expiresAt + 5_000);
      expect(run).toHaveBeenCalledTimes(1);
      expect(resultFrames(h)).toHaveLength(1);
      expect(resultFrames(h)[0]).toMatchObject({ requestId, callId: "c1", success: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a repeated call frame for an approved call", async () => {
    const { h, run } = await setup();
    const requestId = call(h, { tool: "pc_launch", approvalRequired: true });
    const approval = h.chat().approvals[0];
    h.chat().respondApproval("c1", "approve");
    await vi.waitFor(() => expect(resultFrames(h)).toHaveLength(1));
    h.emit({
      type: "tool_call",
      requestId,
      tool: "pc_launch",
      callId: "c1",
      params: { action: "pause" },
      approvalRequired: true,
      executor: "device",
    });
    expect(h.chat().approvals).toHaveLength(0);
    h.chat().expireApprovals(approval.expiresAt + 1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(resultFrames(h)).toHaveLength(1);
    expect(resultFrames(h)[0]).toMatchObject({ success: true });
  });

  it("sends the error when the action fails", async () => {
    const { h } = await setup(async () => ({
      success: false,
      error: "No media player is running.",
    }));
    call(h);
    await vi.waitFor(() => expect(resultFrames(h)).toHaveLength(1));
    expect(resultFrames(h)[0]).toMatchObject({
      success: false,
      error: "No media player is running.",
    });
  });

  it("runs calls that started on another device and asks for approval when needed", async () => {
    const { h, run } = await setup();
    h.emit({
      type: "tool_call",
      requestId: "remote-1",
      tool: "pc_volume",
      callId: "r1",
      params: { action: "get" },
      approvalRequired: false,
      executor: "device",
    });
    await vi.waitFor(() => expect(resultFrames(h)).toHaveLength(1));
    expect(run).toHaveBeenCalledWith("r1", "pc_volume", { action: "get" }, {});

    h.emit({
      type: "tool_call",
      requestId: "remote-2",
      tool: "pc_launch",
      callId: "r2",
      params: { app: "firefox" },
      approvalRequired: true,
      executor: "device",
    });
    expect(h.chat().approvals).toEqual([
      expect.objectContaining({ requestId: "remote-2", callId: "r2", sessionId: "" }),
    ]);
    h.emit({
      type: "tool_result",
      requestId: "remote-2",
      tool: "pc_launch",
      callId: "r2",
      success: false,
      error: "timed out",
    });
    expect(h.chat().approvals).toHaveLength(0);
  });

  it("ignores server tool calls it does not own", async () => {
    const { h, run } = await setup();
    h.emit({
      type: "tool_call",
      requestId: "other",
      tool: "read_file",
      callId: "s1",
      params: {},
      approvalRequired: true,
    });
    expect(h.chat().approvals).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();
  });
});
