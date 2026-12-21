import { vi } from "vitest";
import { describe, expect, it } from "vitest";
import { createFakeBridge, status, type FakeOptions } from "@/test/fakeBridge";
import { createConnectionStore } from "./connectionStore";

function setup(options: FakeOptions = {}) {
  const fake = createFakeBridge(options);
  const store = createConnectionStore(fake.bridge);
  return { fake, store, state: () => store.getState() };
}

async function connected(ctx: ReturnType<typeof setup>) {
  ctx.fake.open();
  await vi.waitFor(() => expect(ctx.state().phase).toBe("connected"));
}

describe("boot", () => {
  it("goes to setup when nothing is saved", async () => {
    const ctx = setup();
    expect(ctx.state().phase).toBe("booting");
    await ctx.state().boot();
    expect(ctx.state().phase).toBe("needs-setup");
    expect(ctx.state().platform).toBe("linux");
    expect(ctx.fake.mocks.connect).not.toHaveBeenCalled();
  });

  it("auto-connects with the saved server and keeps retrying", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    await ctx.state().boot();
    expect(ctx.state().phase).toBe("connecting");
    expect(ctx.fake.requests).toEqual([{ retryInitial: true }]);
    await connected(ctx);
    expect(ctx.state().connected?.clientId).toBe("client-1");
    expect(ctx.state().connected?.features).toEqual(["chat", "voice"]);
    expect(ctx.fake.mocks.persist).not.toHaveBeenCalled();
  });

  it("asks for setup and explains when the keychain cannot be read", async () => {
    const ctx = setup({
      stored: { url: "ws://nas:3000/ws", hasKey: false, keychainError: "no secure keychain" },
    });
    await ctx.state().boot();
    expect(ctx.state().phase).toBe("needs-setup");
    expect(ctx.state().failure?.category).toBe("keychain");
    expect(ctx.state().url).toBe("ws://nas:3000/ws");
  });

  it("only has a url but no key: stays in setup", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: false } });
    await ctx.state().boot();
    expect(ctx.state().phase).toBe("needs-setup");
  });
});

describe("connecting from the setup form", () => {
  it("passes the credentials once, without retrying, and remembers them after the greeting", async () => {
    const ctx = setup();
    await ctx.state().boot();
    await ctx.state().connectWith("nas:3000", "jvs_key");
    expect(ctx.fake.requests).toEqual([{ url: "nas:3000", key: "jvs_key", retryInitial: false }]);
    expect(ctx.state().phase).toBe("connecting");
    expect(ctx.fake.mocks.persist).not.toHaveBeenCalled();
    await connected(ctx);
    await vi.waitFor(() => expect(ctx.fake.mocks.persist).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(ctx.state().hasStoredKey).toBe(true));
    expect(ctx.state().persistWarning).toBeNull();
  });

  it("stays connected but warns when the key cannot be saved", async () => {
    const ctx = setup({
      persistError: { code: "keychain_unavailable", message: "no secure keychain is available" },
    });
    await ctx.state().boot();
    await ctx.state().connectWith("nas:3000", "jvs_key");
    await connected(ctx);
    await vi.waitFor(() => expect(ctx.state().persistWarning).toMatch(/keychain/));
    expect(ctx.state().phase).toBe("connected");
    expect(ctx.state().hasStoredKey).toBe(false);
    ctx.state().dismissPersistWarning();
    expect(ctx.state().persistWarning).toBeNull();
  });

  it("surfaces an invalid address from the native side", async () => {
    const ctx = setup({ connectError: { code: "invalid_url", message: "unsupported scheme" } });
    await ctx.state().boot();
    await ctx.state().connectWith("ftp://x", "k");
    expect(ctx.state().phase).toBe("needs-setup");
    expect(ctx.state().failure?.category).toBe("invalid-address");
  });

  it.each([
    [4003, "Invalid API key", "invalid-key"],
    [4003, "Origin not allowed", "origin"],
    [4001, "Missing API key", "missing-key"],
    [4002, "Too many failed attempts, slow down", "lockout"],
    [4008, "Rate limit exceeded", "rate-limit"],
  ])("maps close %i (%s) to %s", async (code, reason, category) => {
    const ctx = setup();
    await ctx.state().boot();
    await ctx.state().connectWith("nas:3000", "bad");
    ctx.fake.emitStatus({ state: "open" });
    ctx.fake.emitStatus({ state: "closed", code, reason });
    expect(ctx.state().phase).toBe("failed");
    expect(ctx.state().failure?.category).toBe(category);
    expect(ctx.fake.mocks.persist).not.toHaveBeenCalled();
  });

  it("explains an unreachable server and never saves the key", async () => {
    const ctx = setup();
    await ctx.state().boot();
    await ctx.state().connectWith("nas:3000", "key");
    ctx.fake.emitStatus({ state: "closed", failure: "refused", detail: "connection refused" });
    expect(ctx.state().phase).toBe("failed");
    expect(ctx.state().failure?.category).toBe("unreachable");
    expect(ctx.fake.mocks.persist).not.toHaveBeenCalled();
  });
});

