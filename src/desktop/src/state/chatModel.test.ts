import { describe, expect, it } from "vitest";
import {
  applyCancel,
  applyDisconnect,
  applyError,
  applyStatus,
  applyStreamEnd,
  applyToken,
  applyToolCall,
  applyToolResult,
  assistantText,
  historyToItems,
  mergeOlder,
  mergeTail,
  newAssistant,
  previewResult,
  splitTextAttachments,
  summariseArgs,
  type AssistantItem,
  type ChatItem,
} from "./chatModel";

const base = () => newAssistant("r1", 1000);

function status(over: Record<string, unknown>) {
  return { type: "status", id: "s", status: "thinking", requestId: "r1", ...over } as never;
}

describe("stream assembly", () => {
  it("builds the reply from tokens and settles on stream_end", () => {
    let item = base();
    item = applyStatus(item, status({ tier: "deep", model: "fake/thinker" }));
    expect(item.tier).toBe("deep");
    expect(item.model).toBe("fake/thinker");
    item = applyToken(item, "assistant", "Hel");
    item = applyToken(item, "assistant", "lo");
    expect(item.status).toBe("generating");
    expect(assistantText(item)).toBe("Hello");
    item = applyStreamEnd(item, {
      type: "stream_end",
      id: "e",
      requestId: "r1",
      fullResponse: "Hello",
      model: "fake/thinker",
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    });
    expect(item.status).toBe("done");
    expect(item.segments).toHaveLength(1);
    expect(item.usage?.totalTokens).toBe(3);
  });

  it("falls back to the final response when nothing streamed", () => {
    const item = applyStreamEnd(base(), {
      type: "stream_end",
      id: "e",
      requestId: "r1",
      fullResponse: "All at once",
      model: "m",
    });
    expect(assistantText(item)).toBe("All at once");
  });

  it("keeps thinking tokens apart from the answer", () => {
    let item = applyToken(base(), "thinking", "let me ");
    item = applyToken(item, "thinking", "think");
    expect(item.status).toBe("reasoning");
    expect(item.thinking).toBe("let me think");
    item = applyToken(item, "assistant", "Done");
    expect(item.thinking).toBe("let me think");
    expect(assistantText(item)).toBe("Done");
    expect(item.status).toBe("reasoning");
  });

  it("marks the queued state and leaves it when the turn starts", () => {
    let item = applyStatus(base(), status({ detail: "Queued: waiting for the previous reply" }));
    expect(item.status).toBe("queued");
    item = applyStatus(item, status({ status: "generating" }));
    expect(item.status).toBe("generating");
  });

  it("treats a cancelled-before-start status as cancelled", () => {
    const item = applyStatus(
      base(),
      status({ status: "idle", detail: "Cancelled before it started" }),
    );
    expect(item.status).toBe("cancelled");
  });
});

describe("tool cards", () => {
  const call = {
    type: "tool_call",
    id: "t",
    requestId: "r1",
    tool: "write_file",
    callId: "c1",
    params: { path: "/tmp/a.txt", content: "x" },
    approvalRequired: true,
  } as never;

  it("tracks a call from approval to result in order with the text", () => {
    let item = applyToken(base(), "assistant", "Checking. ");
    item = applyToolCall(item, call);
    expect(item.tools.c1.status).toBe("awaiting-approval");
    expect(item.segments.map((segment) => segment.kind)).toEqual(["text", "tool"]);
    item = applyToolResult(item, {
      type: "tool_result",
      id: "x",
      requestId: "r1",
      tool: "write_file",
      callId: "c1",
      success: true,
      data: { bytes: 8 },
    });
    expect(item.tools.c1.status).toBe("success");
    expect(item.tools.c1.params).toEqual({ path: "/tmp/a.txt", content: "x" });
    item = applyToken(item, "assistant", "Done.");
    expect(item.segments.map((segment) => segment.kind)).toEqual(["text", "tool", "text"]);
  });

  it("recognises a screenshot result", () => {
    const item = applyToolResult(
      applyToolCall(base(), { ...(call as object), approvalRequired: false } as never),
      {
        type: "tool_result",
        id: "x",
        requestId: "r1",
        tool: "browser_screenshot",
        callId: "c1",
        success: true,
        data: { pageId: "p", ref: "abc", name: "shot", mime: "image/jpeg", bytes: 10 },
      },
    );
    expect(item.tools.c1.imageRef).toBe("abc");
    expect(item.tools.c1.imageMime).toBe("image/jpeg");
  });

  it("reports a denial separately from a failure", () => {
    const denied = applyToolResult(applyToolCall(base(), call), {
      type: "tool_result",
      id: "x",
      requestId: "r1",
      tool: "write_file",
      callId: "c1",
      success: false,
      error: "Denied by the user",
    });
    expect(denied.tools.c1.status).toBe("denied");
    const failed = applyToolResult(applyToolCall(base(), call), {
      type: "tool_result",
      id: "x",
      requestId: "r1",
      tool: "write_file",
      callId: "c1",
      success: false,
      error: "ENOENT",
    });
    expect(failed.tools.c1.status).toBe("error");
  });

  it("summarises arguments and results compactly", () => {
    expect(summariseArgs({ path: "/a b", n: 3, skip: null })).toBe("path: /a b, n: 3");
    expect(summariseArgs({ text: "x".repeat(200) }).length).toBe(96);
    expect(previewResult({ result: { a: 1 } })).toBe('{"a":1}');
    expect(previewResult({ error: "boom" })).toBe("boom");
  });
});

