import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatScreen } from "@/screens/ChatScreen";
import { StoresProvider } from "@/state/StoresProvider";
import { createHarness, defaultReplies, type Harness } from "@/test/harness";
import { selectActiveChat } from "@/state/chatStore";
import type { AssistantItem } from "@/state/chatModel";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

async function mount(options = {}) {
  const h = (harness = await createHarness(options));
  render(
    <StoresProvider stores={h.stores}>
      <ChatScreen />
    </StoresProvider>,
  );
  return h;
}

function lastTurn(h: Harness): AssistantItem {
  const items = selectActiveChat(h.chat()).items;
  return items[items.length - 1] as AssistantItem;
}

async function say(h: Harness, text: string) {
  const box = await screen.findByLabelText("Message");
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(h.lastChat()).toBeDefined());
}

describe("composer", () => {
  it("sends on Enter and keeps a newline on Shift+Enter", async () => {
    const h = await mount();
    const box = await screen.findByLabelText("Message");
    fireEvent.change(box, { target: { value: "line one" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(h.fake.sentFrames().some((frame) => frame.type === "chat")).toBe(false);
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(h.lastChat()).toMatchObject({ content: "line one" }));
    expect(await screen.findByTestId("user-message")).toHaveTextContent("line one");
  });

  it("does not send an empty message", async () => {
    const h = await mount();
    const box = await screen.findByLabelText("Message");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(h.fake.sentFrames().some((frame) => frame.type === "chat")).toBe(false);
    expect(screen.getByRole("button", { name: /Send/ })).toBeDisabled();
  });

  it("is disabled with a clear state while offline and keeps what was typed", async () => {
    const h = await mount();
    const box = await screen.findByLabelText("Message");
    fireEvent.change(box, { target: { value: "unsent thought" } });
    act(() =>
      h.fake.emitStatus({ state: "reconnecting", attempt: 1, delayMs: 500, willReconnect: true }),
    );
    expect(await screen.findByText(/Offline\. Reconnecting now/)).toBeInTheDocument();
    expect(screen.getByLabelText("Message")).toBeDisabled();
    expect(screen.getByLabelText("Message")).toHaveValue("unsent thought");
    expect(screen.getByRole("button", { name: /Send/ })).toBeDisabled();
    act(() => h.fake.open());
    await waitFor(() => expect(screen.getByLabelText("Message")).not.toBeDisabled());
    expect(screen.getByLabelText("Message")).toHaveValue("unsent thought");
  });

  it("attaches pasted and dropped files with previews and uploads them natively", async () => {
    const h = await mount();
    const box = await screen.findByLabelText("Message");
    const png = new File(
      [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9])],
      "paste.png",
      {
        type: "image/png",
      },
    );
    fireEvent.paste(box, { clipboardData: { files: [png], types: ["Files"] } });
    expect(await screen.findByAltText("paste.png")).toBeInTheDocument();
    await waitFor(() => expect(h.fake.uploads).toHaveLength(1));
    const note = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.drop(screen.getByTestId("composer"), {
      dataTransfer: { files: [note], types: ["Files"] },
    });
    await waitFor(() => expect(h.fake.uploads).toHaveLength(2));
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
    expect(screen.queryByText("notes.txt")).not.toBeInTheDocument();
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(h.lastChat().attachments).toHaveLength(1));
  });

  it("explains why an unsupported file was refused", async () => {
    await mount();
    await screen.findByLabelText("Message");
    const pdf = new File(["x"], "doc.pdf", { type: "application/pdf" });
    fireEvent.drop(screen.getByTestId("composer"), {
      dataTransfer: { files: [pdf], types: ["Files"] },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(/doc\.pdf" cannot be attached/);
  });

  it("greys out models without vision when images are attached", async () => {
    const h = await mount();
    await screen.findByLabelText("Message");
    const png = new File(
      [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9])],
      "a.png",
      {
        type: "image/png",
      },
    );
    await act(async () => {
      await h.chat().addFiles([png]);
    });
    fireEvent.click(screen.getByRole("button", { name: /Default/ }));
    const textOnly = await screen.findByRole("menuitemradio", { name: /Text Only/ });
    expect(textOnly).toBeDisabled();
    expect(screen.getByRole("menuitemradio", { name: /Fake Fast/ })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Thinker/ }));
    await waitFor(() => expect(h.chat().modelBySession[h.chat().activeId]).toBe("fake/thinker"));
  });

  it("switches tiers and offers the thinking toggle only for reasoning models", async () => {
    const h = await mount();
    await screen.findByLabelText("Message");
    fireEvent.click(screen.getByRole("radio", { name: "Deep" }));
    expect(h.chat().tier).toBe("deep");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Thinking/ })).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole("radio", { name: "Fast" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Thinking/ })).toBeDisabled());
  });
});

