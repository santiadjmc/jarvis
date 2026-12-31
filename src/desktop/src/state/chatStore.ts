import { createStore, type StoreApi } from "zustand/vanilla";
import type { JarvisClient, ModelInfo } from "@shared/protocol";
import type { NativeBridge } from "@/lib/bridge";
import { toBridgeError } from "@/lib/bridge";
import {
  inspectBytes,
  lacksVision,
  precheckFile,
  visionIssue,
  type AttachmentIssue,
  type AttachmentKind,
} from "@/lib/attachments";
import { describeChatError } from "@/lib/chatErrors";
import { liveClient, watchLink } from "@/lib/link";
import type { Memory } from "@/lib/memory";
import { frameSchedule, type Schedule } from "@/lib/scheduler";
import type { CatalogStore } from "./catalogStore";
import { findModel } from "./catalogStore";
import {
  applyCancel,
  applyDisconnect,
  applyError,
  applyStatus,
  applyStreamEnd,
  applyToken,
  applyToolCall,
  applyToolResult,
  historyToItems,
  isActive,
  mergeOlder,
  mergeTail,
  newAssistant,
  type AssistantItem,
  type AttachmentView,
  type ChatItem,
  type RequestSnapshot,
  type UserItem,
} from "./chatModel";
import type { ConnectionStore } from "./connectionStore";
import { PROACTIVE_SESSION_ID } from "./sessionsStore";
import type { UiStore } from "./uiStore";

export const HISTORY_PAGE = 50;
export const APPROVAL_TIMEOUT_MS = 60_000;

export type Tier = "auto" | "fast" | "deep";

export interface DraftAttachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: AttachmentKind;
  status: "uploading" | "ready" | "error";
  ref?: string;
  previewUrl?: string;
  error?: string;
}

export interface Draft {
  text: string;
  attachments: DraftAttachment[];
  notice: AttachmentIssue | null;
}

export interface Approval {
  requestId: string;
  callId: string;
  sessionId: string;
  tool: string;
  params: Record<string, unknown>;
  receivedAt: number;
  expiresAt: number;
}

export interface SessionChat {
  items: ChatItem[];
  loading: boolean;
  loadingOlder: boolean;
  nextCursor: string | null;
  loaded: boolean;
  error: string | null;
}

export interface ChatState {
  online: boolean;
  activeId: string;
  chats: Record<string, SessionChat>;
  drafts: Record<string, Draft>;
  modelBySession: Record<string, string | null>;
  tier: Tier;
  thinking: boolean;
  approvals: Approval[];
  start(): () => void;
  restore(): Promise<void>;
  openSession(sessionId: string): Promise<void>;
  newChat(): void;
  loadOlder(): Promise<void>;
  setDraftText(text: string): void;
  addFiles(files: File[]): Promise<void>;
  removeAttachment(id: string): void;
  dismissNotice(): void;
  setTier(tier: Tier): void;
  setThinking(value: boolean): void;
  selectModel(ref: string | null): Promise<boolean>;
  sendBlock(): AttachmentIssue | null;
  send(options?: { speak?: boolean }): boolean;
  sendSpoken(text: string, language?: Language): boolean;
  cancel(requestId: string): void;
  stopActive(): boolean;
  retry(key: string): boolean;
  respondApproval(callId: string, action: "approve" | "deny"): void;
  expireApprovals(now?: number): void;
  forgetSession(sessionId: string): void;
}

export type ChatStore = StoreApi<ChatState>;

import { DEFAULT_LANGUAGE, resolveLanguage, type Language } from "@/lib/language";
import { newCursor, speakableEnd, type SpeechCursor } from "./spokenStream";
import type { ServerSpeech } from "./voiceStore";

export interface VoiceHooks {
  plan(
    spoken: boolean,
    speak?: boolean,
    language?: Language,
  ): { serverSpeech: ServerSpeech | null; local: boolean };
  speak(text: string, language?: Language): void;
  speakMore(text: string, language?: Language): void;
  replyExpects?(expects: boolean): void;
  noteTurn(spoken: boolean): void;
  interrupt(): void;
}

export interface ChatDeps {
  voice?: VoiceHooks;
  connection: ConnectionStore;
  catalog: CatalogStore;
  ui: UiStore;
  bridge: NativeBridge;
  memory: Memory;
  schedule?: Schedule;
  now?: () => number;
  uuid?: () => string;
  deviceOwner?: boolean;
}

