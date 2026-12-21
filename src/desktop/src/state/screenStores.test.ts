import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, type Harness } from "@/test/harness";
import { screenReplies, type ScreenFixtures } from "@/test/screenReplies";
import { createServerStore } from "./serverStore";
import { classify, exportFileName, problemText } from "./dataStore";
import { ServerError } from "@shared/protocol";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

async function boot(fixtures: ScreenFixtures = {}, connected: Record<string, unknown> = {}) {
  return (harness = await createHarness({ autoReply: screenReplies(fixtures), connected }));
}

const sent = (h: Harness, type: string) =>
  h.fake.sentFrames().filter((frame) => frame.type === type);

describe("server store", () => {
  it("reads autonomy on connect and follows broadcasts", async () => {
    const h = await boot({ autoApprove: true });
    await vi.waitFor(() => expect(h.stores.server.getState().autoApprove).toBe(true));
    h.emit({ type: "config_response", key: "autoApprove", value: false });
    expect(h.stores.server.getState().autoApprove).toBe(false);
    h.emit({ type: "config_response", key: "model", value: "x" });
    expect(h.stores.server.getState().autoApprove).toBe(false);
  });

  it("shows the autonomy level the server announces, read only", async () => {
    const h = await boot({}, { autonomy: "full" });
    expect(h.stores.server.getState().autonomy).toBe("full");
    h.emit({ type: "config_response", key: "autonomy", value: "ask" });
    expect(h.stores.server.getState().autonomy).toBe("ask");
    h.emit({ type: "config_response", key: "autonomy", value: "on" });
    expect(h.stores.server.getState().autonomy).toBe("on");
    h.emit({ type: "config_response", key: "autonomy", value: "everything" });
    expect(h.stores.server.getState().autonomy).toBe("on");
  });

  it("does not let the old boolean overwrite a known level", async () => {
    const h = await boot({ autoApprove: true }, { autonomy: "full" });
    await vi.waitFor(() => expect(h.stores.server.getState().autoApprove).toBe(true));
    h.emit({ type: "config_response", key: "autoApprove", value: true });
    expect(h.stores.server.getState().autonomy).toBe("full");
  });

  it("works out the level from the boolean on a server that predates levels", async () => {
    const h = await boot({ autoApprove: true });
    await vi.waitFor(() => expect(h.stores.server.getState().autonomy).toBe("on"));
    h.emit({ type: "config_response", key: "autoApprove", value: false });
    expect(h.stores.server.getState().autonomy).toBe("ask");
  });

  it("forgets the level when the connection is lost", async () => {
    const h = await boot({}, { autonomy: "on" });
    expect(h.stores.server.getState().autonomy).toBe("on");
    h.fake.emitStatus({ state: "reconnecting", willReconnect: true });
    await vi.waitFor(() => expect(h.stores.server.getState().autonomy).toBeNull());
  });

  it("changes the level through the autonomy key", async () => {
    const h = await boot({}, { autonomy: "ask", admin: true });
    expect(h.stores.server.getState().admin).toBe(true);
    expect(await h.stores.server.getState().setAutonomy("on")).toBe(true);
    expect(h.stores.server.getState().autonomy).toBe("on");
    expect(sent(h, "config").at(-1)).toMatchObject({
      action: "set",
      key: "autonomy",
      value: "on",
    });
    expect(await h.stores.server.getState().setAutonomy("full")).toBe(true);
    expect(h.stores.server.getState().autonomy).toBe("full");
  });

  it("falls back to the boolean on a server that predates levels", async () => {
    const h = await boot();
    await vi.waitFor(() => expect(h.stores.server.getState().autonomy).toBe("ask"));
    expect(await h.stores.server.getState().setAutonomy("on")).toBe(true);
    expect(sent(h, "config").at(-1)).toMatchObject({ key: "autoApprove", value: true });
    expect(h.stores.server.getState().autonomy).toBe("on");
    expect(await h.stores.server.getState().setAutonomy("full")).toBe(false);
    expect(h.stores.server.getState().autonomyError).toMatch(/too old/);
  });

  it("lowers to ask in one request and does nothing when already there", async () => {
    const h = await boot({}, { autonomy: "full", admin: true });
    expect(await h.stores.server.getState().lowerAutonomy()).toBe(true);
    expect(h.stores.server.getState().autonomy).toBe("ask");
    const count = sent(h, "config").length;
    expect(await h.stores.server.getState().lowerAutonomy()).toBe(false);
    expect(sent(h, "config")).toHaveLength(count);
  });

  it("knows when the key is not an admin key and forgets it on disconnect", async () => {
    const h = await boot({}, { autonomy: "ask", admin: false });
    expect(h.stores.server.getState().admin).toBe(false);
    h.fake.emitStatus({ state: "reconnecting", willReconnect: true });
    await vi.waitFor(() => expect(h.stores.server.getState().admin).toBeNull());
  });

  it("surfaces a denied autonomy change", async () => {
    const h = await boot({}, { autonomy: "ask" });
    const original = h.fake.bridge.sendText;
    h.fake.bridge.sendText = async (text) => {
      const frame = JSON.parse(text) as { id: string; type: string; action?: string };
      if (frame.type === "config" && frame.action === "set") {
        h.emit({ type: "error", code: "PERMISSION_DENIED", message: "no", requestId: frame.id });
        return;
      }
      return original(text);
    };
    expect(await h.stores.server.getState().setAutonomy("on")).toBe(false);
    expect(h.stores.server.getState().autonomyError).toBe("This key is not allowed to do that.");
    expect(h.stores.server.getState().autonomy).toBe("ask");
  });

  it("opens the Google connect link in the system browser", async () => {
    const h = await boot();
    expect(await h.stores.server.getState().connectGoogle()).toBe(true);
    expect(h.fake.opened).toEqual(["http://nas:3000/oauth/google/start?token=one-time"]);
    h.emit({ type: "google_account_status", connected: true });
    expect(h.stores.server.getState().google).toBe(true);
  });

  it("loads voice capabilities when the server offers voice", async () => {
    const h = await boot();
    await vi.waitFor(() => expect(h.stores.server.getState().voice).not.toBeNull());
    expect(h.stores.server.getState().speechAvailable()).toBe(true);
  });

  it("speaks a reply and stops playback", async () => {
    const h = await boot();
    const stop = vi.fn();
    let finish: () => void = () => undefined;
    const player = {
      play: vi.fn(() => ({
        stop,
        done: new Promise<void>((resolve) => {
          finish = resolve;
        }),
      })),
    };
    const store = createServerStore({ connection: h.connection, bridge: h.fake.bridge, player });
    const pending = store.getState().speak("m1", "Hello there");
    await vi.waitFor(() => expect(player.play).toHaveBeenCalledWith("UklGRg==", "audio/wav"));
    expect(store.getState().speakingKey).toBe("m1");
    expect(sent(h, "speak").at(-1)).toMatchObject({ text: "Hello there" });
    finish();
    expect(await pending).toBe(true);
    expect(store.getState().speakingKey).toBeNull();

    const second = store.getState().speak("m2", "Again");
    await vi.waitFor(() => expect(player.play).toHaveBeenCalledTimes(2));
    store.getState().stopSpeaking();
    expect(stop).toHaveBeenCalled();
    expect(store.getState().speakingKey).toBeNull();
    finish();
    await second;
  });
});

