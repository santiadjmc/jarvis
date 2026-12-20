import assert from "node:assert/strict";
import test from "node:test";
import { FloodGuard, floodLimits, peekId, peekType } from "../server/ws/floodControl";
import { ConversationQueue } from "../ai/ConversationQueue";

test("limits default to 20 frames/s, a burst of 60 and 4 turns, and are configurable", () => {
    assert.deepEqual(floodLimits({}), { ratePerSecond: 20, burst: 60, maxTurns: 4 });
    assert.deepEqual(floodLimits({ JARVIS_WS_RATE_PER_SEC: "5", JARVIS_WS_RATE_BURST: "8", JARVIS_WS_MAX_TURNS: "1" }), { ratePerSecond: 5, burst: 8, maxTurns: 1 });
    assert.equal(floodLimits({ JARVIS_WS_RATE_PER_SEC: "50", JARVIS_WS_RATE_BURST: "10" }).burst, 50);
    assert.deepEqual(floodLimits({ JARVIS_WS_RATE_PER_SEC: "x", JARVIS_WS_MAX_TURNS: "-2" }), { ratePerSecond: 20, burst: 60, maxTurns: 4 });
});

test("the token bucket allows a burst, rejects the excess and refills over time", () => {
    let now = 0;
    const guard = new FloodGuard({ ratePerSecond: 2, burst: 4, maxTurns: 4 }, () => now);
    for (let i = 0; i < 4; i++) assert.equal(guard.check().action, "allow");
    const rejected = guard.check();
    assert.equal(rejected.action, "reject");
    assert.ok(rejected.action === "reject" && rejected.retryAfterMs > 0 && rejected.reply);
    now += 1000;
    assert.equal(guard.check().action, "allow");
    assert.equal(guard.check().action, "allow");
    assert.equal(guard.check().action, "reject");
});

test("control frames pass while flooded and rejection replies are throttled to one per second", () => {
    let now = 0;
    const guard = new FloodGuard({ ratePerSecond: 1, burst: 2, maxTurns: 4 }, () => now);
    guard.check(); guard.check();
    assert.equal(guard.check("ping").action, "allow");
    assert.equal(guard.check("cancel").action, "allow");
    assert.equal(guard.check("tool_response").action, "allow");
    const first = guard.check("chat");
    const second = guard.check("chat");
    assert.ok(first.action === "reject" && first.reply);
    assert.ok(second.action === "reject" && !second.reply);
    now += 1200;
    guard.check(); 
    const later = guard.check("chat");
    assert.ok(later.action === "reject" && later.reply);
});

test("a sustained flood is closed and a rate of 0 disables the guard", () => {
    const guard = new FloodGuard({ ratePerSecond: 1, burst: 2, maxTurns: 4 }, () => 0);
    let closed = false;
    for (let i = 0; i < 20 && !closed; i++) closed = guard.check("chat").action === "close";
    assert.equal(closed, true);
    assert.equal(guard.check("chat").action, "drop");
    const off = new FloodGuard({ ratePerSecond: 0, burst: 0, maxTurns: 4 });
    assert.equal(off.enabled, false);
    for (let i = 0; i < 1000; i++) assert.equal(off.check("chat").action, "allow");
});

test("frame type and request id are read from the head of the raw frame", () => {
    assert.equal(peekType('{"type":"chat","id":"abc","content":"x"}'), "chat");
    assert.equal(peekType('{ "id": "a", "type" : "cancel" }'), "cancel");
    assert.equal(peekType("not json"), undefined);
    assert.equal(peekId('{"type":"chat","id":"abc-123","content":"x"}'), "abc-123");
    assert.equal(peekId('{"type":"chat"}'), undefined);
});

test("the queue counts running and waiting turns per client", async () => {
    const queue = new ConversationQueue(() => 5);
    let releaseA!: () => void;
    const gateA = new Promise<void>(r => { releaseA = r; });
    let releaseB!: () => void;
    const gateB = new Promise<void>(r => { releaseB = r; });
    const a = queue.enqueue("lane-1", "r1", "client-1", () => gateA);
    const queued = queue.enqueue("lane-1", "r2", "client-1", async () => {});
    const b = queue.enqueue("lane-2", "r3", "client-2", () => gateB);
    assert.equal(queue.clientCount("client-1"), 2);
    assert.equal(queue.clientCount("client-2"), 1);
    assert.equal(queue.clientCount("nobody"), 0);
    releaseA();
    await (a as any).done;
    await (queued as any).done;
    assert.equal(queue.clientCount("client-1"), 0);
    releaseB();
    await (b as any).done;
    assert.equal(queue.clientCount("client-2"), 0);
});
