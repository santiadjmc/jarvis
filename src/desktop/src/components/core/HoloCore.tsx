import { useEffect, useRef } from "react";
import { createFrameLoop } from "@/lib/frameLoop";
import { CORE_LOOKS, type CoreState } from "@/lib/coreState";
import type { CoreIntensity } from "@/lib/platform";
import { frameRateFor } from "./frameRate";
import { createRenderer, type CoreRenderer } from "./renderer";
import { useCoreActive } from "./useCoreActive";

export interface HoloCoreProps {
  state: CoreState;
  intensity: CoreIntensity;
  level?: number;
  paused?: boolean;
  label?: string;
  className?: string;
  onFps?(fps: number): void;
}

const MAX_DPR = 2;

export function HoloCore({
  state,
  intensity,
  level = 0,
  paused = false,
  label,
  className,
  onFps,
}: HoloCoreProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const renderer = useRef<CoreRenderer | null>(null);
  const live = useRef({ state, intensity, level });
  const fpsSink = useRef(onFps);
  const active = useCoreActive();
  const animate = active && !paused && intensity !== "off";

  useEffect(() => {
    live.current = { state, intensity, level };
    fpsSink.current = onFps;
  });

  useEffect(() => {
    const element = canvas.current;
    const box = wrap.current;
    if (!element || !box) return;
    const made = createRenderer(element);
    renderer.current = made;
    if (!made) return;
    const fit = () => {
      const rect = box.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
      made.resize(rect.width, rect.height, dpr);
      made.draw({ ...live.current, dt: 0 });
    };
    fit();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fit);
    observer?.observe(box);
    return () => {
      observer?.disconnect();
      renderer.current = null;
    };
  }, []);

  useEffect(() => {
    renderer.current?.draw({ state, intensity, level, dt: 0 });
  }, [state, intensity, level, animate]);

  useEffect(() => {
    const made = renderer.current;
    if (!made || !animate) {
      fpsSink.current?.(0);
      return;
    }
    let frames = 0;
    let windowStart = 0;
    const loop = createFrameLoop({
      fps: () => frameRateFor(live.current.state, live.current.intensity, live.current.level),
      draw(time, step) {
        made.draw({ ...live.current, dt: step });
        frames += 1;
        if (windowStart === 0) windowStart = time;
        const elapsed = time - windowStart;
        if (elapsed >= 1000) {
          fpsSink.current?.(Math.round((frames * 1000) / elapsed));
          frames = 0;
          windowStart = time;
        }
      },
    });
    loop.start();
    return () => {
      loop.stop();
      fpsSink.current?.(0);
    };
  }, [animate]);

  return (
    <div
      ref={wrap}
      className={className ? `holo-core ${className}` : "holo-core"}
      role="img"
      aria-label={label ?? `Jarvis core: ${CORE_LOOKS[state].label}`}
      data-state={state}
      data-intensity={intensity}
      data-animating={animate ? "true" : "false"}
    >
      <canvas ref={canvas} className="holo-core__canvas" />
    </div>
  );
}
