import type {
  ErrorMessage,
  HistoryMessage,
  StatusMessage,
  StreamEndMessage,
  TokenMessage,
  ToolCallMessage,
  ToolResultMessage,
} from "@shared/protocol";
import { describeChatError, type ChatErrorView } from "@/lib/chatErrors";

export type TurnPhase =
  "pending" | "queued" | "thinking" | "tool_calling" | "searching" | "generating" | "reasoning";

export type TurnStatus = TurnPhase | "done" | "error" | "cancelled";

export const ACTIVE_PHASES: readonly TurnStatus[] = [
  "pending",
  "queued",
  "thinking",
  "tool_calling",
  "searching",
  "generating",
  "reasoning",
];

export function isActive(status: TurnStatus): boolean {
  return ACTIVE_PHASES.includes(status);
}

export type ToolStatus =
  "awaiting-approval" | "running" | "success" | "error" | "denied" | "expired";

export interface ToolView {
  callId: string;
  tool: string;
  params: Record<string, unknown>;
  approvalRequired: boolean;
  status: ToolStatus;
  result?: unknown;
  error?: string;
  imageRef?: string;
  imageMime?: string;
}

export type Segment = { kind: "text"; text: string } | { kind: "tool"; callId: string };

export interface AttachmentView {
  ref: string;
  name: string;
  mime: string;
  size?: number;
  kind: "image" | "text";
}

export type Delivery = "sent" | "failed";

export interface UserItem {
  kind: "user";
  key: string;
  seq?: number;
  content: string;
  attachments: AttachmentView[];
  createdAt: number;
  delivery: Delivery;
}

export interface RequestSnapshot {
  content: string;
  attachments: AttachmentView[];
  model?: string;
  tier: "auto" | "fast" | "deep";
  thinking: boolean;
}

export interface AssistantItem {
  kind: "assistant";
  key: string;
  seq?: number;
  requestId: string | null;
  segments: Segment[];
  thinking: string;
  tools: Record<string, ToolView>;
  status: TurnStatus;
  detail?: string;
  model?: string;
  tier?: "fast" | "deep";
  error?: ChatErrorView;
  usage?: StreamEndMessage["usage"];
  createdAt: number;
  proactive?: boolean;
  request?: RequestSnapshot;
}

export type ChatItem = UserItem | AssistantItem;

export function newAssistant(
  requestId: string | null,
  createdAt: number,
  extras: Partial<AssistantItem> = {},
): AssistantItem {
  return {
    kind: "assistant",
    key: requestId ?? `a-${createdAt}`,
    requestId,
    segments: [],
    thinking: "",
    tools: {},
    status: "pending",
    createdAt,
    ...extras,
  };
}

export function assistantText(item: AssistantItem): string {
  return item.segments.map((segment) => (segment.kind === "text" ? segment.text : "")).join("");
}

export function applyStatus(item: AssistantItem, frame: StatusMessage): AssistantItem {
  if (item.status === "done" || item.status === "error" || item.status === "cancelled") {
    return item;
  }
  const next: AssistantItem = { ...item };
  if (frame.tier) next.tier = frame.tier;
  if (frame.model) next.model = frame.model;
  const detail = frame.detail;
  if (frame.status === "idle") {
    if (detail && /^cancelled/i.test(detail)) next.status = "cancelled";
    return next;
  }
  if (frame.status === "thinking" && detail && /^queued/i.test(detail)) {
    next.status = "queued";
    next.detail = detail;
    return next;
  }
  next.status = frame.status;
  next.detail = detail;
  return next;
}

export function applyToken(
  item: AssistantItem,
  kind: "assistant" | "thinking",
  content: string,
): AssistantItem {
  if (content === "") return item;
  if (item.status === "cancelled" || item.status === "error") return item;
  const status: TurnStatus =
    item.status === "pending" || item.status === "queued" || item.status === "thinking"
      ? kind === "thinking"
        ? "reasoning"
        : "generating"
      : item.status;
  if (kind === "thinking") return { ...item, thinking: item.thinking + content, status };
  const last = item.segments[item.segments.length - 1];
  const segments =
    last && last.kind === "text"
      ? [...item.segments.slice(0, -1), { kind: "text" as const, text: last.text + content }]
      : [...item.segments, { kind: "text" as const, text: content }];
  return { ...item, segments, status };
}

export function applyToolCall(item: AssistantItem, frame: ToolCallMessage): AssistantItem {
  if (item.status === "cancelled" || item.status === "error") return item;
  const existing = item.tools[frame.callId];
  const view: ToolView = {
    callId: frame.callId,
    tool: frame.tool,
    params: frame.params,
    approvalRequired: frame.approvalRequired,
    status: frame.approvalRequired ? "awaiting-approval" : "running",
    ...(existing && existing.status !== "awaiting-approval" && existing.status !== "running"
      ? { status: existing.status, result: existing.result, error: existing.error }
      : {}),
  };
  const hasSegment = item.segments.some(
    (segment) => segment.kind === "tool" && segment.callId === frame.callId,
  );
  return {
    ...item,
    status: "tool_calling",
    tools: { ...item.tools, [frame.callId]: view },
    segments: hasSegment
      ? item.segments
      : [...item.segments, { kind: "tool", callId: frame.callId }],
  };
}

