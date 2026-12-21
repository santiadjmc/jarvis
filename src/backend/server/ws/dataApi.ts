import { v4 as uuid } from "uuid";
import authService from "../../auth/AuthService";
import * as data from "../../db/dataApi";
import { repos } from "../../db/repositories";
import type { MemoryRecord } from "../../db/memoryRepository";
import type { MemoryItem, ServerMessage, ValidatedClientMessage } from "../../../shared/protocol";
import type { AuthenticatedClient } from "../../types/ws";
import type { Permission } from "../../types/auth";
import connectionManager from "./ConnectionManager";
import messageRouter from "./MessageRouter";
import Log from "../../Log";
import { describeLocation, fetchWeather } from "../../utils/weather";

const DEFAULT_MEMORY_LIMIT = 50;
const DEFAULT_HORIZON_HOURS = 48;
const AGENDA_LIMIT = 30;
const HOUR_MS = 3_600_000;

function send(client: AuthenticatedClient, message: ServerMessage): void {
    connectionManager.send(client.id, JSON.stringify(message));
}

function allowed(client: AuthenticatedClient, permission: Permission, requestId: string): boolean {
    if (authService.hasPermission(client.apiKeyId, permission)) return true;
    Log.warn("Data request rejected: missing permission", { clientId: client.id, permission });
    send(client, {
        type: "error",
        id: uuid(),
        code: "PERMISSION_DENIED",
        message: `This API key is missing the ${permission} permission.`,
        requestId,
    });
    return false;
}

function toMemoryItem(record: MemoryRecord): MemoryItem {
    return {
        id: record.id,
        content: record.content,
        type: record.type,
        source: record.source,
        untrusted: record.untrusted,
        pinned: record.pinned,
        tags: record.tags,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
    };
}

type Of<T extends ValidatedClientMessage["type"]> = Extract<ValidatedClientMessage, { type: T }>;

function handleStats(client: AuthenticatedClient, message: Of<"data_stats">): void {
    if (!allowed(client, "admin:*", message.id)) return;
    const stats = data.getStats();
    send(client, {
        type: "data_stats_response",
        id: uuid(),
        requestId: message.id,
        stats: {
            dbSizeBytes: stats.dbSizeBytes,
            memories: stats.memories,
            conversations: stats.conversations,
            tasks: stats.tasks,
            events: stats.events,
            subagentRuns: stats.subagentRuns,
        },
    });
}

function handleMemories(client: AuthenticatedClient, message: Of<"memories_list">): void {
    if (!allowed(client, "admin:*", message.id)) return;
    const limit = message.limit ?? DEFAULT_MEMORY_LIMIT;
    const rows = message.query
        ? data.searchMemories(message.query, limit + 1).filter(m => !message.pinnedOnly || m.pinned)
        : data.listMemories({ limit: limit + 1, offset: message.offset, pinnedOnly: message.pinnedOnly });
    send(client, {
        type: "memories_list_response",
        id: uuid(),
        requestId: message.id,
        memories: rows.slice(0, limit).map(toMemoryItem),
        hasMore: rows.length > limit,
    });
}

function handleMemoryDelete(client: AuthenticatedClient, message: Of<"memory_delete">): void {
    if (!allowed(client, "admin:*", message.id)) return;
    const deleted = data.deleteMemory(message.memoryId);
    send(client, { type: "memory_delete_response", id: uuid(), requestId: message.id, memoryId: message.memoryId, deleted });
}

function handleAgenda(client: AuthenticatedClient, message: Of<"agenda_get">): void {
    if (!allowed(client, "chat:history", message.id)) return;
    const now = Date.now();
    const until = now + (message.horizonHours ?? DEFAULT_HORIZON_HOURS) * HOUR_MS;
    const { tasks, calendar } = repos();
    const mine = tasks.list().filter(t => t.owner === null || t.owner === client.apiKeyId);
    send(client, {
        type: "agenda_response",
        id: uuid(),
        requestId: message.id,
        tasks: mine
            .filter(t => t.status === "failed" || t.dueAt <= until)
            .slice(0, AGENDA_LIMIT)
            .map(t => ({
                id: t.id,
                instructions: t.instructions.slice(0, 300),
                dueAt: t.dueAt,
                recurringEveryMs: t.recurringEveryMs,
                status: t.status,
                lastError: t.lastError,
            })),
        events: calendar
            .range(now - HOUR_MS, until)
            .slice(0, AGENDA_LIMIT)
            .map(e => ({ id: e.id, title: e.title, location: e.location, startAt: e.startAt, endAt: e.endAt })),
    });
}

async function handleWeather(client: AuthenticatedClient, message: Of<"weather_get">): Promise<void> {
    if (!allowed(client, "chat:history", message.id)) return;
    try {
        const weather = await fetchWeather(message.location);
        send(client, {
            type: "weather_response",
            id: uuid(),
            requestId: message.id,
            location: describeLocation(weather),
            tempC: weather.tempC,
            feelsLikeC: weather.feelsLikeC,
            humidityPercent: weather.humidityPercent,
            windKmph: weather.windKmph,
            description: weather.description,
        });
    } catch (err: any) {
        Log.warn("Weather lookup failed", { error: err.message });
        send(client, { type: "error", id: uuid(), code: "HANDLER_ERROR", message: "Weather is not available right now.", requestId: message.id });
    }
}

export function registerDataHandlers(): void {
    messageRouter.register("data_stats", (client, message) => {
        if (message.type === "data_stats") handleStats(client, message);
    });
    messageRouter.register("memories_list", (client, message) => {
        if (message.type === "memories_list") handleMemories(client, message);
    });
    messageRouter.register("memory_delete", (client, message) => {
        if (message.type === "memory_delete") handleMemoryDelete(client, message);
    });
    messageRouter.register("agenda_get", (client, message) => {
        if (message.type === "agenda_get") handleAgenda(client, message);
    });
    messageRouter.register("weather_get", (client, message) => {
        if (message.type === "weather_get") void handleWeather(client, message);
    });
}
