import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "@/test/harness";
import { createUiStore } from "./uiStore";
import { createChatStore, selectActiveChat } from "./chatStore";
import { createCatalogStore } from "./catalogStore";
import { createConnectionStore } from "./connectionStore";
import { createMemoryStub } from "@/lib/memory";
import { DEFAULT_PREFS } from "@/lib/prefs";
import { createFakeBridge } from "@/test/fakeBridge";
import type { AssistantItem } from "./chatModel";

let harness: Harness | null = null;

async function setup(options = {}) {
  harness = await createHarness(options);
  return harness;
}

afterEach(() => {
  harness?.stop();
  harness = null;
});

function turn(h: Harness): AssistantItem {
  const items = selectActiveChat(h.chat()).items;
  return items[items.length - 1] as AssistantItem;
}

function type(h: Harness, text: string) {
  h.chat().setDraftText(text);
}

describe("sending and streaming", () => {
  it("sends a chat frame with the session and the chosen tier", async () => {
    const h = await setup();
    h.chat().setTier("deep");
    type(h, "  hello there  ");
    expect(h.chat().send()).toBe(true);
    await vi.waitFor(() => expect(h.lastChat()).toBeDefined());
    const frame = h.lastChat();
    expect(frame).toMatchObject({
      content: "hello there",
      sessionId: h.chat().activeId,
      tier: "deep",
      stream: true,
    });
    expect(frame.thinking).toBeUndefined();
    expect(h.chat().drafts[h.chat().activeId].text).toBe("");
    const items = selectActiveChat(h.chat()).items;
    expect(items.map((item) => item.kind)).toEqual(["user", "assistant"]);
    expect(turn(h).status).toBe("pending");
  });

  it("omits the tier when it is automatic and ignores empty drafts", async () => {
    const h = await setup();
    expect(h.chat().send()).toBe(false);
    type(h, "   ");
    expect(h.chat().send()).toBe(false);
    type(h, "hi");
    h.chat().send();
    await vi.waitFor(() => expect(h.lastChat()).toBeDefined());
    expect("tier" in h.lastChat()).toBe(false);
  });

  it("assembles a streamed reply with status, tokens and the final frame", async () => {
    const h = await setup();
    type(h, "hi");
    h.chat().send();
    const requestId = turn(h).requestId!;
    h.emit({
      type: "status",
      status: "thinking",
      requestId,
      tier: "fast",
      model: "fake/fake-fast",
    });
    h.emit({ type: "token", requestId, content: "Hel", kind: "assistant" });
    h.emit({ type: "token", requestId, content: "lo", kind: "assistant" });
    h.emit({
      type: "stream_end",
      requestId,
      fullResponse: "Hello",
      model: "fake/fake-fast",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    });
    const item = turn(h);
    expect(item.status).toBe("done");
    expect(item.tier).toBe("fast");
    expect(item.model).toBe("fake/fake-fast");
    expect(item.segments).toEqual([{ kind: "text", text: "Hello" }]);
  });

  it("shows the queued state from the status frame", async () => {
    const h = await setup();
    type(h, "hi");
    h.chat().send();
    const requestId = turn(h).requestId!;
    h.emit({
      type: "status",
      status: "thinking",
      requestId,
      detail: "Queued: waiting for 1 earlier message",
    });
    expect(turn(h).status).toBe("queued");
    h.emit({ type: "status", status: "generating", requestId });
    expect(turn(h).status).toBe("generating");
  });

  it("batches token appends until the scheduler fires", async () => {
    const fake = createFakeBridge({ stored: { url: "ws://nas/ws", hasKey: true } });
    const connection = createConnectionStore(fake.bridge);
    const ui = createUiStore({
      load: async () => DEFAULT_PREFS,
      save: async () => undefined,
    });
    const catalog = createCatalogStore(connection);
    let flush: (() => void) | null = null;
    let scheduled = 0;
    const chat = createChatStore({
      connection,
      catalog,
      ui,
      bridge: fake.bridge,
      memory: createMemoryStub(),
      schedule: (cb) => {
        scheduled += 1;
        flush = cb;
        return () => undefined;
      },
    });
    const stop = chat.getState().start();
    await connection.getState().boot();
    fake.open();
    await vi.waitFor(() => expect(connection.getState().phase).toBe("connected"));
    chat.getState().setDraftText("hi");
    chat.getState().send();
    const items = () => selectActiveChat(chat.getState()).items;
    const requestId = (items()[1] as AssistantItem).requestId!;
    let changes = 0;
    const off = chat.subscribe(() => (changes += 1));
    for (const content of ["a", "b", "c", "d"]) {
      fake.emit({
        kind: "text",
        data: JSON.stringify({ type: "token", id: content, requestId, content }),
      });
    }
    expect(changes).toBe(0);
    expect(scheduled).toBe(1);
    flush!();
    expect(changes).toBe(1);
    expect(((items()[1] as AssistantItem).segments[0] as { text: string }).text).toBe("abcd");
    fake.emit({
      kind: "text",
      data: JSON.stringify({ type: "token", id: "e", requestId, content: "e" }),
    });
    fake.emit({
      kind: "text",
      data: JSON.stringify({
        type: "stream_end",
        id: "z",
        requestId,
        fullResponse: "abcde",
        model: "m",
      }),
    });
    const last = items()[1] as AssistantItem;
    expect(last.status).toBe("done");
    expect(last.segments).toEqual([{ kind: "text", text: "abcde" }]);
    off();
    stop();
  });

  it("adds tool cards inline and keeps thinking separate", async () => {
    const h = await setup();
    type(h, "do it");
    h.chat().send();
    const requestId = turn(h).requestId!;
    h.emit({ type: "token", requestId, content: "hmm", kind: "thinking" });
    h.emit({
      type: "tool_call",
      requestId,
      tool: "browser_screenshot",
      callId: "c1",
      params: { url: "https://example.test" },
      approvalRequired: false,
    });
    h.emit({
      type: "tool_result",
      requestId,
      tool: "browser_screenshot",
      callId: "c1",
      success: true,
      data: { pageId: "p", ref: "abc", name: "s", mime: "image/jpeg", bytes: 3 },
    });
    const item = turn(h);
    expect(item.thinking).toBe("hmm");
    expect(item.tools.c1.imageRef).toBe("abc");
    expect(item.segments).toEqual([{ kind: "tool", callId: "c1" }]);
  });
});

