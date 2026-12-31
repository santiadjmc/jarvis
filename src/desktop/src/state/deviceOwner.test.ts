import { afterEach, describe, expect, it, vi } from "vitest";
import type { PcApprovalRelay, PcNotificationAction, PcOutcome } from "@/lib/pc";
import { createMemoryStub } from "@/lib/memory";
import { DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import { immediateSchedule } from "@/lib/scheduler";
import { CONNECTED_FRAME, createFakeBridge, status } from "@/test/fakeBridge";
import { defaultReplies, recordingNotifier } from "@/test/harness";
import { APPROVAL_TIMEOUT_MS } from "./chatStore";
import { createConnectionStore } from "./connectionStore";
import { createStores } from "./createStores";
import { createUiStore } from "./uiStore";

const stops: Array<() => void> = [];

afterEach(() => {
  while (stops.length > 0) stops.pop()?.();
});

async function setup(execute: () => Promise<PcOutcome> = async () => ({ success: true })) {
  const run = vi.fn(execute);
  const relayHandlers: Array<(relay: PcApprovalRelay) => void> = [];
  const actionHandlers: Array<(action: PcNotificationAction) => void> = [];
  const fake = createFakeBridge({
    stored: { url: "ws://nas:3000/ws", hasKey: true },
    autoReply: defaultReplies,
    pc: {
      capabilities: async () => ["pc:launch"],
      execute: run,
      relayApproval: async (relay) => {
        for (const handler of relayHandlers) handler(relay);
      },
      onNotificationAction: async (handler) => {
        actionHandlers.push(handler);
        return () => {
          actionHandlers.splice(actionHandlers.indexOf(handler), 1);
        };
      },
      onApprovalRelay: async (handler) => {
        relayHandlers.push(handler);
        return () => {
          relayHandlers.splice(relayHandlers.indexOf(handler), 1);
        };
      },
    },
  });
  const storage: PrefsStorage = { load: async () => DEFAULT_PREFS, save: async () => undefined };
  let counter = 0;
  const build = (role: "main" | "overlay") => {
    const connection = createConnectionStore(fake.bridge);
    const stores = createStores(
      connection,
      createUiStore(storage),
      fake.bridge,
      createMemoryStub(),
      { schedule: immediateSchedule, uuid: () => `id-${role}-${++counter}` },
      recordingNotifier().notifier,
      role,
    );
    return { connection, stores };
  };
  const main = build("main");
  const overlay = build("overlay");
  stops.push(main.stores.startAll(), overlay.stores.startOverlay());
  await main.connection.getState().boot();
  await overlay.connection.getState().boot();
  fake.handlers.forEach((handler) => handler({ kind: "status", ...status({ state: "open" }) }));
  fake.handlers.forEach((handler) => handler({ kind: "text", data: CONNECTED_FRAME }));
  await vi.waitFor(() => {
    expect(main.connection.getState().phase).toBe("connected");
    expect(overlay.connection.getState().phase).toBe("connected");
  });
  const broadcast = (frame: Record<string, unknown>) =>
    fake.handlers.forEach((handler) =>
      handler({ kind: "text", data: JSON.stringify({ id: "f", ...frame }) }),
    );
  const frames = (type: string) => fake.sentFrames().filter((frame) => frame.type === type);
  const dispatch = () => {
    main.stores.chat.getState().setDraftText("open the calculator");
    main.stores.chat.getState().send();
    const items = main.stores.chat.getState().chats[main.stores.chat.getState().activeId].items;
    const requestId = (items[items.length - 1] as { requestId: string }).requestId;
    broadcast({
      type: "tool_call",
      requestId,
      tool: "pc_launch",
      callId: "c1",
      params: { app: "calculator" },
      approvalRequired: true,
      executor: "device",
    });
    return requestId;
  };
  const answer = (action: PcNotificationAction) => {
    for (const handler of [...actionHandlers]) handler(action);
  };
  return { main, overlay, run, frames, dispatch, answer };
}

describe("device call ownership across windows", () => {
  it("registers the device once, from the main window", async () => {
    const { frames } = await setup();
    await vi.waitFor(() => expect(frames("device_hello")).toHaveLength(1));
  });

  it("reports the button chosen on a desktop notification once, from the owner", async () => {
    const { frames, answer } = await setup();
    await vi.waitFor(() => expect(frames("device_hello")).toHaveLength(1));
    answer({ ref: "n1", event: "invoked", action: "do", title: "Disk is full" });
    await vi.waitFor(() => expect(frames("notification_action")).toHaveLength(1));
    expect(frames("notification_action")[0]).toMatchObject({
      ref: "n1",
      event: "invoked",
      action: "do",
      title: "Disk is full",
    });
  });

  it("approving in the main window runs the tool once and sends one result", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { main, overlay, run, frames, dispatch } = await setup();
      dispatch();
      expect(main.stores.chat.getState().approvals).toHaveLength(1);
      expect(overlay.stores.chat.getState().approvals).toHaveLength(1);
      main.stores.chat.getState().respondApproval("c1", "approve");
      await vi.waitFor(() => expect(frames("tool_execute_result")).toHaveLength(1));
      vi.setSystemTime(Date.now() + APPROVAL_TIMEOUT_MS + 1_000);
      main.stores.chat.getState().expireApprovals();
      overlay.stores.chat.getState().expireApprovals();
      expect(run).toHaveBeenCalledTimes(1);
      expect(frames("tool_execute_result")).toHaveLength(1);
      expect(frames("tool_execute_result")[0]).toMatchObject({ callId: "c1", success: true });
      expect(frames("tool_response")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("approving in the overlay reaches the owner and sends one result", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { main, overlay, run, frames, dispatch } = await setup();
      dispatch();
      overlay.stores.chat.getState().respondApproval("c1", "approve");
      await vi.waitFor(() => expect(frames("tool_execute_result")).toHaveLength(1));
      expect(overlay.stores.chat.getState().approvals).toHaveLength(0);
      expect(main.stores.chat.getState().approvals).toHaveLength(0);
      vi.setSystemTime(Date.now() + APPROVAL_TIMEOUT_MS + 1_000);
      overlay.stores.chat.getState().expireApprovals();
      main.stores.chat.getState().expireApprovals();
      expect(run).toHaveBeenCalledTimes(1);
      expect(frames("tool_execute_result")).toHaveLength(1);
      expect(frames("tool_execute_result")[0]).toMatchObject({ callId: "c1", success: true });
      expect(frames("tool_response")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("denying in the overlay sends one denial from the owner", async () => {
    const { overlay, run, frames, dispatch } = await setup();
    dispatch();
    overlay.stores.chat.getState().respondApproval("c1", "deny");
    await vi.waitFor(() => expect(frames("tool_execute_result")).toHaveLength(1));
    expect(run).not.toHaveBeenCalled();
    expect(frames("tool_execute_result")[0]).toMatchObject({
      callId: "c1",
      success: false,
      error: "Denied by the user",
    });
  });

  it("only the owner reports an expired approval, once", async () => {
    const { main, overlay, run, frames, dispatch } = await setup();
    dispatch();
    const at = main.stores.chat.getState().approvals[0].expiresAt + 1;
    overlay.stores.chat.getState().expireApprovals(at);
    main.stores.chat.getState().expireApprovals(at);
    expect(run).not.toHaveBeenCalled();
    expect(frames("tool_execute_result")).toHaveLength(1);
    expect(frames("tool_execute_result")[0]).toMatchObject({
      callId: "c1",
      success: false,
      error: "Approval expired: nobody approved this request in time",
    });
  });
});
