import { vi } from "vitest";
import { createConnectionStore } from "@/state/connectionStore";
import { createStores } from "@/state/createStores";
import { createUiStore } from "@/state/uiStore";
import { createMemoryStub } from "@/lib/memory";
import type { Notifier } from "@/lib/notify";
import { DEFAULT_PREFS, type PrefsStorage } from "@/lib/prefs";
import { immediateSchedule } from "@/lib/scheduler";
import { createFakeBridge, type FakeOptions } from "./fakeBridge";

export const MODELS_FRAME = {
  type: "models_list_response",
  refreshed: false,
  models: [
    {
      ref: "fake/fake-fast",
      provider: "fake",
      model: "fake-fast",
      displayName: "Fake Fast",
      kind: "chat",
      source: "configured",
      capabilities: ["chat", "tools", "vision"],
    },
    {
      ref: "fake/text-only",
      provider: "fake",
      model: "text-only",
      displayName: "Text Only",
      kind: "chat",
      source: "configured",
      capabilities: ["chat"],
    },
    {
      ref: "fake/thinker",
      provider: "fake",
      model: "thinker",
      displayName: "Thinker",
      kind: "chat",
      source: "configured",
      capabilities: ["chat", "reasoning", "vision"],
    },
  ],
};

export function defaultReplies(
  frame: Record<string, unknown>,
): Array<Record<string, unknown>> | undefined {
  const requestId = frame.id;
  switch (frame.type) {
    case "models_list":
      return [{ ...MODELS_FRAME, id: "m1", requestId }];
    case "models_roles":
      return [
        {
          type: "models_roles_response",
          id: "m2",
          requestId,
          roles: { fast: "fake/fake-fast", deep: "fake/thinker" },
          canEdit: false,
        },
      ];
    case "sessions_list":
      return [{ type: "sessions_list_result", id: "s1", requestId, sessions: [] }];
    case "history_get":
      return [
        {
          type: "history_result",
          id: "hr",
          requestId,
          sessionId: frame.sessionId,
          messages: [],
        },
      ];
    case "model_select":
      return [
        {
          type: "model_select_response",
          id: "ms",
          requestId,
          ok: true,
          sessionId: frame.sessionId,
          model: frame.model,
        },
      ];
    default:
      return undefined;
  }
}

export interface HarnessOptions extends FakeOptions {
  memory?: Record<string, string>;
  connected?: Record<string, unknown>;
}

export function recordingNotifier() {
  const sent: Array<{ title: string; body?: string }> = [];
  const notifier: Notifier = {
    async send(title, body) {
      sent.push({ title, body });
      return true;
    },
  };
  return { sent, notifier };
}

let counter = 0;

export async function createHarness(options: HarnessOptions = {}) {
  const fake = createFakeBridge({
    stored: { url: "ws://nas:3000/ws", hasKey: true },
    autoReply: defaultReplies,
    ...options,
  });
  const storage: PrefsStorage = { load: async () => DEFAULT_PREFS, save: async () => undefined };
  const connection = createConnectionStore(fake.bridge);
  const ui = createUiStore(storage);
  const memory = createMemoryStub(options.memory);
  const notes = recordingNotifier();
  const stores = createStores(
    connection,
    ui,
    fake.bridge,
    memory,
    {
      schedule: immediateSchedule,
      uuid: () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`,
    },
    notes.notifier,
  );
  const { catalog, chat } = stores;
  const stop = stores.startAll();
  await connection.getState().boot();
  fake.open(options.connected);
  await vi.waitFor(() => expect(connection.getState().phase).toBe("connected"));
  await vi.waitFor(() => expect(catalog.getState().loaded).toBe(true));

  const emit = (frame: Record<string, unknown>) =>
    fake.emit({ kind: "text", data: JSON.stringify({ id: `f${++counter}`, ...frame }) });

  return {
    fake,
    stores,
    connection,
    emit,
    memory,
    notifications: notes.sent,
    stop,
    ui,
    chat: () => chat.getState(),
    active: () => chat.getState().chats[chat.getState().activeId],
    lastChat: () => {
      const frames = fake.sentFrames().filter((frame) => frame.type === "chat");
      return frames[frames.length - 1] as Record<string, unknown> & { id: string };
    },
  };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;