describe("cancel, errors and retry", () => {
  it("cancels the running reply and tells the server", async () => {
    const h = await setup();
    type(h, "hi");
    h.chat().send();
    const requestId = turn(h).requestId!;
    h.emit({ type: "token", requestId, content: "part", kind: "assistant" });
    expect(h.chat().stopActive()).toBe(true);
    expect(turn(h).status).toBe("cancelled");
    expect(h.fake.sentFrames().at(-1)).toMatchObject({ type: "cancel", requestId });
    expect(h.chat().stopActive()).toBe(false);
  });

  it("shows an error with its request id and retries with a fresh request", async () => {
    const h = await setup();
    type(h, "look at this");
    h.chat().send();
    const first = turn(h).requestId!;
    h.emit({ type: "error", requestId: first, code: "STREAM_ERROR", message: "provider hiccup" });
    expect(turn(h).status).toBe("error");
    expect(turn(h).error?.requestId).toBe(first);
    expect(h.chat().retry(turn(h).key)).toBe(true);
    const items = selectActiveChat(h.chat()).items;
    expect(items).toHaveLength(2);
    const second = turn(h).requestId!;
    expect(second).not.toBe(first);
    expect(h.lastChat()).toMatchObject({ id: second, content: "look at this" });
  });

  it("ignores errors for requests it does not know", async () => {
    const h = await setup();
    h.emit({ type: "error", requestId: "unknown", code: "STREAM_ERROR", message: "x" });
    expect(selectActiveChat(h.chat()).items).toHaveLength(0);
  });

  it("marks the message failed when the socket refuses it", async () => {
    const h = await setup();
    type(h, "hi");
    const client = h.connection.getState().client!;
    vi.spyOn(client, "send").mockImplementation(() => {
      throw new Error("WebSocket is not open");
    });
    expect(h.chat().send()).toBe(false);
    const items = selectActiveChat(h.chat()).items;
    expect(items[0]).toMatchObject({ kind: "user", delivery: "failed" });
    expect(turn(h).error?.code).toBe("SEND_FAILED");
  });
});