describe("reconnecting", () => {
  it("drops to reconnecting and recovers on a fresh greeting", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    await ctx.state().boot();
    await connected(ctx);
    const first = ctx.state().client;
    ctx.fake.emitStatus({
      state: "reconnecting",
      code: 1006,
      attempt: 1,
      delayMs: 500,
      willReconnect: true,
      failure: "dropped",
    });
    expect(ctx.state().phase).toBe("reconnecting");
    expect(ctx.state().connected).toBeNull();
    expect(ctx.state().attempt).toBe(1);
    expect(ctx.state().retryInMs).toBe(500);
    expect(ctx.state().failure?.category).toBe("dropped");
    await vi.waitFor(() => expect(first?.state).toBe("closed"));
    ctx.fake.open();
    await vi.waitFor(() => expect(ctx.state().phase).toBe("connected"));
    expect(ctx.state().client).not.toBe(first);
    expect(ctx.state().attempt).toBe(0);
    expect(ctx.state().failure).toBeNull();
  });

  it("keeps the connecting phase while the first attempt is still in flight", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    await ctx.state().boot();
    ctx.fake.emitStatus({ state: "connecting" });
    expect(ctx.state().phase).toBe("connecting");
    ctx.fake.emitStatus({
      state: "reconnecting",
      attempt: 1,
      delayMs: 500,
      failure: "refused",
      willReconnect: true,
    });
    ctx.fake.emitStatus({ state: "connecting" });
    expect(ctx.state().phase).toBe("reconnecting");
  });
});

describe("frames and requests", () => {
  it("sends client messages through the native bridge", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    await ctx.state().boot();
    await connected(ctx);
    ctx.state().client?.send({ type: "cancel", requestId: "r1" });
    await vi.waitFor(() => expect(ctx.fake.sent).toHaveLength(1));
    expect(JSON.parse(ctx.fake.sent[0])).toMatchObject({ type: "cancel", requestId: "r1" });
  });

  it("counts frames that fail schema validation without breaking the session", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    await ctx.state().boot();
    await connected(ctx);
    ctx.fake.emit({ kind: "text", data: JSON.stringify({ type: "token", id: 5 }) });
    ctx.fake.emit({ kind: "text", data: "not json" });
    expect(ctx.state().invalidFrames).toBe(2);
    expect(ctx.state().phase).toBe("connected");
  });

  it("delivers valid server frames to subscribers", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    await ctx.state().boot();
    await connected(ctx);
    const seen: string[] = [];
    ctx.state().client?.on("token", (message) => seen.push(message.content));
    ctx.fake.emit({
      kind: "text",
      data: JSON.stringify({ type: "token", id: "t1", content: "hi", requestId: "r1" }),
    });
    expect(seen).toEqual(["hi"]);
  });

  it("ignores events from a replaced session", async () => {
    const ctx = setup();
    await ctx.state().boot();
    await ctx.state().connectWith("one:3000", "k1");
    const staleEmit = ctx.fake.handlers[0];
    await ctx.state().connectWith("two:3000", "k2");
    staleEmit({ kind: "status", ...status({ state: "closed", code: 4003, reason: "nope" }) });
    expect(ctx.state().phase).toBe("connecting");
  });
});

describe("leaving", () => {
  it("disconnects without treating it as a failure", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    await ctx.state().boot();
    await connected(ctx);
    await ctx.state().disconnect();
    expect(ctx.fake.mocks.disconnect).toHaveBeenCalled();
    expect(ctx.state().phase).toBe("disconnected");
    expect(ctx.state().failure).toBeNull();
    expect(ctx.state().hasStoredKey).toBe(true);
  });

  it("forgets the saved server", async () => {
    const ctx = setup({ stored: { url: "ws://nas:3000/ws", hasKey: true } });
    await ctx.state().boot();
    await connected(ctx);
    await ctx.state().forget();
    expect(ctx.fake.mocks.forget).toHaveBeenCalled();
    expect(ctx.state().phase).toBe("needs-setup");
    expect(ctx.state().url).toBeNull();
    expect(ctx.state().hasStoredKey).toBe(false);
  });
});