describe("catalog store", () => {
  it("loads providers with health and refreshes on demand", async () => {
    const h = await boot();
    await vi.waitFor(() => expect(h.stores.catalog.getState().providersLoaded).toBe(true));
    expect(h.stores.catalog.getState().providers.map((provider) => provider.id)).toEqual([
      "fake",
      "cloud",
    ]);
    await h.stores.catalog.getState().loadProviders(true);
    expect(sent(h, "models_providers").at(-1)).toMatchObject({ refresh: true });
    expect(sent(h, "models_list").at(-1)).toMatchObject({ refresh: true });
  });

  it("only allows role edits when the server says canEdit", async () => {
    const h = await boot({ canEdit: true });
    await vi.waitFor(() => expect(h.stores.catalog.getState().canEdit).toBe(true));
    expect(await h.stores.catalog.getState().setRole("deep", "fake/thinker")).toBe(true);
    expect(sent(h, "models_set_role").at(-1)).toMatchObject({
      role: "deep",
      model: "fake/thinker",
    });
    expect(await h.stores.catalog.getState().setRole("embedding", null)).toBe(true);
    expect(h.stores.catalog.getState().restartRequired).toBe(true);
    expect(await h.stores.catalog.getState().setRole("deep", "fake/text-only")).toBe(false);
    expect(h.stores.catalog.getState().roleError).toBe("That model cannot be used for this role.");
  });
});

