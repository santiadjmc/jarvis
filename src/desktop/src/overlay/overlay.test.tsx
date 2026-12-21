import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OverlayView } from "@/overlay/OverlayApp";
import { StoresProvider } from "@/state/StoresProvider";
import { selectActiveChat } from "@/state/chatStore";
import type { AssistantItem } from "@/state/chatModel";
import { createFakeDesktop } from "@/test/fakeDesktop";
import { createHarness, type Harness } from "@/test/harness";

let harness: Harness | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    }),
  );
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  harness?.stop();
  harness = null;
  vi.unstubAllGlobals();
});

async function mount(memory: Record<string, string> = {}, connected?: Record<string, unknown>) {
  const desktop = createFakeDesktop();
  const h = (harness = await createHarness({ desktop: desktop.api, memory, connected }));
  render(
    <StoresProvider stores={h.stores}>
      <OverlayView />
    </StoresProvider>,
  );
  await waitFor(() => expect(h.stores.desktop.getState().loaded).toBe(true));
  return { h, desktop };
}

const input = () => screen.getByLabelText("Message Jarvis");

async function ask(h: Harness, text: string) {
  fireEvent.change(input(), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(h.lastChat()).toBeDefined());
  const items = selectActiveChat(h.chat()).items;
  return (items[items.length - 1] as AssistantItem).requestId!;
}

describe("overlay", () => {
  it("shows the autonomy level in the header and follows the server", async () => {
    const { h } = await mount({}, { autonomy: "full", admin: true });
    expect(screen.getByRole("button", { name: /Autonomy: Full autonomy/ })).toHaveTextContent(
      "Full",
    );
    act(() => h.emit({ type: "config_response", key: "autonomy", value: "ask" }));
    expect(screen.getByRole("status", { name: "Autonomy: Asks first" })).toHaveTextContent("Ask");
  });

  it("opens ready to type and idle", async () => {
    await mount();
    expect(input()).toHaveFocus();
    expect(screen.getByRole("status")).toHaveTextContent("Idle");
    expect(screen.getByText(/Ask Jarvis anything/)).toBeInTheDocument();
    expect(screen.getByText("New chat")).toBeInTheDocument();
  });

  it("sends to the current chat and streams the reply", async () => {
    const { h } = await mount();
    const requestId = await ask(h, "what is on today");
    expect(h.lastChat()).toMatchObject({ content: "what is on today" });
    expect(input()).toHaveValue("");
    expect(input()).toHaveFocus();
    expect(screen.getByText("Current chat")).toBeInTheDocument();
    act(() => h.emit({ type: "status", requestId, status: "thinking" }));
    expect(screen.getByRole("status")).toHaveTextContent("Thinking");
    act(() =>
      h.emit({ type: "token", requestId, content: "Two meetings and rain", kind: "assistant" }),
    );
    expect(screen.getByText(/Two meetings and rain/)).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Replying");
  });

  it("keeps the finished reply on screen", async () => {
    const { h } = await mount();
    const requestId = await ask(h, "short one");
    act(() => h.emit({ type: "token", requestId, content: "All done here.", kind: "assistant" }));
    act(() =>
      h.emit({ type: "stream_end", requestId, fullResponse: "All done here.", model: "m" }),
    );
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Idle"));
    expect(screen.getByText("All done here.")).toBeInTheDocument();
    expect(screen.queryByText(/Ask Jarvis anything/)).not.toBeInTheDocument();
  });

  it("starts a new chat from the overlay", async () => {
    const { h } = await mount();
    await ask(h, "first");
    const before = h.chat().activeId;
    fireEvent.click(screen.getByRole("button", { name: /New$/ }));
    expect(h.chat().activeId).not.toBe(before);
    expect(screen.getByText("New chat")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /New$/ })).toBeDisabled();
  });

  it("shows a pending approval, focuses it and answers with the keyboard", async () => {
    const { h } = await mount();
    const requestId = await ask(h, "write it");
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
    expect(card).toHaveTextContent("write file");
    fireEvent.keyDown(card, { key: "d" });
    expect(h.fake.sentFrames().at(-1)).toMatchObject({ callId: "c1", action: "deny" });
  });

  it("approves with the button", async () => {
    const { h } = await mount();
    const requestId = await ask(h, "write it");
    act(() =>
      h.emit({
        type: "tool_call",
        requestId,
        tool: "write_file",
        callId: "c9",
        params: {},
        approvalRequired: true,
      }),
    );
    const card = await screen.findByRole("region", { name: "Approval needed" });
    fireEvent.click(card.querySelector("button.btn--primary, button[class*='primary']")!);
    expect(h.fake.sentFrames().at(-1)).toMatchObject({ callId: "c9", action: "approve" });
  });

  it("hides with Escape and never stops the reply", async () => {
    const { h, desktop } = await mount();
    const requestId = await ask(h, "long one");
    act(() => h.emit({ type: "token", requestId, content: "so far", kind: "assistant" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(desktop.api.hideOverlay).toHaveBeenCalledTimes(1);
    expect(h.fake.sentFrames().some((frame) => frame.type === "cancel")).toBe(false);
  });

  it("opens the full app and hides itself", async () => {
    const { desktop } = await mount();
    fireEvent.click(screen.getByRole("button", { name: "Open Jarvis" }));
    expect(desktop.api.hideOverlay).toHaveBeenCalled();
    expect(desktop.api.showMain).toHaveBeenCalled();
  });

  it("refocuses the input every time it is shown", async () => {
    const { desktop } = await mount();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(input()).not.toHaveFocus();
    await act(async () => desktop.emitShown());
    expect(input()).toHaveFocus();
  });

  it("follows the chat the main window last used when it is shown", async () => {
    const { h, desktop } = await mount();
    await h.memory.set("lastSession", "session-from-main");
    await act(async () => desktop.emitShown());
    await waitFor(() => expect(h.chat().activeId).toBe("session-from-main"));
  });

  it("types into the input when a letter is pressed elsewhere", async () => {
    await mount();
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "h" });
    expect(input()).toHaveFocus();
  });

  it("says so when the link drops", async () => {
    const { h } = await mount();
    act(() =>
      h.fake.emitStatus({ state: "reconnecting", attempt: 1, delayMs: 500, willReconnect: true }),
    );
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Offline"));
    expect(screen.getByText(/Offline\. Jarvis picks up again/)).toBeInTheDocument();
    expect(input()).toBeDisabled();
  });
});