describe("cancel, errors and disconnects", () => {
  it("cancels an active turn and ignores later tokens", () => {
    let item = applyToken(base(), "assistant", "Par");
    item = applyCancel(item);
    expect(item.status).toBe("cancelled");
    item = applyToken(item, "assistant", "tial");
    expect(assistantText(item)).toBe("Par");
    const ended = applyStreamEnd(item, {
      type: "stream_end",
      id: "e",
      requestId: "r1",
      fullResponse: "Par",
      model: "m",
    });
    expect(ended.status).toBe("cancelled");
  });

  it("does not touch a finished turn when cancelling", () => {
    const done: AssistantItem = { ...base(), status: "done" };
    expect(applyCancel(done)).toBe(done);
  });

  it("keeps the request id on an error and offers a retry", () => {
    const item = applyError(base(), {
      code: "MODEL_NO_VISION",
      message: "no vision",
      requestId: "r1",
    });
    expect(item.status).toBe("error");
    expect(item.error?.requestId).toBe("r1");
    expect(item.error?.title).toMatch(/cannot read images/);
    expect(item.error?.retryable).toBe(false);
    const stream = applyError(base(), { code: "STREAM_ERROR", message: "x", requestId: "r1" });
    expect(stream.error?.retryable).toBe(true);
  });

  it("surfaces unknown codes verbatim", () => {
    const item = applyError(base(), { code: "WHAT", message: "odd", requestId: "r1" });
    expect(item.error?.message).toBe("odd");
  });

  it("fails running tools when the connection drops", () => {
    let item = applyToolCall(base(), {
      type: "tool_call",
      id: "t",
      requestId: "r1",
      tool: "x",
      callId: "c",
      params: {},
      approvalRequired: false,
    });
    item = applyDisconnect(item);
    expect(item.status).toBe("error");
    expect(item.error?.code).toBe("CONNECTION_LOST");
    expect(item.tools.c.status).toBe("error");
  });
});

describe("history", () => {
  const messages = [
    { seq: 1, role: "user", content: "show me the page", createdAt: 1 },
    {
      seq: 2,
      role: "assistant",
      content: "",
      createdAt: 2,
      model: "fake/fake-fast",
      toolCalls: [{ id: "c1", name: "browser_screenshot", arguments: { url: "https://x.test" } }],
    },
    {
      seq: 3,
      role: "tool",
      content: "captured",
      createdAt: 3,
      toolName: "browser_screenshot",
      toolCallId: "c1",
      images: [{ ref: "img1", name: "shot", mime: "image/jpeg" }],
    },
    { seq: 4, role: "assistant", content: "Here it is.", createdAt: 4, model: "fake/fake-fast" },
    {
      seq: 5,
      role: "user",
      content: 'look\n\n<attachment name="notes.txt">\nhello\n</attachment>',
      createdAt: 5,
      images: [{ ref: "pic", name: "pic.png", mime: "image/png" }],
    },
  ] as never;

  it("folds one turn of assistant and tool messages into a single item", () => {
    const items = historyToItems(messages);
    expect(items.map((item) => item.kind)).toEqual(["user", "assistant", "user"]);
    const reply = items[1] as AssistantItem;
    expect(reply.segments.map((segment) => segment.kind)).toEqual(["tool", "text"]);
    expect(reply.tools.c1.imageRef).toBe("img1");
    expect(reply.tools.c1.params).toEqual({ url: "https://x.test" });
    expect(reply.model).toBe("fake/fake-fast");
  });

  it("keeps user images and splits inlined text attachments", () => {
    const user = historyToItems(messages)[2];
    if (user.kind !== "user") throw new Error("expected a user item");
    expect(user.content).toBe("look");
    expect(user.attachments.map((entry) => [entry.name, entry.kind])).toEqual([
      ["pic.png", "image"],
      ["notes.txt", "text"],
    ]);
  });

  it("splits attachment blocks out of text", () => {
    const { text, files } = splitTextAttachments(
      'a\n\n<attachment name="x.md">\nbody\n</attachment>',
    );
    expect(text).toBe("a");
    expect(files).toEqual([{ name: "x.md", bytes: 4 }]);
  });

  it("drops a duplicated user message when merging a live tail", () => {
    const history = historyToItems(messages).slice(0, 2);
    const live: ChatItem[] = [
      {
        kind: "user",
        key: "u-1",
        content: "show me the page",
        attachments: [],
        createdAt: 9,
        delivery: "sent",
      },
      { ...newAssistant("r9", 9), status: "generating" },
    ];
    const merged = mergeTail(history, live);
    expect(merged.filter((item) => item.kind === "user")).toHaveLength(1);
    expect(merged[merged.length - 1].key).toBe("r9");
  });

  it("prepends an older page and joins a turn split across pages", () => {
    const all = historyToItems(messages);
    const newer = historyToItems((messages as unknown[]).slice(2, 5) as never);
    const older = historyToItems((messages as unknown[]).slice(0, 2) as never);
    expect(newer[0].kind).toBe("assistant");
    const merged = mergeOlder(older, newer);
    expect(merged.map((item) => item.kind)).toEqual(all.map((item) => item.kind));
    const joined = merged[1] as AssistantItem;
    expect(joined.segments.map((segment) => segment.kind)).toEqual(["tool", "text"]);
  });
});
