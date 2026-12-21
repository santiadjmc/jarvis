import { describe, expect, it, vi } from "vitest";
import { createFrameLoop, type FrameLoopDeps } from "./frameLoop";

function fakeClock() {
  let now = 0;
  let next = 1;
  const frames = new Map<number, (time: number) => void>();
  const timers = new Map<number, { at: number; run: () => void }>();
  const stats = { frames: 0, timers: 0 };
  const deps: FrameLoopDeps = {
    request(callback) {
      stats.frames += 1;
      frames.set(next, callback);
      return next++;
    },
    cancel: (handle) => void frames.delete(handle),
    setTimer(callback, ms) {
      stats.timers += 1;
      timers.set(next, { at: now + ms, run: callback });
      return next++;
    },
    clearTimer: (handle) => void timers.delete(handle),
    now: () => now,
  };
  const advance = (ms: number) => {
    const end = now + ms;
    const vsync = 1000 / 60;
    let nextVsync = Math.ceil(now / vsync) * vsync;
    while (nextVsync <= end) {
      for (const [handle, timer] of [...timers]) {
        if (timer.at <= nextVsync) {
          timers.delete(handle);
          now = Math.max(now, timer.at);
          timer.run();
        }
      }
      now = nextVsync;
      const due = [...frames.entries()];
      frames.clear();
      due.forEach(([, callback]) => callback(now));
      nextVsync += vsync;
    }
    now = Math.max(now, end);
  };
  return {
    deps,
    advance,
    stats,
    spend: (ms: number) => void (now += ms),
    pending: () => frames.size + timers.size,
  };
}

describe("frame loop", () => {
  it("draws at the requested fps and wakes only that often", () => {
    const clock = fakeClock();
    const draw = vi.fn();
    createFrameLoop({ draw, fps: () => 10 }, clock.deps).start();
    clock.advance(2000);
    expect(draw.mock.calls.length).toBeGreaterThanOrEqual(18);
    expect(draw.mock.calls.length).toBeLessThanOrEqual(21);
    expect(clock.stats.frames).toBeLessThanOrEqual(22);
  });

  it("draws every frame at 60 fps without timers", () => {
    const clock = fakeClock();
    const draw = vi.fn();
    createFrameLoop({ draw, fps: () => 60 }, clock.deps).start();
    clock.advance(1000);
    expect(draw.mock.calls.length).toBeGreaterThanOrEqual(58);
    expect(clock.stats.timers).toBe(0);
  });

  it("follows a changing target rate", () => {
    const clock = fakeClock();
    let rate = 10;
    const draw = vi.fn();
    createFrameLoop({ draw, fps: () => rate }, clock.deps).start();
    clock.advance(1000);
    const slow = draw.mock.calls.length;
    rate = 60;
    clock.advance(1000);
    expect(draw.mock.calls.length - slow).toBeGreaterThan(50);
  });

  it("stops completely and is safe to start twice", () => {
    const clock = fakeClock();
    const draw = vi.fn();
    const loop = createFrameLoop({ draw, fps: () => 10 }, clock.deps);
    loop.start();
    loop.start();
    clock.advance(500);
    const seen = draw.mock.calls.length;
    expect(loop.running()).toBe(true);
    loop.stop();
    expect(loop.running()).toBe(false);
    expect(clock.pending()).toBe(0);
    clock.advance(500);
    expect(draw.mock.calls.length).toBe(seen);
  });

  it("halves its rate after a second of slow frames", () => {
    const clock = fakeClock();
    const draw = vi.fn(() => clock.spend(22));
    const loop = createFrameLoop({ draw, fps: () => 60 }, clock.deps);
    loop.start();
    clock.advance(1500);
    expect(loop.scale()).toBe(0.5);
    const before = draw.mock.calls.length;
    clock.advance(1000);
    expect(draw.mock.calls.length - before).toBeLessThanOrEqual(36);
  });
});

describe("frame loop under load", () => {
  it("halves its rate when frames keep arriving late", () => {
    const clock = fakeClock();
    const draw = vi.fn();
    const loop = createFrameLoop({ draw, fps: () => 60 }, clock.deps);
    loop.start();
    const advance = clock.advance;
    for (let index = 0; index < 40; index += 1) {
      clock.spend(60);
      advance(17);
    }
    expect(loop.scale()).toBe(0.5);
  });
});