describe("subagents store", () => {
  const run = (id: string, extra: Record<string, unknown> = {}) => ({
    runId: id,
    agent: "researcher",
    status: "running",
    mode: "background",
    task: `task ${id}`,
    createdAt: 1_766_200_000_000,
    usage: { promptTokens: 1, completionTokens: 2 },
    ...extra,
  });
  const event = (id: string, extra: Record<string, unknown>) => ({
    type: "subagent_event",
    v: 1,
    event: "progress",
    runId: id,
    agent: "researcher",
    mode: "background",
    depth: 1,
    status: "running",
    timestamp: 1_766_200_005_000,
    ...extra,
  });

  it("lists runs, streams output and finishes them", async () => {
    const h = await boot({
      runs: [run("r1"), run("r0", { status: "succeeded", result: "ok", createdAt: 1 })],
    });
    await vi.waitFor(() => expect(h.stores.subagents.getState().order).toEqual(["r1", "r0"]));
    h.emit(event("r1", { delta: "Looking " }));
    h.emit(event("r1", { event: "tool_call", tool: "web_search", step: 2, delta: "up" }));
    const live = h.stores.subagents.getState().runs.r1;
    expect(live.output).toBe("Looking up");
    expect(live.tool).toBe("web_search");
    expect(live.step).toBe(2);
    expect(h.stores.subagents.getState().activeCount()).toBe(1);
    h.emit(event("r1", { event: "completed", status: "succeeded", result: "Done", durationMs: 5 }));
    const done = h.stores.subagents.getState().runs.r1;
    expect(done.status).toBe("succeeded");
    expect(done.result).toBe("Done");
    expect(done.tool).toBeUndefined();
    expect(h.stores.subagents.getState().activeCount()).toBe(0);
  });

  it("ignores events from a newer protocol version", async () => {
    const h = await boot({ runs: [run("r1")] });
    await vi.waitFor(() => expect(h.stores.subagents.getState().loaded).toBe(true));
    h.emit(event("r1", { v: 2, status: "failed", error: "new shape" }));
    h.emit(event("r9", { v: 2 }));
    expect(h.stores.subagents.getState().runs.r1.status).toBe("running");
    expect(h.stores.subagents.getState().runs.r9).toBeUndefined();
  });

  it("learns about unknown runs and sends a cancel", async () => {
    const h = await boot({ runs: [] });
    await vi.waitFor(() => expect(h.stores.subagents.getState().loaded).toBe(true));
    h.emit(event("r5", { event: "queued", status: "queued" }));
    expect(h.stores.subagents.getState().runs.r5.status).toBe("queued");
    expect(h.stores.subagents.getState().cancel("r5")).toBe(true);
    expect(sent(h, "subagent_cancel").at(-1)).toMatchObject({ runId: "r5" });
    h.emit(event("r5", { event: "cancelled", status: "cancelled" }));
    expect(h.stores.subagents.getState().cancelling).toEqual([]);
  });
});

