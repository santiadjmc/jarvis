import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, defaultReplies, type Harness } from "@/test/harness";
import { mergePage, pinProactive, sortSessions } from "./sessionsStore";

let harness: Harness | null = null;

afterEach(() => {
  harness?.stop();
  harness = null;
});

function session(id: string, updatedAt: number, extra: Record<string, unknown> = {}) {
  return {
    sessionId: id,
    title: `Chat ${id}`,
    createdAt: updatedAt,
    updatedAt,
    messageCount: 2,
    preview: "",
    ...extra,
  };
}

function pages(all: ReturnType<typeof session>[], size: number) {
  return (frame: Record<string, unknown>) => {
    if (frame.type === "sessions_list") {
      const query = frame.query as string | undefined;
      const filtered = query ? all.filter((entry) => entry.title.includes(query)) : all;
      const start = frame.before ? Number(frame.before) : 0;
      const slice = filtered.slice(start, start + size);
      const next = start + size < filtered.length ? String(start + size) : undefined;
      return [
        {
          type: "sessions_list_result",
          id: "l",
          requestId: frame.id,
          sessions: slice,
          ...(next ? { nextCursor: next } : {}),
        },
      ];
    }
    return defaultReplies(frame);
  };
}

async function setup(all: ReturnType<typeof session>[], size = 2) {
  harness = await createHarness({ autoReply: pages(all, size) });
  await vi.waitFor(() => expect(harness!.stores.sessions.getState().loaded).toBe(true));
  return harness;
}

describe("pagination", () => {
  it("loads the first page then appends the next with the cursor", async () => {
    const h = await setup([session("a", 50), session("b", 40), session("c", 30), session("d", 20)]);
    const sessions = h.stores.sessions;
    expect(sessions.getState().items.map((item) => item.sessionId)).toEqual(["a", "b"]);
    expect(sessions.getState().nextCursor).toBe("2");
    await sessions.getState().loadMore();
    expect(sessions.getState().items.map((item) => item.sessionId)).toEqual(["a", "b", "c", "d"]);
    expect(sessions.getState().nextCursor).toBeNull();
    const asked = h.fake.sentFrames().filter((frame) => frame.type === "sessions_list");
    expect(asked.map((frame) => frame.before)).toEqual([undefined, "2"]);
  });

  it("does not ask again once the end is reached", async () => {
    const h = await setup([session("a", 50)]);
    const before = h.fake.sent.length;
    await h.stores.sessions.getState().loadMore();
    expect(h.fake.sent.length).toBe(before);
  });

  it("deduplicates sessions that appear on two pages", () => {
    const merged = mergePage(
      [session("a", 50), session("b", 40)],
      [session("b", 40), session("c", 30)],
    );
    expect(merged.map((item) => item.sessionId)).toEqual(["a", "b", "c"]);
  });

  it("keeps the newer copy when a page is stale", () => {
    const merged = mergePage([session("a", 90)], [session("a", 10)]);
    expect(merged[0].updatedAt).toBe(90);
  });

  it("pins the Jarvis session to the top", () => {
    const items = [
      session("a", 9),
      session("b", 8),
      session("jarvis-proactive", 1),
      session("c", 0),
    ];
    expect(pinProactive(items).map((item) => item.sessionId)).toEqual([
      "jarvis-proactive",
      "a",
      "b",
      "c",
    ]);
    expect(pinProactive([session("a", 9)])).toHaveLength(1);
  });

  it("sorts newest first", () => {
    expect(
      sortSessions([session("a", 1), session("b", 3), session("c", 2)]).map(
        (item) => item.sessionId,
      ),
    ).toEqual(["b", "c", "a"]);
  });
});

