import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PresenceScreen } from "@/screens/PresenceScreen";
import { StoresProvider } from "@/state/StoresProvider";
import { createHarness, type Harness } from "@/test/harness";
import { selectActiveChat } from "@/state/chatStore";
import type { AssistantItem } from "@/state/chatModel";

let harness: Harness | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn(() => 1),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  harness?.stop();
  harness = null;
  vi.unstubAllGlobals();
});

async function mount() {
  const h = (harness = await createHarness());
  render(
    <StoresProvider stores={h.stores}>
      <PresenceScreen />
    </StoresProvider>,
  );
  return h;
}

function turn(h: Harness): AssistantItem {
  const items = selectActiveChat(h.chat()).items;
  return items[items.length - 1] as AssistantItem;
}

async function ask(h: Harness, text: string) {
  fireEvent.change(screen.getByLabelText("Message Jarvis"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(h.lastChat()).toBeDefined());
  return turn(h).requestId!;
}

const core = () => screen.getByRole("img", { name: /Jarvis core/ });

describe("presence screen", () => {
  it("shows the connection, the clock and an idle core", async () => {
    await mount();
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("nas:3000")).toBeInTheDocument();
    expect(document.querySelector("time")).not.toBeNull();
    expect(core()).toHaveAttribute("data-state", "idle");
    expect(screen.getByRole("status")).toHaveTextContent("Idle");
    expect(screen.getByText(/Nothing in progress/)).toBeInTheDocument();
    expect(screen.getByText("No proactive messages yet.")).toBeInTheDocument();
  });

  it("sends the quick input to the current chat", async () => {
    const h = await mount();
    await ask(h, "what is on today");
    expect(h.lastChat()).toMatchObject({ content: "what is on today" });
    expect(screen.getByLabelText("Message Jarvis")).toHaveValue("");
    expect(core()).toHaveAttribute("data-state", "thinking");
  });

  it("keeps whatever was already typed in the chat composer", async () => {
    const h = await mount();
    act(() => h.chat().setDraftText("half a thought"));
    await ask(h, "quick one");
    expect(h.chat().drafts[h.chat().activeId]?.text).toBe("half a thought");
  });

  it("goes through thinking, replying, tool, approval and error", async () => {
    const h = await mount();
    const requestId = await ask(h, "do it");
    act(() => h.emit({ type: "status", requestId, status: "thinking" }));
    expect(core()).toHaveAttribute("data-state", "thinking");
    act(() =>
      h.emit({ type: "token", requestId, content: "Looking at your files", kind: "assistant" }),
    );
    expect(core()).toHaveAttribute("data-state", "streaming");
    expect(screen.getByRole("status")).toHaveTextContent("Replying");
    expect(screen.getByText(/Looking at your files/)).toBeInTheDocument();
    act(() =>
      h.emit({
        type: "tool_call",
        requestId,
        tool: "list_files",
        callId: "c1",
        params: { path: "/home/docs" },
        approvalRequired: false,
      }),
    );
    expect(core()).toHaveAttribute("data-state", "tool");
    const tools = screen.getByRole("list", { name: "Running tools" });
    expect(tools).toHaveTextContent("list files");
    expect(tools).toHaveTextContent("path: /home/docs");
    act(() =>
      h.emit({
        type: "tool_call",
        requestId,
        tool: "write_file",
        callId: "c2",
        params: { path: "/tmp/a.txt" },
        approvalRequired: true,
      }),
    );
    expect(core()).toHaveAttribute("data-state", "approval");
    expect(screen.getByRole("status")).toHaveTextContent("Needs your approval");
    act(() => h.emit({ type: "error", requestId, code: "STREAM_ERROR", message: "boom" }));
    h.chat().respondApproval("c2", "deny");
    await waitFor(() => expect(core()).toHaveAttribute("data-state", "error"));
  });

  it("approves and denies from the card and with the keyboard", async () => {
    const h = await mount();
    const requestId = await ask(h, "write it");
    const call = (callId: string) =>
      act(() =>
        h.emit({
          type: "tool_call",
          requestId,
          tool: "write_file",
          callId,
          params: { path: "/tmp/a.txt", content: "hello" },
          approvalRequired: true,
        }),
      );
    call("c1");
    const card = await screen.findByRole("region", { name: "Approval needed" });
    expect(card).toHaveTextContent("write file");
    expect(card).toHaveTextContent("/tmp/a.txt");
    expect(card).toHaveTextContent(/No answer in \d+s counts as a denial/);
    fireEvent.click(within(card).getByRole("button", { name: /Approve/ }));
    expect(h.fake.sentFrames().at(-1)).toMatchObject({
      type: "tool_response",
      callId: "c1",
      action: "approve",
    });
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Approval needed" })).not.toBeInTheDocument(),
    );
    call("c2");
    await screen.findByRole("region", { name: "Approval needed" });
    fireEvent.keyDown(document, { key: "d" });
    expect(h.fake.sentFrames().at(-1)).toMatchObject({ callId: "c2", action: "deny" });
  });

  it("surfaces the latest proactive message", async () => {
    const h = await mount();
    act(() =>
      h.emit({
        type: "proactive_message",
        message: {
          id: "p1",
          title: "Morning brief",
          firedAt: Date.now(),
          status: "ok",
          content: "Two meetings today and rain after lunch.",
        },
      }),
    );
    const card = await screen.findByRole("region", { name: "Latest message from Jarvis" });
    expect(card).toHaveTextContent("Morning brief");
    expect(card).toHaveTextContent("Two meetings today");
    expect(card).toHaveTextContent("New");
  });

  it("shows running subagents", async () => {
    const h = await mount();
    act(() =>
      h.stores.subagents.setState({
        runs: {
          r1: {
            runId: "r1",
            agent: "researcher",
            status: "running",
            mode: "background",
            task: "compare plans",
            createdAt: 1,
            output: "",
          },
        },
        order: ["r1"],
      }),
    );
    const list = await screen.findByRole("list", { name: "Running subagents" });
    expect(list).toHaveTextContent("researcher");
    expect(core()).toHaveAttribute("data-state", "thinking");
  });

  it("follows the listening and level inputs that voice will drive", async () => {
    const h = await mount();
    act(() => h.ui.getState().setCoreInput({ listening: true, level: 0.6 }));
    expect(core()).toHaveAttribute("data-state", "listening");
    act(() => h.ui.getState().setCoreInput({ level: 4 }));
    expect(h.ui.getState().coreInput.level).toBe(1);
  });

  it("shows offline and disables the input when the link drops", async () => {
    const h = await mount();
    act(() =>
      h.fake.emitStatus({ state: "reconnecting", attempt: 1, delayMs: 500, willReconnect: true }),
    );
    await waitFor(() => expect(core()).toHaveAttribute("data-state", "offline"));
    expect(screen.getByLabelText("Message Jarvis")).toBeDisabled();
  });

  it("replaces the interrupted-reply text with an offline message", async () => {
    const h = await mount();
    const requestId = await ask(h, "keep going");
    act(() => h.emit({ type: "token", requestId, content: "Half an ans", kind: "assistant" }));
    act(() =>
      h.fake.emitStatus({ state: "reconnecting", attempt: 1, delayMs: 500, willReconnect: true }),
    );
    await waitFor(() => expect(core()).toHaveAttribute("data-state", "offline"));
    const card = screen.getByRole("region", { name: "Current activity" });
    expect(card).toHaveTextContent(/Offline/);
    expect(card).not.toHaveTextContent(/interrupted/i);
    expect(card).not.toHaveTextContent(/Nothing in progress/);
  });

  it("leaves the input after sending so an approval can be answered with the keyboard", async () => {
    const h = await mount();
    const input = screen.getByLabelText("Message Jarvis");
    input.focus();
    const requestId = await ask(h, "write it");
    expect(input).not.toHaveFocus();
    act(() =>
      h.emit({
        type: "tool_call",
        requestId,
        tool: "write_file",
        callId: "c1",
        params: { path: "/tmp/a.txt" },
        approvalRequired: true,
      }),
    );
    const card = await screen.findByRole("region", { name: "Approval needed" });
    await waitFor(() => expect(card).toHaveFocus());
    fireEvent.keyDown(card, { key: "a" });
    expect(h.fake.sentFrames().at(-1)).toMatchObject({ callId: "c1", action: "approve" });
  });

  it("does not pull focus out of an input that has text in it", async () => {
    const h = await mount();
    const requestId = await ask(h, "write it");
    const input = screen.getByLabelText("Message Jarvis");
    input.focus();
    fireEvent.change(input, { target: { value: "one more thing" } });
    act(() =>
      h.emit({
        type: "tool_call",
        requestId,
        tool: "write_file",
        callId: "c1",
        params: { path: "/tmp/a.txt" },
        approvalRequired: true,
      }),
    );
    await screen.findByRole("region", { name: "Approval needed" });
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: "a" });
    expect(h.fake.sentFrames().some((frame) => frame.type === "tool_response")).toBe(false);
  });

  it("uses the animation intensity setting and reduced motion", async () => {
    const h = await mount();
    act(() => h.ui.getState().setPerformance("full"));
    expect(core()).toHaveAttribute("data-intensity", "full");
    act(() => h.ui.getState().setPerformance("lite"));
    expect(core()).toHaveAttribute("data-intensity", "reduced");
    act(() => h.ui.getState().setPerformance("full"));
    act(() => h.ui.getState().setCoreIntensity("reduced"));
    expect(core()).toHaveAttribute("data-intensity", "reduced");
    act(() => h.ui.getState().setCoreIntensity("off"));
    expect(core()).toHaveAttribute("data-animating", "false");
    act(() => {
      h.ui.getState().setCoreIntensity("full");
      h.ui.getState().setMotion("reduced");
    });
    expect(core()).toHaveAttribute("data-intensity", "off");
  });

  it("shows the frame rate only when asked", async () => {
    const h = await mount();
    expect(screen.queryByLabelText("Frame rate")).not.toBeInTheDocument();
    act(() => h.ui.getState().setShowFrameRate(true));
    expect(screen.getByLabelText("Frame rate")).toBeInTheDocument();
  });
});
