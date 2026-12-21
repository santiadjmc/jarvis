import {
  resolvePerformance,
  resolveReducedMotion,
  resolveCoreIntensity,
  type CoreIntensity,
} from "@/lib/platform";
import { useConnection, useUi } from "@/state/context";
import { useSystemReducedMotion } from "./useReducedMotion";

export function useCoreIntensity(): CoreIntensity {
  const preference = useUi((state) => state.coreIntensity);
  const performance = useUi((state) => state.performance);
  const motion = useUi((state) => state.motion);
  const platform = useConnection((state) => state.platform);
  const systemReduced = useSystemReducedMotion();
  return resolveCoreIntensity(
    preference,
    resolvePerformance(performance, platform),
    resolveReducedMotion(motion, systemReduced),
  );
}
