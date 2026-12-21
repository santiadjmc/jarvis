import { describe, expect, it } from "vitest";
import {
  normalisePlatform,
  resolveCoreIntensity,
  resolvePerformance,
  resolveReducedMotion,
} from "./platform";
import { DEFAULT_PREFS, sanitisePrefs } from "./prefs";

describe("performance mode", () => {
  it("defaults Auto to Lite on Linux and Full elsewhere", () => {
    expect(resolvePerformance("auto", "linux")).toBe("lite");
    expect(resolvePerformance("auto", "windows")).toBe("full");
    expect(resolvePerformance("auto", "macos")).toBe("full");
  });

  it("honours an explicit choice on every platform", () => {
    expect(resolvePerformance("full", "linux")).toBe("full");
    expect(resolvePerformance("off", "macos")).toBe("off");
    expect(resolvePerformance("lite", "windows")).toBe("lite");
  });
});

describe("motion preference", () => {
  it("follows the system unless overridden", () => {
    expect(resolveReducedMotion("system", true)).toBe(true);
    expect(resolveReducedMotion("system", false)).toBe(false);
    expect(resolveReducedMotion("reduced", false)).toBe(true);
    expect(resolveReducedMotion("full", true)).toBe(false);
  });
});

describe("platform and prefs", () => {
  it("normalises platform names", () => {
    expect(normalisePlatform("windows")).toBe("windows");
    expect(normalisePlatform("macos")).toBe("macos");
    expect(normalisePlatform("linux")).toBe("linux");
    expect(normalisePlatform("freebsd")).toBe("other");
    expect(normalisePlatform(undefined)).toBe("other");
  });

  it("repairs invalid stored preferences", () => {
    expect(sanitisePrefs({ performance: "turbo", motion: 3 })).toEqual(DEFAULT_PREFS);
    expect(sanitisePrefs({ performance: "lite", motion: "reduced" })).toEqual({
      ...DEFAULT_PREFS,
      performance: "lite",
      motion: "reduced",
    });
    expect(sanitisePrefs({ insecureLan: true, notifications: false })).toEqual({
      ...DEFAULT_PREFS,
      insecureLan: true,
      notifications: false,
    });
    expect(sanitisePrefs({ insecureLan: "yes", notifications: 0 })).toEqual(DEFAULT_PREFS);
    expect(sanitisePrefs(null)).toEqual(DEFAULT_PREFS);
  });
});

describe("core intensity", () => {
  it("follows the preference when nothing restricts it", () => {
    expect(resolveCoreIntensity("full", "full", false)).toBe("full");
    expect(resolveCoreIntensity("reduced", "lite", false)).toBe("reduced");
    expect(resolveCoreIntensity("full", "lite", false)).toBe("reduced");
    expect(resolveCoreIntensity("off", "full", false)).toBe("off");
  });

  it("shows a still core for reduced motion or visual effects set to off", () => {
    expect(resolveCoreIntensity("full", "full", true)).toBe("off");
    expect(resolveCoreIntensity("reduced", "full", true)).toBe("off");
    expect(resolveCoreIntensity("full", "off", false)).toBe("off");
  });

  it("persists the setting and falls back to full", () => {
    expect(sanitisePrefs({ coreIntensity: "reduced" }).coreIntensity).toBe("reduced");
    expect(sanitisePrefs({ coreIntensity: "wild" }).coreIntensity).toBe("full");
    expect(sanitisePrefs({ showFrameRate: true }).showFrameRate).toBe(true);
    expect(sanitisePrefs({ showFrameRate: 1 }).showFrameRate).toBe(false);
  });
});
