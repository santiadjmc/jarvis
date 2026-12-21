import { describe, expect, it } from "vitest";
import { newAssistant, type ChatItem } from "@/state/chatModel";
import {
  CORE_LOOKS,
  CORE_STATES,
  deriveCoreState,
  latestTurn,
  type CoreSignals,
} from "./coreState";

const base: CoreSignals = {
  online: true,
  approvals: 0,
  turn: null,
  toolRunning: false,
  subagentsRunning: 0,
};

describe("deriveCoreState", () => {
  it("is idle with nothing going on", () => {
    expect(deriveCoreState(base)).toBe("idle");
  });

  it("maps turn phases", () => {
    expect(deriveCoreState({ ...base, turn: "pending" })).toBe("thinking");
    expect(deriveCoreState({ ...base, turn: "reasoning" })).toBe("thinking");
    expect(deriveCoreState({ ...base, turn: "searching" })).toBe("thinking");
    expect(deriveCoreState({ ...base, turn: "generating", replying: true })).toBe("streaming");
    expect(deriveCoreState({ ...base, turn: "generating", replying: false })).toBe("thinking");
    expect(deriveCoreState({ ...base, turn: "tool_calling" })).toBe("tool");
    expect(deriveCoreState({ ...base, turn: "generating", toolRunning: true })).toBe("tool");
    expect(deriveCoreState({ ...base, turn: "error" })).toBe("error");
  });

  it("shows the replying look while a reply is spoken and nothing else is going on", () => {
    expect(deriveCoreState({ ...base, speaking: true })).toBe("streaming");
    expect(deriveCoreState({ ...base, speaking: true, listening: true })).toBe("streaming");
    expect(deriveCoreState({ ...base, speaking: true, turn: "tool_calling" })).toBe("tool");
    expect(deriveCoreState({ ...base, speaking: true, online: false })).toBe("offline");
    expect(deriveCoreState({ ...base, speaking: true, approvals: 1 })).toBe("approval");
  });

  it("lets the voice listening flag show only when no turn is active", () => {
    expect(deriveCoreState({ ...base, listening: true })).toBe("listening");
    expect(deriveCoreState({ ...base, listening: true, turn: "generating" })).toBe("streaming");
  });

  it("shows running subagents as thinking while the chat is quiet", () => {
    expect(deriveCoreState({ ...base, subagentsRunning: 2 })).toBe("thinking");
  });

  it("ranks approval above activity and offline above everything", () => {
    expect(deriveCoreState({ ...base, approvals: 1, turn: "generating", toolRunning: true })).toBe(
      "approval",
    );
    expect(deriveCoreState({ ...base, online: false, approvals: 1, turn: "error" })).toBe(
      "offline",
    );
  });

  it("has a look for every state", () => {
    for (const state of CORE_STATES) {
      expect(CORE_LOOKS[state].label).not.toBe("");
      expect(CORE_LOOKS[state].hue).toMatch(/^#[0-9a-f]{6}$/);
    }
  });
});

describe("latestTurn", () => {
  const user: ChatItem = {
    kind: "user",
    key: "u",
    content: "hi",
    attachments: [],
    createdAt: 1,
    delivery: "sent",
  };

  it("reads the newest assistant item", () => {
    const live = newAssistant("r1", 2, { status: "generating" });
    expect(latestTurn([user, live])).toEqual({
      status: "generating",
      toolRunning: false,
      replying: false,
    });
  });

  it("reports a running tool only while the turn is live", () => {
    const tool = {
      callId: "c",
      tool: "x",
      params: {},
      approvalRequired: false,
      status: "running" as const,
    };
    const live = newAssistant("r1", 2, { status: "generating", tools: { c: tool } });
    expect(latestTurn([user, live]).toolRunning).toBe(true);
    const done = newAssistant("r1", 2, { status: "done", tools: { c: tool } });
    expect(latestTurn([user, done])).toEqual({ status: null, toolRunning: false, replying: false });
  });

  it("keeps an error until the next turn and is null for an empty chat", () => {
    expect(latestTurn([user, newAssistant("r", 2, { status: "error" })]).status).toBe("error");
    expect(latestTurn([]).status).toBeNull();
  });
});