describe("approvals", () => {
  async function pending(h: Harness) {
    type(h, "write a file");
    h.chat().send();
    const requestId = turn(h).requestId!;
    h.emit({
      type: "tool_call",
      requestId,
      tool: "write_file",
      callId: "c1",
      params: { path: "/tmp/a.txt" },
      approvalRequired: true,
    });
    return requestId;
  }

  it("queues the approval with a sixty second deadline", async () => {
    const h = await setup();
    const requestId = await pending(h);
    expect(h.chat().approvals).toEqual([
      expect.objectContaining({ requestId, callId: "c1", tool: "write_file" }),
    ]);
    const [approval] = h.chat().approvals;
    expect(approval.expiresAt - approval.receivedAt).toBe(60_000);
    expect(turn(h).tools.c1.status).toBe("awaiting-approval");
  });

  it("sends the decision and updates the card", async () => {
    const h = await setup();
    const requestId = await pending(h);
    h.chat().respondApproval("c1", "approve");
    expect(h.fake.sentFrames().at(-1)).toMatchObject({
      type: "tool_response",
      requestId,
      callId: "c1",
      action: "approve",
    });
    expect(h.chat().approvals).toHaveLength(0);
    expect(turn(h).tools.c1.status).toBe("running");
  });

  it("denies and records the denial", async () => {
    const h = await setup();
    await pending(h);
    h.chat().respondApproval("c1", "deny");
    expect(h.fake.sentFrames().at(-1)).toMatchObject({ action: "deny" });
    expect(turn(h).tools.c1.status).toBe("denied");
  });

  it("expires unanswered approvals after the timeout", async () => {
    const h = await setup();
    await pending(h);
    const [approval] = h.chat().approvals;
    h.chat().expireApprovals(approval.expiresAt - 1);
    expect(h.chat().approvals).toHaveLength(1);
    h.chat().expireApprovals(approval.expiresAt);
    expect(h.chat().approvals).toHaveLength(0);
    expect(turn(h).tools.c1.status).toBe("expired");
  });

  it("drops the approval when the server resolves the call or the reply ends", async () => {
    const h = await setup();
    const requestId = await pending(h);
    h.emit({
      type: "tool_result",
      requestId,
      tool: "write_file",
      callId: "c1",
      success: false,
      error: "Denied",
    });
    expect(h.chat().approvals).toHaveLength(0);
    h.emit({
      type: "tool_call",
      requestId,
      tool: "write_file",
      callId: "c2",
      params: {},
      approvalRequired: true,
    });
    h.emit({ type: "stream_end", requestId, fullResponse: "", model: "m" });
    expect(h.chat().approvals).toHaveLength(0);
  });
});

