import { describe, expect, it } from "vitest";
import { captureChord, displayChord, isModifierCode, keyFromCode } from "./hotkey";
import { trayStateFor } from "./trayState";

const press = (code: string, mods: Partial<Record<string, boolean>> = {}) =>
  captureChord({
    code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...mods,
  });

describe("captureChord", () => {
  it("builds the canonical accelerator in a fixed modifier order", () => {
    expect(press("Space", { altKey: true, ctrlKey: true }).accelerator).toBe("Ctrl+Alt+Space");
    expect(press("KeyJ", { metaKey: true, shiftKey: true }).accelerator).toBe("Shift+Super+J");
    expect(press("F9").accelerator).toBe("F9");
  });

  it("waits for a real key and previews the modifiers meanwhile", () => {
    const captured = press("ControlLeft", { ctrlKey: true });
    expect(captured.accelerator).toBeNull();
    expect(captured.preview).toBe("Ctrl");
    expect(isModifierCode("ShiftRight")).toBe(true);
    expect(isModifierCode("Space")).toBe(false);
  });

  it("ignores keys it cannot name", () => {
    expect(press("MediaPlayPause", { ctrlKey: true }).accelerator).toBeNull();
    expect(keyFromCode("IntlBackslash")).toBeNull();
  });

  it("maps codes the same way regardless of keyboard layout", () => {
    expect(keyFromCode("KeyA")).toBe("A");
    expect(keyFromCode("Digit7")).toBe("7");
    expect(keyFromCode("Numpad3")).toBe("3");
    expect(keyFromCode("F24")).toBe("F24");
    expect(keyFromCode("F25")).toBeNull();
    expect(keyFromCode("ArrowUp")).toBe("Up");
    expect(keyFromCode("Backquote")).toBe("Backquote");
  });
});

describe("displayChord", () => {
  it("uses the names people know on each system", () => {
    expect(displayChord("Ctrl+Alt+Super+K", "macos")).toEqual([
      "Control",
      "Option",
      "Command",
      "K",
    ]);
    expect(displayChord("Super+K", "windows")).toEqual(["Win", "K"]);
    expect(displayChord("Ctrl+Alt+Space", "linux")).toEqual(["Ctrl", "Alt", "Space"]);
  });
});

describe("trayStateFor", () => {
  it("reflects the link before the core", () => {
    expect(trayStateFor("booting", "idle")).toBe("connecting");
    expect(trayStateFor("reconnecting", "offline")).toBe("connecting");
    expect(trayStateFor("failed", "idle")).toBe("offline");
    expect(trayStateFor("needs-setup", "idle")).toBe("offline");
    expect(trayStateFor("disconnected", "idle")).toBe("offline");
  });

  it("reflects what the core is doing once connected", () => {
    expect(trayStateFor("connected", "idle")).toBe("idle");
    expect(trayStateFor("connected", "error")).toBe("idle");
    expect(trayStateFor("connected", "thinking")).toBe("busy");
    expect(trayStateFor("connected", "streaming")).toBe("busy");
    expect(trayStateFor("connected", "tool")).toBe("busy");
    expect(trayStateFor("connected", "approval")).toBe("approval");
    expect(trayStateFor("connected", "offline")).toBe("offline");
  });
});