export function screenshotOf(data: unknown): { ref: string; mime: string } | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  if (typeof record.ref !== "string" || typeof record.mime !== "string") return null;
  if (!record.mime.startsWith("image/")) return null;
  return { ref: record.ref, mime: record.mime };
}

export function applyToolResult(item: AssistantItem, frame: ToolResultMessage): AssistantItem {
  const existing = item.tools[frame.callId];
  const denied = !frame.success && /denied|not approved|declined/i.test(frame.error ?? "");
  const shot = frame.success ? screenshotOf(frame.data) : null;
  const view: ToolView = {
    callId: frame.callId,
    tool: frame.tool,
    params: existing?.params ?? {},
    approvalRequired: existing?.approvalRequired ?? false,
    status: frame.success ? "success" : denied ? "denied" : "error",
    result: frame.data ?? undefined,
    error: frame.error,
    imageRef: shot?.ref,
    imageMime: shot?.mime,
  };
  const hasSegment = item.segments.some(
    (segment) => segment.kind === "tool" && segment.callId === frame.callId,
  );
  const active = item.status === "tool_calling" ? "thinking" : item.status;
  return {
    ...item,
    status: active,
    tools: { ...item.tools, [frame.callId]: view },
    segments: hasSegment
      ? item.segments
      : [...item.segments, { kind: "tool", callId: frame.callId }],
  };
}

export function applyStreamEnd(item: AssistantItem, frame: StreamEndMessage): AssistantItem {
  const settled = settleTools(item.tools, "expired");
  const hasText = item.segments.some((segment) => segment.kind === "text" && segment.text !== "");
  const segments =
    !hasText && frame.fullResponse !== ""
      ? [...item.segments, { kind: "text" as const, text: frame.fullResponse }]
      : item.segments;
  return {
    ...item,
    segments,
    tools: settled,
    status: item.status === "cancelled" ? "cancelled" : "done",
    detail: undefined,
    model: frame.model || item.model,
    usage: frame.usage,
  };
}

export function settleTools(
  tools: Record<string, ToolView>,
  to: "expired" | "error",
): Record<string, ToolView> {
  let changed = false;
  const next: Record<string, ToolView> = {};
  for (const [id, tool] of Object.entries(tools)) {
    if (tool.status === "running" || tool.status === "awaiting-approval") {
      changed = true;
      next[id] = {
        ...tool,
        status: to,
        error: to === "error" ? "Interrupted" : tool.error,
      };
    } else {
      next[id] = tool;
    }
  }
  return changed ? next : tools;
}

export function applyError(
  item: AssistantItem,
  frame: Pick<ErrorMessage, "code" | "message" | "requestId">,
): AssistantItem {
  if (item.status === "cancelled") return item;
  return {
    ...item,
    status: "error",
    detail: undefined,
    tools: settleTools(item.tools, "error"),
    error: describeChatError(frame.code, frame.message, frame.requestId),
  };
}

export function applyCancel(item: AssistantItem): AssistantItem {
  if (!isActive(item.status)) return item;
  return {
    ...item,
    status: "cancelled",
    detail: undefined,
    tools: settleTools(item.tools, "error"),
  };
}

export function applyDisconnect(item: AssistantItem): AssistantItem {
  if (!isActive(item.status)) return item;
  return {
    ...item,
    status: "error",
    detail: undefined,
    tools: settleTools(item.tools, "error"),
    error: describeChatError("CONNECTION_LOST", "Connection lost"),
  };
}

export function applyTokenFrame(item: AssistantItem, frame: TokenMessage): AssistantItem {
  return applyToken(item, frame.kind === "thinking" ? "thinking" : "assistant", frame.content);
}

const ATTACHMENT_BLOCK = /<attachment name="((?:[^"\\]|\\.)*)">\n([\s\S]*?)\n<\/attachment>/g;

