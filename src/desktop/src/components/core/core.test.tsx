import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CORE_STATES } from "@/lib/coreState";
import { resolveCoreIntensity, resolvePerformance } from "@/lib/platform";
import { HoloCore } from "./HoloCore";
import { frameRateFor } from "./frameRate";
import { mix, parseHex, rgba } from "./renderer";

type Spy = ReturnType<typeof vi.fn>;

function fakeContext() {
  const target: Record<string, unknown> = {};
  return new Proxy(target, {
    get(obj, key) {
      if (key === "createRadialGradient") return () => ({ addColorStop: vi.fn() });
      if (!(key in obj)) obj[key as string] = vi.fn();
      return obj[key as string];
    },
    set(obj, key, value) {
      obj[key as string] = value;
      return true;
    },
  });
}

let raf: Spy;
let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  visibility = "visible";
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => fakeContext() as unknown as CanvasRenderingContext2D,
  );
  raf = vi.fn(() => 1);
  vi.stubGlobal("requestAnimationFrame", raf);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("HoloCore", () => {
  it("is labelled with its state so it is not conveyed by colour alone", () => {
    render(<HoloCore state="tool" intensity="full" />);
    expect(screen.getByRole("img", { name: "Jarvis core: Using a tool" })).toHaveAttribute(
      "data-state",
      "tool",
    );
  });

  it("runs an animation loop at full and reduced intensity", () => {
    const { unmount } = render(<HoloCore state="thinking" intensity="full" />);
    expect(raf).toHaveBeenCalled();
    expect(screen.getByRole("img")).toHaveAttribute("data-animating", "true");
    unmount();
    raf.mockClear();
    render(<HoloCore state="thinking" intensity="reduced" />);
    expect(raf).toHaveBeenCalled();
  });

  it("draws a still core without scheduling any frames when intensity is off", () => {
    render(<HoloCore state="idle" intensity="off" />);
    expect(raf).not.toHaveBeenCalled();
    expect(screen.getByRole("img")).toHaveAttribute("data-animating", "false");
  });

  it("does not animate while paused", () => {
    render(<HoloCore state="idle" intensity="full" paused />);
    expect(raf).not.toHaveBeenCalled();
  });

  it("stops when the window is hidden and resumes when it is shown again", () => {
    render(<HoloCore state="idle" intensity="full" />);
    expect(screen.getByRole("img")).toHaveAttribute("data-animating", "true");
    act(() => {
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByRole("img")).toHaveAttribute("data-animating", "false");
    act(() => {
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(screen.getByRole("img")).toHaveAttribute("data-animating", "true");
  });

  it("pauses after the window has been unfocused for a long time", () => {
    vi.useFakeTimers();
    try {
      render(<HoloCore state="idle" intensity="full" />);
      act(() => {
        window.dispatchEvent(new Event("blur"));
      });
      expect(screen.getByRole("img")).toHaveAttribute("data-animating", "true");
      act(() => {
        vi.advanceTimersByTime(31_000);
      });
      expect(screen.getByRole("img")).toHaveAttribute("data-animating", "false");
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(screen.getByRole("img")).toHaveAttribute("data-animating", "true");
    } finally {
      vi.useRealTimers();
    }
  });

  it("survives a canvas without a 2d context", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
    render(<HoloCore state="idle" intensity="full" />);
    expect(screen.getByRole("img")).toBeInTheDocument();
  });
});

describe("frame rate", () => {
  it("runs every animated state at full rate", () => {
    expect(frameRateFor("idle", "full", 0)).toBe(60);
    expect(frameRateFor("approval", "full", 0)).toBe(60);
    expect(frameRateFor("error", "full", 0)).toBe(60);
    expect(frameRateFor("offline", "full", 0)).toBe(30);
    expect(frameRateFor("thinking", "full", 0)).toBe(60);
    expect(frameRateFor("idle", "full", 0.4)).toBe(60);
  });

  it("keeps every animated state at 30 fps or more when reduced", () => {
    for (const state of CORE_STATES) {
      expect(frameRateFor(state, "reduced", 0)).toBeGreaterThanOrEqual(30);
    }
    expect(frameRateFor("idle", "reduced", 0)).toBe(30);
    expect(frameRateFor("thinking", "reduced", 0)).toBe(30);
    expect(frameRateFor("offline", "reduced", 0)).toBe(30);
  });

  it("gives Performance Full on Linux 60 fps at idle", () => {
    const performance = resolvePerformance("full", "linux");
    const intensity = resolveCoreIntensity("full", performance, false);
    expect(intensity).toBe("full");
    expect(frameRateFor("idle", intensity, 0)).toBe(60);
  });

  it("gives Linux auto at least 30 fps at idle", () => {
    const performance = resolvePerformance("auto", "linux");
    const intensity = resolveCoreIntensity("full", performance, false);
    expect(frameRateFor("idle", intensity, 0)).toBeGreaterThanOrEqual(30);
  });
});

describe("colour helpers", () => {
  it("parses, mixes and formats", () => {
    expect(parseHex("#38d6ff")).toEqual({ r: 56, g: 214, b: 255 });
    expect(parseHex("#fff")).toEqual({ r: 255, g: 255, b: 255 });
    expect(mix({ r: 0, g: 0, b: 0 }, { r: 100, g: 200, b: 50 }, 0.5)).toEqual({
      r: 50,
      g: 100,
      b: 25,
    });
    expect(rgba({ r: 1.4, g: 2.6, b: 3 }, 0.5)).toBe("rgba(1,3,3,0.5)");
  });
});