const EMPTY_CHAT: SessionChat = {
  items: [],
  loading: false,
  loadingOlder: false,
  nextCursor: null,
  loaded: true,
  error: null,
};

const EMPTY_DRAFT: Draft = { text: "", attachments: [], notice: null };

export function liveTail(items: ChatItem[]): ChatItem[] {
  const tail: ChatItem[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const next = items[index + 1];
    if (
      item.kind === "user" &&
      !item.key.startsWith("h") &&
      next &&
      next.kind === "assistant" &&
      next.status !== "done"
    ) {
      tail.push(item, next);
      index += 1;
    }
  }
  return tail;
}

export function hasActiveTurn(chat: SessionChat | undefined): boolean {
  return !!chat && chat.items.some((item) => item.kind === "assistant" && isActive(item.status));
}

export function selectActiveChat(state: ChatState): SessionChat {
  return state.chats[state.activeId] ?? EMPTY_CHAT;
}

export function effectiveModel(
  state: Pick<ChatState, "activeId" | "modelBySession" | "tier">,
  models: ModelInfo[],
  roles: { fast: string; deep: string } | null,
): ModelInfo | null {
  const override = state.modelBySession[state.activeId];
  if (override) return findModel(models, override);
  if (!roles) return null;
  return findModel(models, state.tier === "deep" ? roles.deep : roles.fast);
}