describe("offline behaviour", () => {
  it("refuses to send while disconnected and keeps the draft", async () => {
    const h = await setup();
    type(h, "typed while offline");
    h.fake.emitStatus({
      state: "reconnecting",
      attempt: 1,
      delayMs: 500,
      willReconnect: true,
      failure: "dropped",
    });
    await vi.waitFor(() => expect(h.chat().online).toBe(false));
    const before = h.fake.sent.length;
    expect(h.chat().send()).toBe(false);
    expect(h.fake.sent.length).toBe(before);
    expect(h.chat().drafts[h.chat().activeId].text).toBe("typed while offline");
    h.fake.open();
    await vi.waitFor(() => expect(h.chat().online).toBe(true));
    expect(h.chat().drafts[h.chat().activeId].text).toBe("typed while offline");
    expect(h.chat().send()).toBe(true);
  });

  it("fails a running reply and clears approvals when the link drops", async () => {
    const h = await setup();
    type(h, "go");
    h.chat().send();
    const requestId = turn(h).requestId!;
    h.emit({
      type: "tool_call",
      requestId,
      tool: "write_file",
      callId: "c1",
      params: {},
      approvalRequired: true,
    });
    h.fake.emitStatus({ state: "reconnecting", attempt: 1, delayMs: 500, willReconnect: true });
    await vi.waitFor(() => expect(h.chat().online).toBe(false));
    expect(turn(h).status).toBe("error");
    expect(turn(h).error?.code).toBe("CONNECTION_LOST");
    expect(h.chat().approvals).toHaveLength(0);
  });

  it("greets the server as a device when the link opens", async () => {
    const h = await setup();
    await vi.waitFor(() =>
      expect(h.fake.sentFrames().some((frame) => frame.type === "device_hello")).toBe(true),
    );
    const hello = h.fake.sentFrames().find((frame) => frame.type === "device_hello")!;
    expect(hello.deviceType).toBe("desktop");
    expect(hello.features).toContain("alerts");
    expect(await h.memory.get("deviceId")).toBe(hello.deviceId);
  });
});