describe("conversation", () => {
  it("renders a streamed markdown reply with a code block, a table and a safe link", async () => {
    const h = await mount();
    await say(h, "show me");
    const requestId = lastTurn(h).requestId!;
    const reply = [
      "Here is **bold** text and a [docs link](https://example.com/docs).",
      "",
      "```ts",
      "const answer = 42;",
      "```",
      "",
      "| name | value |",
      "| --- | --- |",
      "| a | 1 |",
      "",
      "[bad](javascript:alert(1))",
    ].join("\n");
    act(() => {
      h.emit({
        type: "status",
        status: "generating",
        requestId,
        tier: "fast",
        model: "fake/fake-fast",
      });
      h.emit({ type: "token", requestId, content: reply, kind: "assistant" });
      h.emit({ type: "stream_end", requestId, fullResponse: reply, model: "fake/fake-fast" });
    });
    const message = await screen.findByTestId("assistant-message");
    await waitFor(() => expect(within(message).getByText("bold").tagName).toBe("STRONG"));
    expect(within(message).getByRole("table")).toBeInTheDocument();
    expect(message).toHaveTextContent("const answer = 42;");
    expect(message).toHaveTextContent("fake-fast · fast");
    const link = within(message).getByRole("link", { name: "docs link" });
    fireEvent.click(link);
    expect(h.fake.opened).toEqual(["https://example.com/docs"]);
    expect(within(message).queryByRole("link", { name: "bad" })).not.toBeInTheDocument();
    expect(within(message).getByText("bad")).toBeInTheDocument();
  });

  it("copies a code block", async () => {
    const h = await mount();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await say(h, "code");
    const requestId = lastTurn(h).requestId!;
    act(() => {
      h.emit({ type: "token", requestId, content: "```py\nprint('hi')\n```", kind: "assistant" });
      h.emit({ type: "stream_end", requestId, fullResponse: "x", model: "m" });
    });
    fireEvent.click(await screen.findByRole("button", { name: "Copy code" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("print('hi')"));
  });

  it("shows the queued state, then thinking behind a collapsed section", async () => {
    const h = await mount();
    await say(h, "hello");
    const requestId = lastTurn(h).requestId!;
    act(() =>
      h.emit({
        type: "status",
        status: "thinking",
        requestId,
        detail: "Queued: waiting for the previous reply",
      }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(/Queued: waiting/);
    act(() => {
      h.emit({ type: "token", requestId, content: "weighing options", kind: "thinking" });
      h.emit({ type: "token", requestId, content: "Answer", kind: "assistant" });
    });
    const message = await screen.findByTestId("assistant-message");
    const toggle = await within(message).findByRole("button", { name: /Thinking|Thought process/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("weighing options")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByText("weighing options")).toBeInTheDocument();
  });

  it("shows tool activity inline with a screenshot fetched through the native bridge", async () => {
    const h = await mount();
    await say(h, "screenshot please");
    const requestId = lastTurn(h).requestId!;
    act(() => {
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
        data: { pageId: "p", ref: "shot-ref", name: "s", mime: "image/jpeg", bytes: 3 },
      });
    });
    const card = await screen.findByTestId("tool-card");
    expect(card).toHaveTextContent("browser screenshot");
    expect(card).toHaveTextContent("url: https://example.test");
    expect(card).toHaveTextContent("Done");
    expect(await within(card).findByRole("img")).toHaveAttribute("src");
  });

  it("offers a retry on an error and stops a running reply", async () => {
    const h = await mount();
    await say(h, "first");
    const requestId = lastTurn(h).requestId!;
    act(() => h.emit({ type: "error", requestId, code: "STREAM_ERROR", message: "boom" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(`Request ${requestId}`);
    fireEvent.click(within(alert).getByRole("button", { name: /Retry/ }));
    await waitFor(() => expect(lastTurn(h).requestId).not.toBe(requestId));
    expect(await screen.findByRole("button", { name: /Stop/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Stop/ }));
    expect(lastTurn(h).status).toBe("cancelled");
    expect(await screen.findByText("Stopped")).toBeInTheDocument();
  });
});

describe("shortcuts", () => {
  it("starts a new chat with Ctrl+N, focuses search with Ctrl+K and stops with Escape", async () => {
    const h = await mount();
    await say(h, "hello");
    const before = h.chat().activeId;
    fireEvent.keyDown(window, { key: "Escape" });
    expect(lastTurn(h).status).toBe("cancelled");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(screen.getByLabelText("Search chats")).toHaveFocus();
    fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    expect(h.chat().activeId).not.toBe(before);
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveFocus());
  });

  it("asks before deleting the current chat with Ctrl+Shift+Backspace", async () => {
    const id = "s-1";
    const h = await mount({
      autoReply: (frame: Record<string, unknown>) =>
        frame.type === "sessions_list"
          ? [
              {
                type: "sessions_list_result",
                id: "l",
                requestId: frame.id,
                sessions: [
                  {
                    sessionId: id,
                    title: "Trip planning",
                    createdAt: 1,
                    updatedAt: 2,
                    messageCount: 2,
                    preview: "",
                  },
                ],
              },
            ]
          : defaultReplies(frame),
    });
    await screen.findByText("Trip planning");
    await act(async () => {
      await h.chat().openSession(id);
    });
    fireEvent.keyDown(window, { key: "Backspace", ctrlKey: true, shiftKey: true });
    const dialog = await screen.findByRole("dialog", { name: "Delete this chat?" });
    expect(dialog).toHaveTextContent("Trip planning");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(h.fake.sentFrames().some((frame) => frame.type === "session_delete")).toBe(false);
    fireEvent.keyDown(window, { key: "Backspace", ctrlKey: true, shiftKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(h.fake.sentFrames().some((frame) => frame.type === "session_delete")).toBe(true),
    );
  });
});

describe("approvals", () => {
  async function ask(h: Harness) {
    await say(h, "write it");
    const requestId = lastTurn(h).requestId!;
    act(() =>
      h.emit({
        type: "tool_call",
        requestId,
        tool: "write_file",
        callId: "c1",
        params: { path: "/tmp/a.txt", content: "line one\nline two" },
        approvalRequired: true,
      }),
    );
    return requestId;
  }

  it("shows readable arguments and a countdown, and approves from the keyboard", async () => {
    const h = await mount();
    const requestId = await ask(h);
    const dialog = await screen.findByRole("dialog", { name: "Approve this action?" });
    expect(dialog).toHaveTextContent("write file");
    expect(dialog).toHaveTextContent("/tmp/a.txt");
    expect(dialog).toHaveTextContent("line one");
    expect(dialog).toHaveTextContent(/No answer in \d+s counts as a denial/);
    fireEvent.keyDown(document, { key: "a" });
    expect(h.fake.sentFrames().at(-1)).toMatchObject({
      type: "tool_response",
      requestId,
      callId: "c1",
      action: "approve",
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("denies with D, with the button and with Escape", async () => {
    const h = await mount();
    await ask(h);
    await screen.findByRole("dialog");
    fireEvent.keyDown(document, { key: "d" });
    expect(h.fake.sentFrames().at(-1)).toMatchObject({ action: "deny" });
    await ask(h);
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(h.fake.sentFrames().at(-1)).toMatchObject({ action: "deny" });
    expect(dialog).not.toBeInTheDocument();
  });
});

describe("sessions panel", () => {
  const sessions = [
    {
      sessionId: "jarvis-proactive",
      title: "Jarvis",
      createdAt: 1,
      updatedAt: 9,
      messageCount: 1,
      preview: "Morning brief",
    },
    {
      sessionId: "a",
      title: "Trip planning",
      createdAt: 1,
      updatedAt: 5,
      messageCount: 4,
      preview: "Lisbon",
    },
  ];
  const reply = (frame: Record<string, unknown>) =>
    frame.type === "sessions_list"
      ? [{ type: "sessions_list_result", id: "l", requestId: frame.id, sessions }]
      : defaultReplies(frame);

  it("lists chats with a distinct Jarvis row and an unread badge", async () => {
    const h = await mount({ autoReply: reply });
    await screen.findByText("Trip planning");
    const rows = screen.getAllByTestId("session-row");
    expect(rows).toHaveLength(2);
    act(() =>
      h.emit({
        type: "proactive_message",
        message: { id: "p1", title: "Brief", firedAt: 1, status: "ok", content: "hi" },
      }),
    );
    expect(await within(rows[0]).findByLabelText("1 unread")).toBeInTheDocument();
    expect(rows[0].querySelector(".session__icon--jarvis")).not.toBeNull();
    expect(rows[1].querySelector(".session__icon--jarvis")).toBeNull();
  });

  it("renames inline", async () => {
    const h = await mount({ autoReply: reply });
    await screen.findByText("Trip planning");
    fireEvent.click(screen.getByRole("button", { name: "Rename Trip planning" }));
    const input = screen.getByLabelText("Chat name");
    fireEvent.change(input, { target: { value: "Lisbon trip" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(h.fake.sentFrames().some((frame) => frame.type === "session_rename")).toBe(true),
    );
    expect(h.fake.sentFrames().find((frame) => frame.type === "session_rename")).toMatchObject({
      sessionId: "a",
      title: "Lisbon trip",
    });
  });

  it("opens a chat and starts a new one", async () => {
    const h = await mount({ autoReply: reply });
    fireEvent.click(await screen.findByText("Trip planning"));
    await waitFor(() => expect(h.chat().activeId).toBe("a"));
    fireEvent.click(screen.getByRole("button", { name: /New chat/ }));
    expect(h.chat().activeId).not.toBe("a");
  });

  it("searches after a short pause", async () => {
    const h = await mount({ autoReply: reply });
    await screen.findByText("Trip planning");
    fireEvent.change(screen.getByLabelText("Search chats"), { target: { value: "lisbon" } });
    await waitFor(() => expect(h.stores.sessions.getState().query).toBe("lisbon"));
    const asked = h.fake.sentFrames().filter((frame) => frame.type === "sessions_list");
    expect(asked.at(-1)).toMatchObject({ query: "lisbon" });
  });
});

describe("proactive acknowledgement", () => {
  it("acknowledges only after the Jarvis chat is open and in view", async () => {
    const h = await mount({
      autoReply: (frame: Record<string, unknown>) =>
        frame.type === "history_get"
          ? [
              {
                type: "history_result",
                id: "h",
                requestId: frame.id,
                sessionId: frame.sessionId,
                messages: [{ seq: 1, role: "assistant", content: "Morning brief", createdAt: 1 }],
              },
            ]
          : defaultReplies(frame),
    });
    act(() =>
      h.emit({
        type: "proactive_pending",
        messages: [
          { id: "p1", title: "Brief", firedAt: 1, status: "ok", content: "Morning brief" },
        ],
      }),
    );
    expect(h.fake.sentFrames().some((frame) => frame.type === "proactive_ack")).toBe(false);
    await act(async () => {
      await h.chat().openSession("jarvis-proactive");
    });
    await waitFor(() =>
      expect(h.fake.sentFrames().filter((frame) => frame.type === "proactive_ack")).toHaveLength(1),
    );
    expect(h.fake.sentFrames().find((frame) => frame.type === "proactive_ack")).toMatchObject({
      ids: ["p1"],
    });
  });
});
