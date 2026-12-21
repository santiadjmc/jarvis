export type Platform = "windows" | "macos" | "linux" | "other";

export function normalisePlatform(value: string | undefined | null): Platform {
  switch (value) {
    case "windows":
      return "windows";
    case "macos":
      return "macos";
    case "linux":
      return "linux";
    default:
      return "other";
  }
}

export type PerformanceMode = "auto" | "full" | "lite" | "off";
export type ResolvedPerformance = "full" | "lite" | "off";
export type MotionPreference = "system" | "reduced" | "full";

export const PERFORMANCE_MODES: readonly PerformanceMode[] = ["auto", "full", "lite", "off"];
export const MOTION_PREFERENCES: readonly MotionPreference[] = ["system", "reduced", "full"];

export function resolvePerformance(mode: PerformanceMode, platform: Platform): ResolvedPerformance {
  if (mode !== "auto") return mode;
  return platform === "linux" ? "lite" : "full";
}

export function resolveReducedMotion(
  preference: MotionPreference,
  systemReduced: boolean,
): boolean {
  if (preference === "system") return systemReduced;
  return preference === "reduced";
}

export type CoreIntensity = "full" | "reduced" | "off";
export const CORE_INTENSITIES: readonly CoreIntensity[] = ["full", "reduced", "off"];

export function resolveCoreIntensity(
  preference: CoreIntensity,
  performance: ResolvedPerformance,
  reducedMotion: boolean,
): CoreIntensity {
  if (reducedMotion || performance === "off") return "off";
  if (performance === "lite" && preference === "full") return "reduced";
  return preference;
}
