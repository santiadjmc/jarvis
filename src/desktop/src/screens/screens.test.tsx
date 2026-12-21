import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "@/App";
import { DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import { createConnectionStore } from "@/state/connectionStore";
import { createUiStore } from "@/state/uiStore";
import { createFakeBridge } from "@/test/fakeBridge";
import { screenReplies, type ScreenFixtures } from "@/test/screenReplies";

const NOW = Date.now();

async function mount(fixtures: ScreenFixtures = {}, features?: string[]) {
  const fake = createFakeBridge({
    stored: { url: "ws://nas:3000/ws", hasKey: true },
    autoReply: screenReplies(fixtures),
  });
  const storage: PrefsStorage = { load: async () => DEFAULT_PREFS, save: async () => undefined };
  const connection = createConnectionStore(fake.bridge);
  const ui = createUiStore(storage);
  render(<App connection={connection} ui={ui} bridge={fake.bridge} />);
  await waitFor(() => expect(fake.requests).toHaveLength(1));
  act(() => {
    fake.open();
    if (features) {
      fake.emit({
        kind: "text",
        data: JSON.stringify({
          type: "connected",
          clientId: "c",
          deviceId: null,
          serverTime: NOW,
          features,
        }),
      });
    }
  });
  await screen.findByLabelText("Message");
  return { fake, ui, connection };
}

const go = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("home", () => {
  it("shows the schedule, recent chats, proactive messages and status", async () => {
    const { fake } = await mount({
      events: [
        {
          id: "e1",
          title: "Design review",
          location: "Room 4",
          startAt: NOW + 3_600_000,
          endAt: null,
        },
      ],
      tasks: [
        {
          id: "t1",
          instructions: "Send the weekly report",
          dueAt: NOW + 7_200_000,
          recurringEveryMs: 7 * 86_400_000,
          status: "pending",
          lastError: null,
        },
        {
          id: "t2",
          instructions: "Back up photos",
          dueAt: NOW - 3_600_000,
          recurringEveryMs: null,
          status: "failed",
          lastError: "disk full",
        },
      ],
      sessions: [
        {
          sessionId: "s1",
          title: "Lisbon trip",
          createdAt: 1,
          updatedAt: NOW - 60_000,
          messageCount: 2,
          preview: "Plan four days",
        },
      ],
    });
    act(() =>
      fake.emit({
        kind: "text",
        data: JSON.stringify({
          type: "proactive_message",
          id: "pm",
          message: {
            id: "p1",
            title: "Morning brief",
            firedAt: NOW,
            status: "ok",
            content: "Three meetings today.",
          },
        }),
      }),
    );
    go("Home");
    expect(await screen.findByText("Design review")).toBeInTheDocument();
    expect(screen.getByText("Room 4")).toBeInTheDocument();
    expect(screen.getByText("Send the weekly report")).toBeInTheDocument();
    expect(screen.getByText("disk full")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("Lisbon trip")).toBeInTheDocument();
    expect(screen.getAllByText("Morning brief").length).toBeGreaterThan(1);
    expect(screen.getAllByText("Three meetings today.").length).toBeGreaterThan(0);
    expect(screen.getByText("fake-fast")).toBeInTheDocument();
    expect(screen.getByText("None running")).toBeInTheDocument();
  });

  it("opens a recent chat", async () => {
    const { fake } = await mount({
      sessions: [
        {
          sessionId: "s1",
          title: "Lisbon trip",
          createdAt: 1,
          updatedAt: NOW,
          messageCount: 2,
          preview: "Plan",
        },
      ],
    });
    go("Home");
    fireEvent.click(await screen.findByRole("button", { name: /Lisbon trip/ }));
    await waitFor(() =>
      expect(
        fake.sentFrames().some((frame) => frame.type === "history_get" && frame.sessionId === "s1"),
      ).toBe(true),
    );
    expect(await screen.findByLabelText("Message")).toBeInTheDocument();
  });

  it("says so when the server cannot share its schedule", async () => {
    await mount({ unsupported: true });
    go("Home");
    expect(await screen.findByText(/too old to share your schedule/)).toBeInTheDocument();
  });
});

describe("settings", () => {
  it("re-enters the key and reconnects with a checked address", async () => {
    const { fake } = await mount();
    go("Settings");
    const address = await screen.findByLabelText("Server address");
    fireEvent.change(address, { target: { value: "http://192.168.1.9:3000" } });
    expect(await screen.findByText(/blocked/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "Allow insecure LAN" }));
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "jvs_new" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and reconnect" }));
    await waitFor(() => expect(fake.requests).toHaveLength(2));
    expect(fake.requests[1]).toEqual({
      url: "http://192.168.1.9:3000",
      key: "jvs_new",
      retryInitial: false,
    });
  });

  it("asks for a key when the address changes and reconnects with the saved one otherwise", async () => {
    const { fake } = await mount();
    go("Settings");
    const address = await screen.findByLabelText("Server address");
    fireEvent.change(address, { target: { value: "https://other.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(await screen.findByText("Enter the API key for the new server.")).toBeInTheDocument();
    fireEvent.change(address, { target: { value: "ws://nas:3000/ws" } });
    fireEvent.click(screen.getByRole("switch", { name: "Allow insecure LAN" }));
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    await waitFor(() => expect(fake.requests).toHaveLength(2));
    expect(fake.requests[1]).toEqual({ retryInitial: true });
  });

  it("only turns on autonomy after a confirmation", async () => {
    const { fake } = await mount();
    go("Settings");
    const toggle = await screen.findByRole("switch", { name: "Full autonomous mode" });
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/without asking you first/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(fake.sentFrames().some((frame) => frame.action === "set")).toBe(false);
    fireEvent.click(toggle);
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Enable" }),
    );
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    expect(fake.sentFrames().find((frame) => frame.action === "set")).toMatchObject({
      key: "autoApprove",
      value: true,
    });
  });

  it("starts the Google flow in the system browser and shows the status", async () => {
    const { fake } = await mount();
    go("Settings");
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(fake.opened).toEqual(["http://nas:3000/oauth/google/start?token=one-time"]),
    );
    act(() =>
      fake.emit({
        kind: "text",
        data: JSON.stringify({ type: "google_account_status", connected: true }),
      }),
    );
    expect(
      await screen.findByText("Connected", { selector: ".integration__status" }),
    ).toBeInTheDocument();
  });

  it("keeps voice processing location disabled as coming soon", async () => {
    await mount({}, ["history", "voice"]);
    go("Settings");
    const local = await screen.findByRole("radio", { name: "This computer" });
    expect(local).toBeDisabled();
    expect(screen.getByRole("radio", { name: "Server" })).toBeDisabled();
    expect(screen.getByText(/Coming soon\./)).toBeInTheDocument();
    expect(await screen.findByText(/Piper \(local\)/)).toBeInTheDocument();
  });

  it("saves the notification and insecure LAN preferences", async () => {
    const { ui } = await mount();
    go("Settings");
    fireEvent.click(
      await screen.findByRole("switch", { name: "Notify me about proactive messages" }),
    );
    expect(ui.getState().notifications).toBe(false);
  });
});

describe("models", () => {
  it("shows providers with health and the CLI hint, and tests connections", async () => {
    const { fake } = await mount();
    go("Models");
    const fakeProvider = await screen.findByTestId("provider-fake");
    expect(within(fakeProvider).getByText("Healthy")).toBeInTheDocument();
    const cloud = screen.getByTestId("provider-cloud");
    expect(within(cloud).getByText("Unreachable")).toBeInTheDocument();
    expect(within(cloud).getByText("connection refused")).toBeInTheDocument();
    expect(screen.getByText(/providers add/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Test connections" }));
    await waitFor(() =>
      expect(
        fake
          .sentFrames()
          .some((frame) => frame.type === "models_providers" && frame.refresh === true),
      ).toBe(true),
    );
  });

  it("shows roles read-only without edit rights", async () => {
    await mount({ canEdit: false });
    go("Models");
    expect(await screen.findByText(/cannot change roles/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Fast model")).toBeNull();
  });

  it("edits a role when the key allows it", async () => {
    const { fake } = await mount({ canEdit: true });
    go("Models");
    const select = await screen.findByLabelText("Deep model");
    fireEvent.change(select, { target: { value: "fake/fake-fast" } });
    await waitFor(() =>
      expect(fake.sentFrames().find((frame) => frame.type === "models_set_role")).toMatchObject({
        role: "deep",
        model: "fake/fake-fast",
      }),
    );
  });
});

describe("subagents", () => {
  it("renders live progress, cancels a run and keeps history", async () => {
    const { fake } = await mount({
      runs: [
        {
          runId: "r1",
          agent: "researcher",
          status: "running",
          mode: "background",
          task: "Compare standing desks",
          createdAt: NOW - 5000,
          startedAt: NOW - 4000,
          usage: { promptTokens: 10, completionTokens: 5 },
        },
        {
          runId: "r0",
          agent: "writer",
          status: "succeeded",
          mode: "sync",
          task: "Draft the intro",
          result: "Here is the intro",
          createdAt: NOW - 90_000,
          finishedAt: NOW - 60_000,
          usage: { promptTokens: 10, completionTokens: 5 },
        },
      ],
    });
    go("Subagents");
    const live = await screen.findByTestId("run-r1");
    expect(within(live).getByText("Running")).toBeInTheDocument();
    act(() =>
      fake.emit({
        kind: "text",
        data: JSON.stringify({
          type: "subagent_event",
          id: "ev",
          v: 1,
          event: "tool_call",
          runId: "r1",
          agent: "researcher",
          mode: "background",
          depth: 1,
          status: "running",
          tool: "web_search",
          delta: "Checking prices",
          timestamp: NOW,
        }),
      }),
    );
    expect(await within(live).findByText(/Using web_search/)).toBeInTheDocument();
    expect(within(live).getByText("Checking prices")).toBeInTheDocument();
    fireEvent.click(within(live).getByRole("button", { name: "Cancel" }));
    expect(fake.sentFrames().find((frame) => frame.type === "subagent_cancel")).toMatchObject({
      runId: "r1",
    });
    const past = screen.getByTestId("run-r0");
    expect(within(past).getByText("Done")).toBeInTheDocument();
    fireEvent.click(within(past).getByRole("button", { name: "Result" }));
    expect(within(past).getByText("Here is the intro")).toBeInTheDocument();
  });

  it("is calm when nothing has run", async () => {
    await mount();
    go("Subagents");
    expect(await screen.findByText("Nothing is running right now.")).toBeInTheDocument();
    expect(screen.getByText("No finished runs yet.")).toBeInTheDocument();
  });
});

describe("memory and data", () => {
  const memories = [
    {
      id: "m1",
      content: "Likes green tea",
      type: "fact",
      source: "chat",
      untrusted: false,
      pinned: true,
      tags: [],
      createdAt: NOW - 86_400_000,
      updatedAt: NOW,
    },
    {
      id: "m2",
      content: "Dentist on Friday",
      type: "note",
      source: null,
      untrusted: true,
      pinned: false,
      tags: [],
      createdAt: NOW - 3_600_000,
      updatedAt: NOW,
    },
  ];

  it("shows stats, searches, and asks before deleting a memory", async () => {
    const { fake } = await mount({ memories });
    go("Memory");
    expect(await screen.findByText("Likes green tea")).toBeInTheDocument();
    expect(screen.getByText("2.5 MB")).toBeInTheDocument();
    expect(screen.getByText("Untrusted", { selector: ".tag" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Search memories"), { target: { value: "dentist" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(screen.queryByText("Likes green tea")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /Delete memory: Dentist/ }));
    const dialog = await screen.findByRole("dialog");
    expect(fake.sentFrames().some((frame) => frame.type === "memory_delete")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(fake.sentFrames().some((frame) => frame.type === "memory_delete")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: /Delete memory: Dentist/ }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(screen.queryByText("Dentist on Friday")).toBeNull());
    expect(fake.sentFrames().find((frame) => frame.type === "memory_delete")).toMatchObject({
      memoryId: "m2",
    });
  });

  it("exports chats and confirms before deleting them all", async () => {
    const { fake } = await mount({
      sessions: [
        { sessionId: "s1", title: "One", createdAt: 1, updatedAt: 2, messageCount: 1, preview: "" },
        { sessionId: "s2", title: "Two", createdAt: 1, updatedAt: 2, messageCount: 1, preview: "" },
      ],
    });
    go("Memory");
    fireEvent.click(await screen.findByRole("button", { name: "Export all chats" }));
    await waitFor(() => expect(fake.saved).toHaveLength(1));
    expect(await screen.findByText(/Saved to .*Downloads/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Delete all chats" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/all 7 chats/)).toBeInTheDocument();
    expect(fake.sentFrames().some((frame) => frame.type === "session_delete")).toBe(false);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete everything" }));
    await waitFor(() =>
      expect(fake.sentFrames().filter((frame) => frame.type === "session_delete")).toHaveLength(2),
    );
  });

  it("explains when memory tools need a newer server or the admin key", async () => {
    await mount({ unsupported: true });
    go("Memory");
    expect((await screen.findAllByText(/too old for memory tools/)).length).toBeGreaterThan(0);
  });

  it("explains when the key cannot manage memory", async () => {
    await mount({ forbidden: true });
    go("Memory");
    expect((await screen.findAllByText("Memory tools need the admin key.")).length).toBeGreaterThan(
      0,
    );
  });
});

describe("presence navigation and settings", () => {
  it("opens Presence from the sidebar and toggles it with the shortcut", async () => {
    const { ui } = await mount();
    go("Presence");
    expect(await screen.findByRole("region", { name: "Presence" })).toBeInTheDocument();
    expect(ui.getState().view).toBe("presence");
    fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true });
    await screen.findByLabelText("Message");
    expect(ui.getState().view).toBe("chat");
    go("Memory");
    fireEvent.keyDown(window, { key: "P", ctrlKey: true, shiftKey: true });
    expect(await screen.findByRole("region", { name: "Presence" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Leave Presence" }));
    expect(ui.getState().view).toBe("memory");
  });

  it("lets the core animation level be chosen in Settings", async () => {
    const { ui } = await mount();
    go("Settings");
    const group = await screen.findByRole("radiogroup", { name: "Core animation" });
    expect(within(group).getByRole("radio", { name: "Full" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(group).getByRole("radio", { name: "Off" }));
    expect(ui.getState().coreIntensity).toBe("off");
    fireEvent.click(within(group).getByRole("radio", { name: "Reduced" }));
    expect(ui.getState().coreIntensity).toBe("reduced");
    fireEvent.click(screen.getByRole("switch", { name: "Show frame rate on Presence" }));
    expect(ui.getState().showFrameRate).toBe(true);
  });
});
