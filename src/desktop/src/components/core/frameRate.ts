import { CORE_LOOKS, type CoreState } from "@/lib/coreState";
import type { CoreIntensity } from "@/lib/platform";

export const REDUCED_FPS_CAP = 24;
export const REDUCED_IDLE_FPS = 5;

export function frameRateFor(state: CoreState, intensity: CoreIntensity, level: number): number {
  const base = level > 0.02 ? 60 : CORE_LOOKS[state].fps;
  if (intensity !== "reduced") return base;
  return Math.min(base, base <= 15 ? REDUCED_IDLE_FPS : REDUCED_FPS_CAP);
}