describe("data store", () => {
  const memory = (id: string, content: string) => ({
    id,
    content,
    type: "fact",
    source: "chat",
    untrusted: false,
    pinned: false,
    tags: [],
    createdAt: 1_766_000_000_000,
    updatedAt: 1_766_000_000_000,
  });

  it("loads stats, searches and deletes memories", async () => {
    const h = await boot({
      memories: [memory("a", "Likes green tea"), memory("b", "Dentist on Friday")],
    });
    const data = h.stores.data;
    await data.getState().loadStats();
    expect(data.getState().stats?.memories.total).toBe(12);
    await data.getState().loadMemories(true);
    expect(data.getState().memories.map((item) => item.id)).toEqual(["a", "b"]);
    await data.getState().search("tea");
    expect(data.getState().memories.map((item) => item.id)).toEqual(["a"]);
    expect(sent(h, "memories_list").at(-1)).toMatchObject({ query: "tea" });
    expect(await data.getState().removeMemory("a")).toBe(true);
    expect(data.getState().memories).toEqual([]);
    expect(sent(h, "memory_delete").at(-1)).toMatchObject({ memoryId: "a" });
  });

  it("pages through memories", async () => {
    const many = Array.from({ length: 35 }, (_, index) => memory(`m${index}`, `fact ${index}`));
    const h = await boot({ memories: many });
    const data = h.stores.data;
    await data.getState().loadMemories(true);
    expect(data.getState().memories).toHaveLength(30);
    expect(data.getState().hasMore).toBe(true);
    await data.getState().loadMemories(false);
    expect(data.getState().memories).toHaveLength(35);
    expect(data.getState().hasMore).toBe(false);
  });

  it("explains an old server and a key without admin rights", async () => {
    const old = await boot({ unsupported: true });
    await old.stores.data.getState().loadStats();
    await old.stores.data.getState().loadMemories(true);
    expect(old.stores.data.getState().statsProblem).toBe("unsupported");
    expect(old.stores.data.getState().memoriesProblem).toBe("unsupported");
    old.stop();
    harness = null;

    const limited = await boot({ forbidden: true });
    await limited.stores.data.getState().loadStats();
    expect(limited.stores.data.getState().statsProblem).toBe("forbidden");
    expect(problemText("forbidden")).toMatch(/admin key/);
    expect(problemText("failed", "boom")).toBe("boom");
    expect(problemText(null)).toBeNull();
    expect(classify(new Error("x"))).toBe("failed");
    expect(
      classify(new ServerError({ type: "error", id: "1", code: "VALIDATION_ERROR", message: "m" })),
    ).toBe("unsupported");
  });

  it("exports every chat with its full history through the native side", async () => {
    const sessions = Array.from({ length: 120 }, (_, index) => ({
      sessionId: `s${index}`,
      title: `Chat ${index}`,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      preview: "hi",
    }));
    const h = await boot({
      sessions,
      history: {
        s0: [{ seq: 1, role: "user", content: "hello", createdAt: 5 }],
      },
    });
    const path = await h.stores.data.getState().exportChats();
    expect(path).toMatch(/Downloads\/jarvis-chats-.*\.json$/);
    expect(h.fake.saved).toHaveLength(1);
    const payload = JSON.parse(h.fake.saved[0].text) as {
      sessions: Array<{ sessionId: string; messages: unknown[] }>;
    };
    expect(payload.sessions).toHaveLength(120);
    expect(payload.sessions[0].messages).toHaveLength(1);
    expect(sent(h, "sessions_list")).toHaveLength(3);
    expect(h.stores.data.getState().lastExport).toBe(path);
    expect(exportFileName(new Date("2026-12-21T05:20:11.000Z"))).toBe(
      "jarvis-chats-2026-12-21T05-20-11.json",
    );
  });

  it("deletes every chat one by one", async () => {
    const sessions = ["a", "b", "c"].map((id) => ({
      sessionId: id,
      title: id,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      preview: "",
    }));
    const h = await boot({ sessions });
    expect(await h.stores.data.getState().clearChats()).toBe(3);
    expect(sent(h, "session_delete").map((frame) => frame.sessionId)).toEqual(["a", "b", "c"]);
  });
});

describe("agenda store", () => {
  it("loads the schedule and notices an old server", async () => {
    const h = await boot({
      tasks: [
        {
          id: "t1",
          instructions: "Water the plants",
          dueAt: 1_766_300_000_000,
          recurringEveryMs: 86_400_000,
          status: "pending",
          lastError: null,
        },
      ],
      events: [
        { id: "e1", title: "Standup", location: null, startAt: 1_766_290_000_000, endAt: null },
      ],
    });
    await vi.waitFor(() => expect(h.stores.agenda.getState().loaded).toBe(true));
    expect(h.stores.agenda.getState().tasks[0].instructions).toBe("Water the plants");
    expect(h.stores.agenda.getState().events[0].title).toBe("Standup");
    h.stop();
    harness = null;

    const old = await boot({ unsupported: true });
    await vi.waitFor(() => expect(old.stores.agenda.getState().loaded).toBe(true));
    expect(old.stores.agenda.getState().unsupported).toBe(true);
  });
});

describe("proactive notifications", () => {
  const entry = {
    id: "p1",
    title: "Morning brief",
    firedAt: 1_766_200_000_000,
    status: "ok",
    content: "Three meetings today.",
  };

  it("keeps a recent list and notifies when the window is in the background", async () => {
    const h = await boot();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    h.emit({ type: "proactive_message", message: entry });
    expect(h.stores.proactive.getState().recent.map((item) => item.id)).toEqual(["p1"]);
    expect(h.notifications).toEqual([{ title: "Morning brief", body: "Three meetings today." }]);
    vi.restoreAllMocks();
  });

  it("stays quiet when notifications are off or the window has focus", async () => {
    const h = await boot();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    h.emit({ type: "proactive_message", message: entry });
    expect(h.notifications).toEqual([]);
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    h.ui.getState().setNotifications(false);
    h.emit({ type: "proactive_message", message: { ...entry, id: "p2" } });
    expect(h.notifications).toEqual([]);
    vi.restoreAllMocks();
  });
});