export function createChatStore(deps: ChatDeps): ChatStore {
  const { connection, catalog, ui, bridge, memory } = deps;
  const schedule = deps.schedule ?? frameSchedule;
  const now = deps.now ?? Date.now;
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  const deviceOwner = deps.deviceOwner ?? true;
  const remoteCalls = new Set<string>();
  const requestSession = new Map<string, string>();
  const speechCursors = new Map<string, SpeechCursor>();
  const requestLanguage = new Map<string, Language>();
  let lastLanguage: Language = DEFAULT_LANGUAGE;
  const deviceCalls = new Map<
    string,
    {
      requestId: string;
      tool: string;
      params: Record<string, unknown>;
      sessionId?: string;
      risk?: string;
    }
  >();
  const answeredCalls = new Set<string>();
  const markAnswered = (callId: string) => {
    answeredCalls.delete(callId);
    answeredCalls.add(callId);
    if (answeredCalls.size > 500) {
      const oldest = answeredCalls.values().next().value;
      if (oldest !== undefined) answeredCalls.delete(oldest);
    }
  };
  const tokenBuffer = new Map<string, Array<{ kind: "assistant" | "thinking"; text: string }>>();
  let cancelFlush: (() => void) | null = null;
  let restored = false;
  let attachSeq = 0;

  return createStore<ChatState>()((set, get) => {
    const initialId = uuid();

    const patchChat = (sessionId: string, patch: (chat: SessionChat) => SessionChat) => {
      set((state) => {
        const chat = state.chats[sessionId] ?? EMPTY_CHAT;
        return { chats: { ...state.chats, [sessionId]: patch(chat) } };
      });
    };

    const patchDraft = (sessionId: string, patch: (draft: Draft) => Draft) => {
      set((state) => ({
        drafts: {
          ...state.drafts,
          [sessionId]: patch(state.drafts[sessionId] ?? EMPTY_DRAFT),
        },
      }));
    };

    const updateTurn = (requestId: string, change: (item: AssistantItem) => AssistantItem) => {
      const sessionId = requestSession.get(requestId);
      if (!sessionId) return;
      patchChat(sessionId, (chat) => {
        const index = chat.items.findIndex(
          (item) => item.kind === "assistant" && item.requestId === requestId,
        );
        if (index < 0) return chat;
        const item = chat.items[index] as AssistantItem;
        const next = change(item);
        if (next === item) return chat;
        const items = chat.items.slice();
        items[index] = next;
        return { ...chat, items };
      });
    };

    const flushTokens = () => {
      cancelFlush?.();
      cancelFlush = null;
      if (tokenBuffer.size === 0) return;
      const pending = [...tokenBuffer.entries()];
      tokenBuffer.clear();
      const bySession = new Map<
        string,
        Array<[string, Array<{ kind: "assistant" | "thinking"; text: string }>]>
      >();
      for (const entry of pending) {
        const sessionId = requestSession.get(entry[0]);
        if (!sessionId) continue;
        const list = bySession.get(sessionId) ?? [];
        list.push(entry);
        bySession.set(sessionId, list);
      }
      set((state) => {
        let chats = state.chats;
        for (const [sessionId, entries] of bySession) {
          const chat = chats[sessionId];
          if (!chat) continue;
          const items = chat.items.slice();
          for (const [requestId, parts] of entries) {
            const index = items.findIndex(
              (item) => item.kind === "assistant" && item.requestId === requestId,
            );
            if (index < 0) continue;
            let item = items[index] as AssistantItem;
            for (const part of parts) item = applyToken(item, part.kind, part.text);
            items[index] = item;
          }
          chats = { ...chats, [sessionId]: { ...chat, items } };
        }
        return { chats };
      });
      for (const [requestId] of pending) drainSpeech(requestId);
    };

    const bufferToken = (requestId: string, kind: "assistant" | "thinking", text: string) => {
      const list = tokenBuffer.get(requestId) ?? [];
      const last = list[list.length - 1];
      if (last && last.kind === kind) last.text += text;
      else list.push({ kind, text });
      tokenBuffer.set(requestId, list);
      if (!cancelFlush) cancelFlush = schedule(flushTokens);
    };

    const dropApprovals = (requestId: string, callId?: string) => {
      set((state) => {
        const approvals = state.approvals.filter(
          (approval) =>
            approval.requestId !== requestId ||
            (callId !== undefined && approval.callId !== callId),
        );
        return approvals.length === state.approvals.length ? state : { approvals };
      });
    };

    const adoptProactive = (frame: {
      requestId: string;
      proactive?: boolean;
      subagent?: boolean;
    }) => {
      if (requestSession.has(frame.requestId)) return true;
      if (frame.proactive !== true || frame.subagent === true) return false;
      if (get().activeId !== PROACTIVE_SESSION_ID) return false;
      requestSession.set(frame.requestId, PROACTIVE_SESSION_ID);
      patchChat(PROACTIVE_SESSION_ID, (chat) => ({
        ...chat,
        items: [
          ...chat.items,
          newAssistant(frame.requestId, now(), { proactive: true, status: "generating" }),
        ],
      }));
      return true;
    };

    const onFrame = (client: JarvisClient) => {
      const offs: Array<() => void> = [];
      offs.push(
        client.on("token", (frame) => {
          if (frame.subagent) return;
          if (!adoptProactive(frame)) return;
          bufferToken(
            frame.requestId,
            frame.kind === "thinking" ? "thinking" : "assistant",
            frame.content,
          );
        }),
        client.on("status", (frame) => {
          flushTokens();
          if (!frame.requestId || !requestSession.has(frame.requestId)) return;
          updateTurn(frame.requestId, (item) => applyStatus(item, frame));
        }),
        client.on("stream_end", (frame) => {
          flushTokens();
          if (frame.subagent) return;
          if (!adoptProactive(frame)) return;
          updateTurn(frame.requestId, (item) => applyStreamEnd(item, frame));
          dropApprovals(frame.requestId);
          for (const [callId, call] of deviceCalls) {
            if (call.requestId === frame.requestId) deviceCalls.delete(callId);
          }
          drainSpeech(frame.requestId);
          speechCursors.delete(frame.requestId);
          if (frame.expectsReply !== undefined) {
            deps.voice?.replyExpects?.(frame.expectsReply);
          }
        }),
        client.on("tool_call", (frame) => {
          flushTokens();
          const sessionId = requestSession.get(frame.requestId);
          if (!sessionId && frame.executor !== "device") return;
          if (frame.executor === "device" && answeredCalls.has(frame.callId)) return;
          if (sessionId) updateTurn(frame.requestId, (item) => applyToolCall(item, frame));
          drainSpeech(frame.requestId);
          if (frame.executor === "device" && !deviceOwner) {
            remoteCalls.add(frame.callId);
          } else if (frame.executor === "device") {
            deviceCalls.set(frame.callId, {
              requestId: frame.requestId,
              tool: frame.tool,
              params: frame.params,
              sessionId: frame.sessionId,
              risk: frame.risk,
            });
            if (!frame.approvalRequired) void runDeviceCall(frame.callId);
          }
          if (frame.approvalRequired) {
            const received = now();
            set((state) => ({
              approvals: [
                ...state.approvals.filter(
                  (approval) =>
                    !(approval.requestId === frame.requestId && approval.callId === frame.callId),
                ),
                {
                  requestId: frame.requestId,
                  callId: frame.callId,
                  sessionId: sessionId ?? "",
                  tool: frame.tool,
                  params: frame.params,
                  receivedAt: received,
                  expiresAt: received + APPROVAL_TIMEOUT_MS,
                },
              ],
            }));
          }
        }),
        client.on("tool_result", (frame) => {
          flushTokens();
          deviceCalls.delete(frame.callId);
          remoteCalls.delete(frame.callId);
          markAnswered(frame.callId);
          if (!requestSession.has(frame.requestId)) {
            dropApprovals(frame.requestId, frame.callId);
            return;
          }
          updateTurn(frame.requestId, (item) => applyToolResult(item, frame));
          dropApprovals(frame.requestId, frame.callId);
        }),
        client.on("error", (frame) => {
          flushTokens();
          if (!frame.requestId || !requestSession.has(frame.requestId)) return;
          const requestId = frame.requestId;
          speechCursors.delete(requestId);
          updateTurn(requestId, (item) => applyError(item, frame));
          dropApprovals(requestId);
          const sessionId = requestSession.get(requestId);
          if (sessionId && frame.code === "CONVERSATION_NOT_FOUND") get().forgetSession(sessionId);
        }),
        client.on("session_deleted", (frame) => get().forgetSession(frame.sessionId)),
      );
      return () => offs.forEach((off) => off());
    };

    const loadHistory = async (sessionId: string, older: boolean) => {
      const client = liveClient(connection);
      if (!client) return;
      const before = older ? get().chats[sessionId]?.nextCursor : null;
      if (older && !before) return;
      patchChat(sessionId, (chat) => ({
        ...chat,
        loading: !older,
        loadingOlder: older,
        error: null,
      }));
      try {
        const reply = await client.request({
          type: "history_get",
          sessionId,
          limit: HISTORY_PAGE,
          ...(before ? { before } : {}),
        });
        const fetched = historyToItems(reply.messages);
        patchChat(sessionId, (chat) => ({
          items: older ? mergeOlder(fetched, chat.items) : mergeTail(fetched, liveTail(chat.items)),
          loading: false,
          loadingOlder: false,
          nextCursor: reply.nextCursor ?? null,
          loaded: true,
          error: null,
        }));
        if (reply.model !== undefined && !older) {
          set((state) => ({
            modelBySession: { ...state.modelBySession, [sessionId]: reply.model ?? null },
          }));
        }
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "CONVERSATION_NOT_FOUND") {
          patchChat(sessionId, (chat) => ({
            ...chat,
            loading: false,
            loadingOlder: false,
            loaded: true,
          }));
          if (get().activeId === sessionId && get().chats[sessionId]?.items.length === 0) {
            get().newChat();
          }
          return;
        }
        patchChat(sessionId, (chat) => ({
          ...chat,
          loading: false,
          loadingOlder: false,
          loaded: true,
          error: error instanceof Error ? error.message : "Could not load this chat",
        }));
      }
    };

    const evictIdle = (keep: string) => {
      set((state) => {
        const chats: Record<string, SessionChat> = {};
        for (const [id, chat] of Object.entries(state.chats)) {
          if (id === keep || hasActiveTurn(chat)) chats[id] = chat;
        }
        return { chats };
      });
    };

    const releasePreviews = (draft: Draft | undefined) => {
      for (const attachment of draft?.attachments ?? []) {
        if (attachment.previewUrl && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(attachment.previewUrl);
        }
      }
    };

    const runDeviceCall = async (callId: string) => {
      const call = deviceCalls.get(callId);
      if (!call) return;
      deviceCalls.delete(callId);
      markAnswered(callId);
      const started = now();
      const outcome = await bridge.pc.execute(callId, call.tool, call.params, {
        sessionId: call.sessionId,
        risk: call.risk,
      });
      try {
        liveClient(connection)?.send({
          type: "tool_execute_result",
          requestId: call.requestId,
          callId,
          success: outcome.success,
          data: outcome.data,
          error: outcome.error?.slice(0, 4000),
          executionTimeMs: Math.max(0, now() - started),
        });
      } catch {
        return;
      }
    };

    const deviceHello = async (client: JarvisClient) => {
      let deviceId = await memory.get("deviceId").catch(() => null);
      if (!deviceId) {
        deviceId = uuid();
        await memory.set("deviceId", deviceId).catch(() => undefined);
      }
      const capabilities = await bridge.pc.capabilities().catch(() => [] as string[]);
      await bridge.control.setDevice(deviceId).catch(() => undefined);
      try {
        client.send({
          type: "device_hello",
          deviceId,
          deviceName: "Jarvis Desktop",
          deviceType: "desktop",
          capabilities,
          features: ["alerts"],
        });
      } catch {
        return;
      }
    };

    const attach = (client: JarvisClient) => {
      set({ online: true });
      if (deviceOwner) void deviceHello(client);
      const detach = onFrame(client);
      if (!restored) {
        restored = true;
        void get().restore();
      } else {
        const id = get().activeId;
        if ((get().chats[id]?.items.length ?? 0) > 0) void loadHistory(id, false);
      }
      return detach;
    };

    const lost = () => {
      flushTokens();
      set((state) => {
        const chats: Record<string, SessionChat> = {};
        for (const [id, chat] of Object.entries(state.chats)) {
          chats[id] = {
            ...chat,
            items: chat.items.map((item) =>
              item.kind === "assistant" ? applyDisconnect(item) : item,
            ),
          };
        }
        return { online: false, approvals: [], chats };
      });
    };

    const dispatch = (
      sessionId: string,
      snapshot: RequestSnapshot,
      spoken: boolean = false,
      speak: boolean = false,
      heard?: Language,
    ): boolean => {
      const client = liveClient(connection);
      const language = heard ?? resolveLanguage(snapshot.content, lastLanguage);
      lastLanguage = language;
      const plan = deps.voice?.plan(spoken, speak, language) ?? null;
      deps.voice?.interrupt();
      deps.voice?.noteTurn(spoken);
      speechCursors.clear();
      const requestId = uuid();
      const created = now();
      const user: UserItem = {
        kind: "user",
        key: `u-${requestId}`,
        content: snapshot.content,
        attachments: snapshot.attachments,
        createdAt: created,
        delivery: "sent",
      };
      const assistant = newAssistant(requestId, created, { request: snapshot });
      requestSession.set(requestId, sessionId);
      requestLanguage.set(requestId, language);
      patchChat(sessionId, (chat) => ({
        ...chat,
        items: [...chat.items, user, assistant],
        loaded: true,
      }));
      if (!client) {
        updateTurn(requestId, (item) =>
          applyError(item, { code: "SEND_FAILED", message: "Not connected", requestId }),
        );
        return false;
      }
      try {
        client.send({
          type: "chat",
          id: requestId,
          content: snapshot.content,
          sessionId,
          stream: true,
          language,
          ...(spoken ? { voice: true } : {}),
          ...(plan?.serverSpeech ? { speak: true, speech: plan.serverSpeech } : {}),
          ...(snapshot.tier === "auto" ? {} : { tier: snapshot.tier }),
          ...(snapshot.thinking ? { thinking: true } : {}),
          ...(snapshot.attachments.length > 0
            ? {
                attachments: snapshot.attachments
                  .filter((attachment) => !attachment.ref.startsWith("inline-"))
                  .map((attachment) => ({
                    name: attachment.name,
                    mime: attachment.mime,
                    ref: attachment.ref,
                  })),
              }
            : {}),
        });
      } catch {
        patchChat(sessionId, (chat) => ({
          ...chat,
          items: chat.items.map((item) =>
            item.key === user.key && item.kind === "user" ? { ...item, delivery: "failed" } : item,
          ),
        }));
        updateTurn(requestId, (item) =>
          applyError(item, { code: "SEND_FAILED", message: "Not connected", requestId }),
        );
        return false;
      }
      if (plan?.local) speechCursors.set(requestId, newCursor());
      return true;
    };

    const drainSpeech = (requestId: string) => {
      const cursor = speechCursors.get(requestId);
      if (!cursor) return;
      const sessionId = requestSession.get(requestId);
      const chat = sessionId ? get().chats[sessionId] : undefined;
      const reply = chat?.items.find(
        (item): item is AssistantItem => item.kind === "assistant" && item.requestId === requestId,
      );
      if (!reply) return;
      if (reply.status === "error" || reply.status === "cancelled") {
        speechCursors.delete(requestId);
        return;
      }
      const ended = reply.status === "done";
      const parts: string[] = [];
      while (cursor.segment < reply.segments.length) {
        const segment = reply.segments[cursor.segment];
        if (segment.kind !== "text") {
          cursor.segment += 1;
          cursor.offset = 0;
          continue;
        }
        const pending = segment.text.slice(cursor.offset);
        if (ended || cursor.segment < reply.segments.length - 1) {
          parts.push(pending);
          cursor.segment += 1;
          cursor.offset = 0;
          continue;
        }
        const end = speakableEnd(pending, !cursor.spoken && parts.length === 0, false);
        if (end > 0) {
          parts.push(pending.slice(0, end));
          cursor.offset += end;
        }
        break;
      }
      const text = parts.join(" ").trim();
      if (text === "") return;
      cursor.spoken = true;
      deps.voice?.speakMore(text, requestLanguage.get(requestId));
    };

    const thinkingSupported = () => {
      const { models, roles } = catalog.getState();
      const model = effectiveModel(get(), models, roles);
      return !!model && (model.capabilities?.includes("reasoning") ?? false);
    };

    return {
      online: false,
      activeId: initialId,
      chats: { [initialId]: EMPTY_CHAT },
      drafts: {},
      modelBySession: {},
      tier: "auto",
      thinking: false,
      approvals: [],

      start() {
        void memory
          .get("composer")
          .then((raw) => {
            if (!raw) return;
            const parsed = JSON.parse(raw) as { tier?: string; thinking?: boolean };
            const tier = (["auto", "fast", "deep"] as const).find((value) => value === parsed.tier);
            set({ tier: tier ?? "auto", thinking: parsed.thinking === true });
          })
          .catch(() => undefined);
        let stopRelay: (() => void) | null = null;
        let stopActions: (() => void) | null = null;
        let stopped = false;
        if (deviceOwner) {
          bridge.pc
            .onApprovalRelay((relay) => {
              if (deviceCalls.has(relay.callId)) get().respondApproval(relay.callId, relay.action);
            })
            .then((unlisten) => (stopped ? unlisten() : (stopRelay = unlisten)))
            .catch(() => undefined);
          bridge.pc
            .onNotificationAction((answer) => {
              try {
                liveClient(connection)?.send({
                  type: "notification_action",
                  ref: answer.ref,
                  event: answer.event,
                  action: answer.action ?? null,
                  reason: answer.reason ?? null,
                  title: answer.title,
                });
              } catch {
                return;
              }
            })
            .then((unlisten) => (stopped ? unlisten() : (stopActions = unlisten)))
            .catch(() => undefined);
        }
        const stopLink = watchLink(connection, { attach, lost });
        return () => {
          stopped = true;
          stopRelay?.();
          stopActions?.();
          stopLink();
        };
      },

      async restore() {
        const saved = await memory.get("lastSession").catch(() => null);
        if (saved && saved !== get().activeId) await get().openSession(saved);
      },

      async openSession(sessionId) {
        flushTokens();
        set({ activeId: sessionId });
        evictIdle(sessionId);
        memory.set("lastSession", sessionId).catch(() => undefined);
        const existing = get().chats[sessionId];
        if (!existing) patchChat(sessionId, (chat) => ({ ...chat, loaded: false, loading: true }));
        await loadHistory(sessionId, false);
      },

      newChat() {
        const id = uuid();
        set((state) => ({ activeId: id, chats: { ...state.chats, [id]: EMPTY_CHAT } }));
        evictIdle(id);
        memory.set("lastSession", null).catch(() => undefined);
      },

      async loadOlder() {
        const id = get().activeId;
        const chat = get().chats[id];
        if (!chat || chat.loadingOlder || chat.loading || !chat.nextCursor) return;
        await loadHistory(id, true);
      },

      setDraftText(text) {
        patchDraft(get().activeId, (draft) => ({ ...draft, text }));
      },

      async addFiles(files) {
        const sessionId = get().activeId;
        for (const file of files) {
          const current = get().drafts[sessionId] ?? EMPTY_DRAFT;
          const check = precheckFile(file, current.attachments.length);
          if (!check.ok) {
            patchDraft(sessionId, (draft) => ({ ...draft, notice: check.issue }));
            continue;
          }
          attachSeq += 1;
          const id = `att-${attachSeq}`;
          const previewUrl =
            check.kind === "image" && typeof URL.createObjectURL === "function"
              ? URL.createObjectURL(file)
              : undefined;
          const draftItem: DraftAttachment = {
            id,
            name: file.name || "attachment",
            mime: file.type,
            size: file.size,
            kind: check.kind,
            status: "uploading",
            previewUrl,
          };
          patchDraft(sessionId, (draft) => ({
            ...draft,
            notice: null,
            attachments: [...draft.attachments, draftItem],
          }));
          const finish = (patch: Partial<DraftAttachment>) =>
            patchDraft(sessionId, (draft) => ({
              ...draft,
              attachments: draft.attachments.map((entry) =>
                entry.id === id ? { ...entry, ...patch } : entry,
              ),
            }));
          try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            const inspected = inspectBytes(check.kind, draftItem.name, bytes);
            if (!inspected.ok) {
              finish({ status: "error", error: inspected.issue.message });
              continue;
            }
            const uploaded = await bridge.uploadAttachment(
              draftItem.name,
              check.kind === "image" ? inspected.mime : file.type || "text/plain",
              bytes,
            );
            finish({ status: "ready", ref: uploaded.ref, mime: uploaded.mime || inspected.mime });
          } catch (error) {
            const { code, message } = toBridgeError(error);
            finish({ status: "error", error: describeChatError(code, message).message });
          }
        }
      },

      removeAttachment(id) {
        const sessionId = get().activeId;
        const draft = get().drafts[sessionId];
        const target = draft?.attachments.find((attachment) => attachment.id === id);
        if (target) releasePreviews({ ...draft!, attachments: [target] });
        patchDraft(sessionId, (current) => ({
          ...current,
          attachments: current.attachments.filter((attachment) => attachment.id !== id),
        }));
      },

      dismissNotice() {
        patchDraft(get().activeId, (draft) => ({ ...draft, notice: null }));
      },

      setTier(tier) {
        set({ tier });
        void memory
          .set("composer", JSON.stringify({ tier, thinking: get().thinking }))
          .catch(() => undefined);
      },

      setThinking(value) {
        set({ thinking: value });
        void memory
          .set("composer", JSON.stringify({ tier: get().tier, thinking: value }))
          .catch(() => undefined);
      },

      async selectModel(ref) {
        const client = liveClient(connection);
        if (!client) return false;
        const sessionId = get().activeId;
        try {
          const reply = await client.request({ type: "model_select", sessionId, model: ref });
          if (!reply.ok) {
            ui.getState().pushToast({
              tone: "warning",
              title: "Model not changed",
              message: reply.error ?? "The server refused that model.",
            });
            return false;
          }
          set((state) => ({ modelBySession: { ...state.modelBySession, [sessionId]: ref } }));
          return true;
        } catch (error) {
          ui.getState().pushToast({
            tone: "danger",
            title: "Could not change the model",
            message: error instanceof Error ? error.message : undefined,
          });
          return false;
        }
      },

      sendBlock() {
        const state = get();
        const draft = state.drafts[state.activeId] ?? EMPTY_DRAFT;
        const hasImages = draft.attachments.some(
          (attachment) => attachment.kind === "image" && attachment.status !== "error",
        );
        if (!hasImages) return null;
        const { models, roles } = catalog.getState();
        const model = effectiveModel(state, models, roles);
        if (model && lacksVision(model.capabilities)) return visionIssue(model.displayName);
        return null;
      },

      send(options) {
        const state = get();
        if (!state.online) return false;
        const sessionId = state.activeId;
        const draft = state.drafts[sessionId] ?? EMPTY_DRAFT;
        if (draft.attachments.some((attachment) => attachment.status === "uploading")) return false;
        const ready = draft.attachments.filter(
          (attachment) => attachment.status === "ready" && attachment.ref,
        );
        const text = draft.text.trim();
        if (text === "" && ready.length === 0) return false;
        const blocked = get().sendBlock();
        if (blocked) {
          patchDraft(sessionId, (current) => ({ ...current, notice: blocked }));
          return false;
        }
        const views: AttachmentView[] = ready.map((attachment) => ({
          ref: attachment.ref!,
          name: attachment.name,
          mime: attachment.mime,
          size: attachment.size,
          kind: attachment.kind,
        }));
        const snapshot: RequestSnapshot = {
          content: text,
          attachments: views,
          tier: state.tier,
          thinking: state.thinking && thinkingSupported(),
        };
        const ok = dispatch(sessionId, snapshot, false, options?.speak ?? false);
        if (ok) {
          set((current) => ({
            drafts: { ...current.drafts, [sessionId]: { text: "", attachments: [], notice: null } },
          }));
        }
        return ok;
      },

      sendSpoken(text, language) {
        const state = get();
        const content = text.trim();
        if (!state.online || content === "") return false;
        return dispatch(
          state.activeId,
          { content, attachments: [], tier: state.tier, thinking: false },
          true,
          false,
          language,
        );
      },

      cancel(requestId) {
        if (speechCursors.get(requestId)?.spoken) deps.voice?.interrupt();
        speechCursors.delete(requestId);
        flushTokens();
        const client = liveClient(connection);
        try {
          client?.send({ type: "cancel", requestId });
        } catch {
          return;
        }
        updateTurn(requestId, applyCancel);
        dropApprovals(requestId);
      },

      stopActive() {
        const chat = get().chats[get().activeId];
        if (!chat) return false;
        for (let index = chat.items.length - 1; index >= 0; index -= 1) {
          const item = chat.items[index];
          if (item.kind === "assistant" && item.requestId && isActive(item.status)) {
            get().cancel(item.requestId);
            return true;
          }
        }
        return false;
      },

      retry(key) {
        const sessionId = get().activeId;
        const chat = get().chats[sessionId];
        if (!chat || !get().online) return false;
        const index = chat.items.findIndex((item) => item.key === key && item.kind === "assistant");
        if (index < 0) return false;
        const item = chat.items[index] as AssistantItem;
        if (!item.request) return false;
        const snapshot = item.request;
        const previous = chat.items[index - 1];
        const drop = previous && previous.kind === "user" ? 2 : 1;
        patchChat(sessionId, (current) => ({
          ...current,
          items: [...current.items.slice(0, index - (drop - 1)), ...current.items.slice(index + 1)],
        }));
        if (item.requestId) {
          requestSession.delete(item.requestId);
          requestLanguage.delete(item.requestId);
        }
        return dispatch(sessionId, snapshot);
      },

      respondApproval(callId, action) {
        const approval = get().approvals.find((entry) => entry.callId === callId);
        if (!approval) return;
        const client = liveClient(connection);
        const device = deviceCalls.get(callId);
        try {
          if (remoteCalls.delete(callId)) {
            void bridge.pc.relayApproval({ callId, action }).catch(() => undefined);
          } else if (!device) {
            client?.send({
              type: "tool_response",
              requestId: approval.requestId,
              callId,
              action,
            });
          } else if (action === "approve") {
            void runDeviceCall(callId);
          } else {
            deviceCalls.delete(callId);
            markAnswered(callId);
            client?.send({
              type: "tool_execute_result",
              requestId: device.requestId,
              callId,
              success: false,
              error: "Denied by the user",
            });
          }
        } catch {
          return;
        }
        dropApprovals(approval.requestId, callId);
        updateTurn(approval.requestId, (item) => {
          const tool = item.tools[callId];
          if (!tool) return item;
          return {
            ...item,
            tools: {
              ...item.tools,
              [callId]: {
                ...tool,
                status: action === "approve" ? "running" : "denied",
                error: action === "deny" ? "Denied by you" : undefined,
              },
            },
          };
        });
      },

      expireApprovals(at = now()) {
        const expired = get().approvals.filter((approval) => approval.expiresAt <= at);
        if (expired.length === 0) return;
        set((state) => ({
          approvals: state.approvals.filter((approval) => approval.expiresAt > at),
        }));
        for (const approval of expired) {
          const device = answeredCalls.has(approval.callId)
            ? undefined
            : deviceCalls.get(approval.callId);
          if (device) {
            deviceCalls.delete(approval.callId);
            markAnswered(approval.callId);
            try {
              liveClient(connection)?.send({
                type: "tool_execute_result",
                requestId: device.requestId,
                callId: approval.callId,
                success: false,
                error: "Approval expired: nobody approved this request in time",
              });
            } catch {
              continue;
            }
          }
          updateTurn(approval.requestId, (item) => {
            const tool = item.tools[approval.callId];
            if (!tool || tool.status !== "awaiting-approval") return item;
            return {
              ...item,
              tools: {
                ...item.tools,
                [approval.callId]: {
                  ...tool,
                  status: "expired",
                  error: "Timed out waiting for approval",
                },
              },
            };
          });
        }
      },

      forgetSession(sessionId) {
        flushTokens();
        const wasActive = get().activeId === sessionId;
        releasePreviews(get().drafts[sessionId]);
        set((state) => {
          const chats = { ...state.chats };
          delete chats[sessionId];
          const drafts = { ...state.drafts };
          delete drafts[sessionId];
          return {
            chats,
            drafts,
            approvals: state.approvals.filter((approval) => approval.sessionId !== sessionId),
          };
        });
        for (const [requestId, id] of requestSession) {
          if (id === sessionId) {
            requestSession.delete(requestId);
            requestLanguage.delete(requestId);
          }
        }
        if (wasActive) get().newChat();
      },
    };
  });
}
