import { describe, expect, it } from "vitest";
import { shouldAcknowledge, type SeenContext } from "./proactiveSeen";

const seen: SeenContext = {
  activeId: "jarvis-proactive",
  chatLoaded: true,
  windowAttentive: true,
  bottomVisible: true,
  unread: 2,
  viewIsChat: true,
};

describe("shouldAcknowledge", () => {
  it("acknowledges when the Jarvis chat is open, loaded and its latest messages are in view", () => {
    expect(shouldAcknowledge(seen)).toBe(true);
  });

  it.each([
    ["another chat is open", { activeId: "s1" }],
    ["the chat is still loading", { chatLoaded: false }],
    ["the window is in the background", { windowAttentive: false }],
    ["the user scrolled away from the newest messages", { bottomVisible: false }],
    ["nothing is unread", { unread: 0 }],
    ["the chat view is not showing", { viewIsChat: false }],
  ])("waits when %s", (_name, patch) => {
    expect(shouldAcknowledge({ ...seen, ...patch })).toBe(false);
  });
});
