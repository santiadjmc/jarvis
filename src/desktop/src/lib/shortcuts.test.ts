import { describe, expect, it } from "vitest";
import { matchShortcut, shortcutLabel, withShortcut, type KeyLike } from "./shortcuts";

function key(over: Partial<KeyLike>): KeyLike {
  return { key: "", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over };
}

describe("matchShortcut", () => {
  it("uses Ctrl on Linux and Windows", () => {
    expect(matchShortcut(key({ key: "n", ctrlKey: true }), "linux")).toBe("newChat");
    expect(matchShortcut(key({ key: "K", ctrlKey: true }), "windows")).toBe("search");
    expect(matchShortcut(key({ key: "n", metaKey: true }), "linux")).toBeNull();
  });

  it("uses Command on macOS", () => {
    expect(matchShortcut(key({ key: "n", metaKey: true }), "macos")).toBe("newChat");
    expect(matchShortcut(key({ key: "n", ctrlKey: true }), "macos")).toBeNull();
  });

  it("recognises delete only with shift", () => {
    expect(matchShortcut(key({ key: "Backspace", ctrlKey: true, shiftKey: true }), "linux")).toBe(
      "deleteChat",
    );
    expect(matchShortcut(key({ key: "Backspace", ctrlKey: true }), "linux")).toBeNull();
  });

  it("opens Presence with the modifier and shift", () => {
    expect(matchShortcut(key({ key: "P", ctrlKey: true, shiftKey: true }), "linux")).toBe(
      "presence",
    );
    expect(matchShortcut(key({ key: "P", metaKey: true, shiftKey: true }), "macos")).toBe(
      "presence",
    );
    expect(matchShortcut(key({ key: "p", ctrlKey: true }), "linux")).toBeNull();
  });

  it("maps the lower-autonomy chord on each platform", () => {
    expect(matchShortcut(key({ key: "A", ctrlKey: true, shiftKey: true }), "linux")).toBe(
      "autonomyAsk",
    );
    expect(matchShortcut(key({ key: "a", metaKey: true, shiftKey: true }), "macos")).toBe(
      "autonomyAsk",
    );
    expect(matchShortcut(key({ key: "a", ctrlKey: true }), "linux")).toBeNull();
    expect(shortcutLabel("autonomyAsk", "macos")).toBe("⌘⇧A");
    expect(shortcutLabel("autonomyAsk", "windows")).toBe("Ctrl+Shift+A");
  });

  it("maps a bare Escape to stop and ignores modified ones", () => {
    expect(matchShortcut(key({ key: "Escape" }), "linux")).toBe("stop");
    expect(matchShortcut(key({ key: "Escape", shiftKey: true }), "linux")).toBeNull();
    expect(matchShortcut(key({ key: "n", ctrlKey: true, altKey: true }), "linux")).toBeNull();
  });

  it("labels shortcuts per platform for tooltips", () => {
    expect(shortcutLabel("search", "macos")).toBe("⌘K");
    expect(withShortcut("New chat", "newChat", "linux")).toBe("New chat (Ctrl+N)");
  });
});
