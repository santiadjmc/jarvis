import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CORE_LOOKS } from "@/lib/coreState";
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
  it("keeps idle cheap and raises it for activity or audio", () => {
    expect(frameRateFor("idle", "full", 0)).toBe(8);
    expect(frameRateFor("thinking", "full", 0)).toBe(60);
    expect(frameRateFor("idle", "full", 0.4)).toBe(60);
    expect(frameRateFor("thinking", "reduced", 0)).toBe(24);
    expect(frameRateFor("idle", "reduced", 0)).toBe(5);
    expect(CORE_LOOKS.offline.fps).toBeLessThan(CORE_LOOKS.idle.fps);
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