describe("search", () => {
  it("restarts from the first page with the query", async () => {
    const h = await setup([session("a", 50), session("b", 40, { title: "Lisbon trip" })]);
    await h.stores.sessions.getState().setQuery("Lisbon");
    expect(h.stores.sessions.getState().items.map((item) => item.sessionId)).toEqual(["b"]);
    const last = h.fake
      .sentFrames()
      .filter((frame) => frame.type === "sessions_list")
      .at(-1)!;
    expect(last.query).toBe("Lisbon");
    expect(last.before).toBeUndefined();
    await h.stores.sessions.getState().setQuery("");
    expect(h.stores.sessions.getState().items).toHaveLength(2);
  });

  it("does not add unknown sessions from live updates while searching", async () => {
    const h = await setup([session("a", 50)]);
    await h.stores.sessions.getState().setQuery("zzz");
    h.emit({
      type: "session_updated",
      sessionId: "new",
      title: "New",
      updatedAt: 99,
      messageCount: 1,
    });
    expect(h.stores.sessions.getState().items.some((item) => item.sessionId === "new")).toBe(false);
  });
});

describe("live updates", () => {
  it("moves an updated session to the top and renames it", async () => {
    const h = await setup([session("a", 50), session("b", 40)]);
    h.emit({
      type: "session_updated",
      sessionId: "b",
      title: "Renamed",
      updatedAt: 90,
      messageCount: 5,
    });
    const items = h.stores.sessions.getState().items;
    expect(items.map((item) => item.sessionId)).toEqual(["b", "a"]);
    expect(items[0]).toMatchObject({ title: "Renamed", messageCount: 5 });
  });

  it("adds a new session when it first appears", async () => {
    const h = await setup([session("a", 50)]);
    h.emit({
      type: "session_updated",
      sessionId: "fresh",
      title: "Fresh chat",
      updatedAt: 99,
      messageCount: 1,
    });
    expect(h.stores.sessions.getState().items[0].sessionId).toBe("fresh");
  });

  it("removes a deleted session", async () => {
    const h = await setup([session("a", 50), session("b", 40)]);
    h.emit({ type: "session_deleted", sessionId: "a" });
    expect(h.stores.sessions.getState().items.map((item) => item.sessionId)).toEqual(["b"]);
  });
});

describe("rename and delete", () => {
  it("renames through the server and shows the stored title", async () => {
    const h = await setup([session("a", 50)]);
    const reply = h.stores.sessions.getState().rename("a", "  Trip planning  ");
    await vi.waitFor(() =>
      expect(h.fake.sentFrames().some((frame) => frame.type === "session_rename")).toBe(true),
    );
    const frame = h.fake.sentFrames().find((entry) => entry.type === "session_rename")!;
    expect(frame.title).toBe("Trip planning");
    h.emit({
      type: "session_rename_result",
      requestId: frame.id,
      sessionId: "a",
      title: "Trip planning",
    });
    expect(await reply).toBe(true);
    expect(h.stores.sessions.getState().items[0].title).toBe("Trip planning");
    expect(h.stores.sessions.getState().busy).toEqual({});
  });

  it("reports a failed rename and leaves the title alone", async () => {
    const h = await setup([session("a", 50)]);
    const reply = h.stores.sessions.getState().rename("a", "New");
    await vi.waitFor(() =>
      expect(h.fake.sentFrames().some((frame) => frame.type === "session_rename")).toBe(true),
    );
    const frame = h.fake.sentFrames().find((entry) => entry.type === "session_rename")!;
    h.emit({ type: "error", requestId: frame.id, code: "CONVERSATION_NOT_FOUND", message: "gone" });
    expect(await reply).toBe(false);
    expect(h.stores.sessions.getState().items[0].title).toBe("Chat a");
  });

  it("ignores an empty title", async () => {
    const h = await setup([session("a", 50)]);
    expect(await h.stores.sessions.getState().rename("a", "   ")).toBe(false);
  });

  it("deletes through the server and drops the row", async () => {
    const h = await setup([session("a", 50), session("b", 40)]);
    const reply = h.stores.sessions.getState().remove("a");
    await vi.waitFor(() =>
      expect(h.fake.sentFrames().some((frame) => frame.type === "session_delete")).toBe(true),
    );
    const frame = h.fake.sentFrames().find((entry) => entry.type === "session_delete")!;
    expect(h.stores.sessions.getState().busy).toEqual({ a: "deleting" });
    h.emit({ type: "session_delete_result", requestId: frame.id, sessionId: "a", deleted: true });
    expect(await reply).toBe(true);
    expect(h.stores.sessions.getState().items.map((item) => item.sessionId)).toEqual(["b"]);
  });
});
