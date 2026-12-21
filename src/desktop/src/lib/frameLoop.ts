export interface FrameLoopDeps {
  request(callback: (time: number) => void): number;
  cancel(handle: number): void;
  setTimer(callback: () => void, ms: number): number;
  clearTimer(handle: number): void;
  now(): number;
}

export interface FrameLoopOptions {
  draw(time: number, step: number): void;
  fps(): number;
  degradeAfterMs?: number;
  slowFrameMs?: number;
}

export interface FrameLoop {
  start(): void;
  stop(): void;
  running(): boolean;
  scale(): number;
}

const browserDeps: FrameLoopDeps = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
  setTimer: (callback, ms) => window.setTimeout(callback, ms),
  clearTimer: (handle) => window.clearTimeout(handle),
  now: () => performance.now(),
};

const WAKE_EARLY_MS = 3;
const VSYNC_BOUND_FPS = 45;

export function createFrameLoop(
  options: FrameLoopOptions,
  deps: FrameLoopDeps = browserDeps,
): FrameLoop {
  const degradeAfter = options.degradeAfterMs ?? 1000;
  const slowFrame = options.slowFrameMs ?? 20;
  let live = false;
  let frame: number | null = null;
  let timer: number | null = null;
  let last = -Infinity;
  let slowSince: number | null = null;
  let halved = false;

  const interval = () => 1000 / (Math.max(1, options.fps()) / (halved ? 2 : 1));

  const schedule = () => {
    if (!live) return;
    const wait = interval() - (deps.now() - last) - WAKE_EARLY_MS;
    if (wait > 1 && interval() > 1000 / VSYNC_BOUND_FPS) {
      timer = deps.setTimer(() => {
        timer = null;
        if (live) frame = deps.request(tick);
      }, wait);
    } else {
      frame = deps.request(tick);
    }
  };

  const tick = (time: number) => {
    frame = null;
    if (!live) return;
    const gap = Number.isFinite(last) ? time - last : 0;
    const step = Number.isFinite(last) ? Math.min(gap, 100) : interval();
    const late = gap > interval() * 1.6 + 10;
    last = time;
    const started = deps.now();
    options.draw(time, step);
    const cost = deps.now() - started;
    if (cost > slowFrame || late) {
      slowSince ??= time;
      if (!halved && time - slowSince >= degradeAfter) halved = true;
    } else {
      slowSince = null;
    }
    schedule();
  };

  return {
    start() {
      if (live) return;
      live = true;
      last = -Infinity;
      slowSince = null;
      frame = deps.request(tick);
    },
    stop() {
      live = false;
      if (frame !== null) deps.cancel(frame);
      if (timer !== null) deps.clearTimer(timer);
      frame = null;
      timer = null;
    },
    running: () => live,
    scale: () => (halved ? 0.5 : 1),
  };
}