describe("sessions and history", () => {
  function historyReplies(frame: Record<string, unknown>) {
    if (frame.type === "history_get") {
      const before = frame.before as string | undefined;
      const messages = before
        ? [{ seq: 1, role: "user", content: "older question", createdAt: 1 }]
        : [
            {
              seq: 2,
              role: "assistant",
              content: "older answer",
              createdAt: 2,
              model: "fake/fake-fast",
            },
            { seq: 3, role: "user", content: "latest question", createdAt: 3 },
          ];
      return [
        {
          type: "history_result",
          id: "h",
          requestId: frame.id,
          sessionId: frame.sessionId,
          messages,
          ...(before ? {} : { nextCursor: "2", model: "fake/text-only" }),
        },
      ];
    }
    return undefined;
  }

  it("loads history, remembers the session and pages older messages", async () => {
    const { defaultReplies } = await import("@/test/harness");
    const h = await setup({
      autoReply: (frame: Record<string, unknown>) => historyReplies(frame) ?? defaultReplies(frame),
    });
    await h.chat().openSession("s-old");
    expect(h.chat().activeId).toBe("s-old");
    expect(await h.memory.get("lastSession")).toBe("s-old");
    expect(selectActiveChat(h.chat()).items.map((item) => item.kind)).toEqual([
      "assistant",
      "user",
    ]);
    expect(h.chat().modelBySession["s-old"]).toBe("fake/text-only");
    expect(selectActiveChat(h.chat()).nextCursor).toBe("2");
    await h.chat().loadOlder();
    expect(selectActiveChat(h.chat()).items.map((item) => item.kind)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
    expect(selectActiveChat(h.chat()).nextCursor).toBeNull();
    const asked = h.fake.sentFrames().filter((frame) => frame.type === "history_get");
    expect(asked[1].before).toBe("2");
  });

  it("starts a new chat and forgets the saved session", async () => {
    const h = await setup({ memory: { lastSession: "gone" } });
    h.chat().newChat();
    expect(await h.memory.get("lastSession")).toBeNull();
    expect(selectActiveChat(h.chat()).items).toHaveLength(0);
  });

  it("falls back to a new chat when the saved session no longer exists", async () => {
    const { defaultReplies } = await import("@/test/harness");
    const h = await setup({
      autoReply: (frame: Record<string, unknown>) =>
        frame.type === "history_get"
          ? [
              {
                type: "error",
                id: "e",
                requestId: frame.id,
                code: "CONVERSATION_NOT_FOUND",
                message: "No session",
              },
            ]
          : defaultReplies(frame),
    });
    const before = h.chat().activeId;
    await h.chat().openSession("deleted-elsewhere");
    expect(h.chat().activeId).not.toBe("deleted-elsewhere");
    expect(h.chat().activeId).not.toBe(before);
  });

  it("opens a fresh chat when the open session is deleted elsewhere", async () => {
    const h = await setup();
    const id = h.chat().activeId;
    h.emit({ type: "session_deleted", sessionId: id });
    expect(h.chat().activeId).not.toBe(id);
    expect(h.chat().chats[id]).toBeUndefined();
  });
});

describe("models, tiers and attachments", () => {
  function pngFile(name = "pic.png") {
    const bytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    return new File([bytes], name, { type: "image/png" });
  }

  it("selects a model for the session through model_select", async () => {
    const h = await setup();
    expect(await h.chat().selectModel("fake/thinker")).toBe(true);
    expect(h.fake.sentFrames().at(-1)).toMatchObject({
      type: "model_select",
      sessionId: h.chat().activeId,
      model: "fake/thinker",
    });
    expect(h.chat().modelBySession[h.chat().activeId]).toBe("fake/thinker");
  });

  it("uploads attachments natively and sends their refs", async () => {
    const h = await setup();
    await h.chat().addFiles([pngFile()]);
    const draft = h.chat().drafts[h.chat().activeId];
    expect(draft.attachments[0]).toMatchObject({ status: "ready", ref: "ref-1", kind: "image" });
    expect(h.fake.uploads).toEqual([{ name: "pic.png", mime: "image/png", size: 11 }]);
    expect(h.chat().send()).toBe(true);
    expect(h.lastChat().attachments).toEqual([
      { name: "pic.png", mime: "image/png", ref: "ref-1" },
    ]);
    expect(h.lastChat().content).toBe("");
  });

  it("blocks a send while an upload is running and reports a failed one", async () => {
    const h = await setup({
      uploadError: { code: "ATTACHMENT_TOO_LARGE", message: "over the limit" },
    });
    await h.chat().addFiles([pngFile()]);
    const [entry] = h.chat().drafts[h.chat().activeId].attachments;
    expect(entry.status).toBe("error");
    expect(entry.error).toMatch(/Attachment too large|over the limit/i);
    expect(h.chat().send()).toBe(false);
  });

  it("rejects oversized and unsupported files before uploading", async () => {
    const h = await setup();
    await h.chat().addFiles([new File([new Uint8Array(1)], "a.pdf", { type: "application/pdf" })]);
    expect(h.chat().drafts[h.chat().activeId].notice?.code).toBe("ATTACHMENT_UNSUPPORTED");
    expect(h.fake.uploads).toHaveLength(0);
  });

  it("refuses images for a model without vision and allows them after switching", async () => {
    const h = await setup();
    await h.chat().selectModel("fake/text-only");
    await h.chat().addFiles([pngFile()]);
    expect(h.chat().sendBlock()?.code).toBe("MODEL_NO_VISION");
    expect(h.chat().send()).toBe(false);
    expect(h.chat().drafts[h.chat().activeId].notice?.code).toBe("MODEL_NO_VISION");
    await h.chat().selectModel("fake/fake-fast");
    expect(h.chat().sendBlock()).toBeNull();
    expect(h.chat().send()).toBe(true);
  });

  it("sends the thinking flag only for models that reason", async () => {
    const h = await setup();
    h.chat().setThinking(true);
    type(h, "plain");
    h.chat().send();
    expect(h.lastChat().thinking).toBeUndefined();
    await h.chat().selectModel("fake/thinker");
    type(h, "deep");
    h.chat().send();
    expect(h.lastChat().thinking).toBe(true);
  });
});

describe("proactive streams", () => {
  it("shows a live proactive stream only in the Jarvis session", async () => {
    const h = await setup();
    h.emit({ type: "token", requestId: "p1", content: "ignored", proactive: true });
    expect(selectActiveChat(h.chat()).items).toHaveLength(0);
    h.chat().newChat();
    await h
      .chat()
      .openSession("jarvis-proactive")
      .catch(() => undefined);
    h.emit({ type: "token", requestId: "p2", content: "Reminder", proactive: true });
    h.emit({
      type: "stream_end",
      requestId: "p2",
      fullResponse: "Reminder",
      model: "m",
      proactive: true,
    });
    const item = selectActiveChat(h.chat()).items.at(-1) as AssistantItem;
    expect(item.proactive).toBe(true);
    expect(item.status).toBe("done");
  });
});