function unescapeName(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

export function splitTextAttachments(content: string): {
  text: string;
  files: Array<{ name: string; bytes: number }>;
} {
  const files: Array<{ name: string; bytes: number }> = [];
  const text = content
    .replace(ATTACHMENT_BLOCK, (_, rawName: string, body: string) => {
      files.push({ name: unescapeName(rawName), bytes: body.length });
      return "";
    })
    .trim();
  return { text, files };
}

function imageViews(message: HistoryMessage): AttachmentView[] {
  if (message.images && message.images.length > 0) {
    return message.images.map((image) => ({
      ref: image.ref,
      name: image.name,
      mime: image.mime,
      kind: "image" as const,
    }));
  }
  if (message.imageRef) {
    return [{ ref: message.imageRef, name: "image", mime: "image/jpeg", kind: "image" }];
  }
  return [];
}

export function historyToItems(messages: HistoryMessage[]): ChatItem[] {
  const ordered = [...messages].sort((a, b) => a.seq - b.seq);
  const items: ChatItem[] = [];
  let current: AssistantItem | null = null;

  const assistant = (message: HistoryMessage): AssistantItem => {
    if (current) return current;
    const created = newAssistant(null, message.createdAt, {
      key: `h${message.seq}`,
      seq: message.seq,
      status: "done",
      model: message.model,
    });
    current = created;
    items.push(created);
    return created;
  };

  const replace = (next: AssistantItem) => {
    items[items.length - 1] = next;
    current = next;
  };

  for (const message of ordered) {
    if (message.role === "user") {
      current = null;
      const { text, files } = splitTextAttachments(message.content);
      const attachments: AttachmentView[] = [
        ...imageViews(message),
        ...files.map((file, index) => ({
          ref: `inline-${message.seq}-${index}`,
          name: file.name,
          mime: "text/plain",
          size: file.bytes,
          kind: "text" as const,
        })),
      ];
      items.push({
        kind: "user",
        key: `h${message.seq}`,
        seq: message.seq,
        content: text,
        attachments,
        createdAt: message.createdAt,
        delivery: "sent",
      });
      continue;
    }
    if (message.role === "assistant") {
      let item = assistant(message);
      item = { ...item, model: message.model ?? item.model };
      if (message.content.trim() !== "") {
        item = applyToken(item, "assistant", message.content);
        item = { ...item, status: "done" };
      }
      for (const call of message.toolCalls ?? []) {
        const callId = call.id ?? `${message.seq}-${call.name}`;
        item = {
          ...item,
          tools: {
            ...item.tools,
            [callId]: {
              callId,
              tool: call.name,
              params: call.arguments,
              approvalRequired: false,
              status: "success",
            },
          },
          segments: [...item.segments, { kind: "tool", callId }],
        };
      }
      replace(item);
      continue;
    }
    let item = assistant(message);
    const callId = message.toolCallId ?? `${message.seq}-${message.toolName ?? "tool"}`;
    const existing = item.tools[callId];
    const images = imageViews(message);
    const view: ToolView = {
      callId,
      tool: message.toolName ?? existing?.tool ?? "tool",
      params: existing?.params ?? {},
      approvalRequired: false,
      status: "success",
      result: message.content,
      imageRef: images[0]?.ref,
      imageMime: images[0]?.mime,
    };
    item = {
      ...item,
      tools: { ...item.tools, [callId]: view },
      segments: existing ? item.segments : [...item.segments, { kind: "tool", callId }],
    };
    replace(item);
  }
  return items;
}

export function mergeTail(history: ChatItem[], tail: ChatItem[]): ChatItem[] {
  if (tail.length === 0) return history;
  const first = tail[0];
  let base = history;
  if (first.kind === "user") {
    const lastUserIndex = findLastIndex(history, (item) => item.kind === "user");
    const last = lastUserIndex >= 0 ? history[lastUserIndex] : null;
    if (last && last.kind === "user" && last.content === first.content) {
      base = history.slice(0, lastUserIndex);
    }
  }
  return [...base, ...tail];
}

export function findLastIndex<T>(list: readonly T[], test: (value: T) => boolean): number {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (test(list[index])) return index;
  }
  return -1;
}

export function mergeOlder(older: ChatItem[], existing: ChatItem[]): ChatItem[] {
  const seen = new Set(existing.map((item) => item.key));
  const fresh = older.filter((item) => !seen.has(item.key));
  const tail = fresh[fresh.length - 1];
  const head = existing[0];
  if (
    tail &&
    head &&
    tail.kind === "assistant" &&
    head.kind === "assistant" &&
    tail.requestId === null &&
    head.requestId === null
  ) {
    const tools: Record<string, ToolView> = { ...tail.tools };
    for (const [id, view] of Object.entries(head.tools)) {
      const earlier = tools[id];
      tools[id] = earlier
        ? {
            ...earlier,
            ...view,
            params: Object.keys(earlier.params).length > 0 ? earlier.params : view.params,
          }
        : view;
    }
    const seenCalls = new Set(
      tail.segments.flatMap((segment) => (segment.kind === "tool" ? [segment.callId] : [])),
    );
    const merged: AssistantItem = {
      ...tail,
      segments: [
        ...tail.segments,
        ...head.segments.filter(
          (segment) => segment.kind !== "tool" || !seenCalls.has(segment.callId),
        ),
      ],
      tools,
      thinking: tail.thinking + head.thinking,
      model: head.model ?? tail.model,
    };
    return [...fresh.slice(0, -1), merged, ...existing.slice(1)];
  }
  return [...fresh, ...existing];
}

export function summariseArgs(params: Record<string, unknown>, limit = 96): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    let text: string;
    if (typeof value === "string") text = value;
    else if (value === null || value === undefined) continue;
    else text = JSON.stringify(value);
    parts.push(`${key}: ${text.replace(/\s+/g, " ")}`);
  }
  const joined = parts.join(", ");
  return joined.length > limit ? `${joined.slice(0, limit - 1)}…` : joined;
}

export function previewResult(view: Pick<ToolView, "result" | "error">, limit = 220): string {
  if (view.error) return view.error;
  const { result } = view;
  if (result === undefined || result === null) return "";
  let text: string;
  if (typeof result === "string") text = result;
  else {
    try {
      text = JSON.stringify(result);
    } catch {
      text = String(result);
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}
