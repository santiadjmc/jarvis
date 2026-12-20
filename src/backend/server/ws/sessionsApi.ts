import { v4 as uuid } from "uuid";
import aiOrchestrator from "../../ai";
import conversationManager from "../../ai/ConversationManager";
import authService from "../../auth/AuthService";
import { ownedBy, type MessageRecord } from "../../db/conversationRepository";
import type { SessionSnapshot } from "../../db/historyPersistence";
import { repos } from "../../db/repositories";
import { decodeImageRefs } from "../../attachments/refs";
import type { HistoryMessage, ServerMessage, ValidatedClientMessage } from "../../../shared/protocol";
import type { AuthenticatedClient } from "../../types/ws";
import type { Permission } from "../../types/auth";
import connectionManager from "./ConnectionManager";
import messageRouter from "./MessageRouter";
import streamManager from "./StreamManager";
import Log from "../../Log";

const DEFAULT_LIST_LIMIT = 30;
const DEFAULT_HISTORY_LIMIT = 50;
const UNTITLED = "New chat";

let unsubscribe: (() => void) | null = null;

function send(client: AuthenticatedClient, message: ServerMessage): void {
    connectionManager.send(client.id, JSON.stringify(message));
}

function fail(client: AuthenticatedClient, requestId: string, code: string, text: string): void {
    send(client, { type: "error", id: uuid(), code, message: text, requestId });
}

function allowed(client: AuthenticatedClient, permission: Permission, requestId: string): boolean {
    if (authService.hasPermission(client.apiKeyId, permission)) return true;
    Log.warn("Session request rejected: missing permission", { clientId: client.id, permission });
    fail(client, requestId, "PERMISSION_DENIED", `This API key is missing the ${permission} permission.`);
    return false;
}

export function encodeSessionCursor(cursor: { updatedAt: number; id: string }): string {
    return Buffer.from(JSON.stringify([cursor.updatedAt, cursor.id])).toString("base64url");
}

export function decodeSessionCursor(raw: string): { updatedAt: number; id: string } | null {
    try {
        const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf-8"));
        if (Array.isArray(parsed) && typeof parsed[0] === "number" && Number.isFinite(parsed[0]) && typeof parsed[1] === "string") {
            return { updatedAt: parsed[0], id: parsed[1] };
        }
    } catch {
        return null;
    }
    return null;
}

export function toHistoryMessage(r: MessageRecord): HistoryMessage {
    const message: HistoryMessage = { seq: r.seq, role: r.role === "system" ? "assistant" : r.role, content: r.content, createdAt: r.createdAt };
    if (r.model) message.model = r.model;
    if (r.toolName) message.toolName = r.toolName;
    if (r.toolCallId) message.toolCallId = r.toolCallId;
    const images = decodeImageRefs(r.imageRef);
    if (images.length > 0) {
        message.images = images;
        message.imageRef = images[0].ref;
    } else if (r.imageRef && !r.imageRef.startsWith("[")) {
        message.imageRef = r.imageRef;
    }
    if (Array.isArray(r.toolCalls) && r.toolCalls.length > 0) {
        const calls = (r.toolCalls as Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>)
            .filter(c => typeof c?.function?.name === "string")
            .map(c => ({
                ...(typeof c.id === "string" ? { id: c.id } : {}),
                name: c.function!.name as string,
                arguments: (c.function!.arguments && typeof c.function!.arguments === "object" ? c.function!.arguments : {}) as Record<string, unknown>,
            }));
        if (calls.length > 0) message.toolCalls = calls;
    }
    return message;
}

function handleList(client: AuthenticatedClient, message: Extract<ValidatedClientMessage, { type: "sessions_list" }>): void {
    if (!allowed(client, "chat:history", message.id)) return;
    let before: { updatedAt: number; id: string } | undefined;
    if (message.before !== undefined) {
        before = decodeSessionCursor(message.before) ?? undefined;
        if (!before) {
            fail(client, message.id, "INVALID_VALUE", "Invalid cursor.");
            return;
        }
    }
    const page = repos().conversations.listSessions(client.apiKeyId, { limit: message.limit ?? DEFAULT_LIST_LIMIT, before, query: message.query });
    send(client, {
        type: "sessions_list_result",
        id: uuid(),
        requestId: message.id,
        sessions: page.sessions.map(s => ({
            sessionId: s.sessionId,
            title: s.title ?? UNTITLED,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt,
            messageCount: s.messageCount,
            preview: s.preview.replace(/\s+/g, " ").trim().slice(0, 160),
            ...(s.modelOverride ? { model: s.modelOverride } : {}),
        })),
        ...(page.next ? { nextCursor: encodeSessionCursor(page.next) } : {}),
    });
}

function handleHistory(client: AuthenticatedClient, message: Extract<ValidatedClientMessage, { type: "history_get" }>): void {
    if (!allowed(client, "chat:history", message.id)) return;
    let beforeSeq: number | undefined;
    if (message.before !== undefined) {
        beforeSeq = /^\d+$/.test(message.before) ? Number(message.before) : undefined;
        if (beforeSeq === undefined) {
            fail(client, message.id, "INVALID_VALUE", "Invalid cursor.");
            return;
        }
    }
    const { conversations } = repos();
    const record = conversations.findBySession(client.apiKeyId, message.sessionId);
    if (!record) {
        fail(client, message.id, "CONVERSATION_NOT_FOUND", `No session ${message.sessionId}.`);
        return;
    }
    const page = conversations.messagesPage(record.id, { beforeSeq, limit: message.limit ?? DEFAULT_HISTORY_LIMIT });
    send(client, {
        type: "history_result",
        id: uuid(),
        requestId: message.id,
        sessionId: record.sessionId,
        messages: page.messages.map(toHistoryMessage),
        ...(record.modelOverride ? { model: record.modelOverride } : {}),
        ...(page.nextBeforeSeq !== undefined ? { nextCursor: String(page.nextBeforeSeq) } : {}),
    });
}

function handleRename(client: AuthenticatedClient, message: Extract<ValidatedClientMessage, { type: "session_rename" }>): void {
    if (!allowed(client, "sessions:manage", message.id)) return;
    if (!conversationManager.renameSession(client.apiKeyId, message.sessionId, message.title)) {
        fail(client, message.id, "CONVERSATION_NOT_FOUND", `No session ${message.sessionId}.`);
        return;
    }
    send(client, { type: "session_rename_result", id: uuid(), requestId: message.id, sessionId: message.sessionId, title: message.title });
}

function handleDelete(client: AuthenticatedClient, message: Extract<ValidatedClientMessage, { type: "session_delete" }>): void {
    if (!allowed(client, "sessions:manage", message.id)) return;
    const stopped = aiOrchestrator.cancelSessionTurns(client.apiKeyId, message.sessionId);
    const { removed, conversationIds } = conversationManager.removeSession(client.apiKeyId, message.sessionId);
    for (const turn of stopped) endDeletedTurn(turn.clientId, turn.requestId);
    if (!removed && stopped.length === 0) {
        fail(client, message.id, "CONVERSATION_NOT_FOUND", `No session ${message.sessionId}.`);
        return;
    }
    const doomed = new Set(conversationIds);
    for (const stream of streamManager.getAll()) {
        if (!doomed.has(stream.sessionId)) continue;
        if (aiOrchestrator.cancelStream(stream.requestId)) endDeletedTurn(stream.clientId, stream.requestId);
    }
    send(client, { type: "session_delete_result", id: uuid(), requestId: message.id, sessionId: message.sessionId, deleted: true });
    const pushed = JSON.stringify({ type: "session_deleted", id: uuid(), sessionId: message.sessionId } satisfies ServerMessage);
    for (const other of connectionManager.getAll()) {
        if (other.apiKeyId === client.apiKeyId) connectionManager.send(other.id, pushed);
    }
}

function endDeletedTurn(clientId: string, requestId: string): void {
    connectionManager.send(clientId, JSON.stringify({
        type: "error",
        id: uuid(),
        code: "CONVERSATION_NOT_FOUND",
        message: "This session was deleted.",
        requestId,
    } satisfies ServerMessage));
}

function broadcastUpdate(snapshot: SessionSnapshot): void {
    const payload = JSON.stringify({
        type: "session_updated",
        id: uuid(),
        sessionId: snapshot.sessionId,
        title: snapshot.title ?? UNTITLED,
        updatedAt: snapshot.updatedAt,
        messageCount: snapshot.messageCount,
    } satisfies ServerMessage);
    for (const client of connectionManager.getAll()) {
        if (ownedBy(snapshot.clientId, client.apiKeyId)) connectionManager.send(client.id, payload);
    }
}

export function registerSessionHandlers(): void {
    messageRouter.register("sessions_list", (client, message) => {
        if (message.type === "sessions_list") handleList(client, message);
    });
    messageRouter.register("history_get", (client, message) => {
        if (message.type === "history_get") handleHistory(client, message);
    });
    messageRouter.register("session_rename", (client, message) => {
        if (message.type === "session_rename") handleRename(client, message);
    });
    messageRouter.register("session_delete", (client, message) => {
        if (message.type === "session_delete") handleDelete(client, message);
    });
    unsubscribe?.();
    unsubscribe = conversationManager.onSessionUpdated(broadcastUpdate);
}
