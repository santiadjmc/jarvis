import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, statfsSync } from "node:fs";
import { Socket } from "node:net";
import os from "node:os";
import { google } from "googleapis";
import { getGoogleClient } from "../../agent/Google/googleAuth";
import { parsePing, pingArgs } from "../../utils/platform";

const execFileAsync = promisify(execFile);

export interface FetchResult {
    status: number;
    headers: { get(name: string): string | null };
    text(): Promise<string>;
    json(): Promise<any>;
}

export interface GmailHistoryPage {
    historyId?: string;
    nextPageToken?: string;
    messageIds: string[];
}

export interface GmailMessageInfo {
    id: string;
    labelIds: string[];
    from: string;
    subject: string;
}

export interface GmailLike {
    profileHistoryId(): Promise<string>;
    history(startHistoryId: string, pageToken?: string): Promise<GmailHistoryPage>;
    message(id: string): Promise<GmailMessageInfo>;
}

export interface CalendarItem {
    id: string;
    title: string;
    startMs: number | null;
    location: string;
    cancelled: boolean;
}

export interface CalendarLike {
    list(calendarId: string, timeMin: string, timeMax: string): Promise<CalendarItem[]>;
}

export interface DiskStats {
    blocks: number;
    available: number;
    blockSize: number;
}

export interface AdapterDeps {
    now(): number;
    env: NodeJS.ProcessEnv;
    fetch(url: string, init: { method?: string; headers?: Record<string, string>; timeoutMs: number }): Promise<FetchResult>;
    tcpConnect(host: string, port: number, timeoutMs: number): Promise<boolean>;
    ping(host: string, timeoutMs: number): Promise<boolean>;
    statfs(path: string): Promise<DiskStats>;
    memory(): { total: number; available: number };
    loadAverage(): { one: number; cpus: number };
    rssBytes(): number;
    gmail(): Promise<GmailLike>;
    calendar(): Promise<CalendarLike>;
}

function availableMemory(): number {
    try {
        const m = /MemAvailable:\s+(\d+) kB/.exec(readFileSync("/proc/meminfo", "utf8"));
        if (m) return Number(m[1]) * 1024;
    } catch {
        return os.freemem();
    }
    return os.freemem();
}

function header(headers: Array<{ name?: string | null; value?: string | null }> | undefined, name: string): string {
    return headers?.find(h => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";
}

export function defaultDeps(): AdapterDeps {
    return {
        now: () => Date.now(),
        env: process.env,
        async fetch(url, init) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), init.timeoutMs);
            try {
                const res = await fetch(url, { method: init.method ?? "GET", headers: init.headers, signal: controller.signal, redirect: "manual" });
                return {
                    status: res.status,
                    headers: res.headers,
                    text: async () => (await res.text()).slice(0, 65536),
                    json: () => res.json(),
                };
            } finally {
                clearTimeout(timer);
            }
        },
        tcpConnect(host, port, timeoutMs) {
            return new Promise<boolean>(resolve => {
                const socket = new Socket();
                const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
                socket.setTimeout(timeoutMs);
                socket.once("connect", () => done(true));
                socket.once("timeout", () => done(false));
                socket.once("error", () => done(false));
                socket.connect(port, host.replace(/^\[|\]$/g, ""));
            });
        },
        async ping(host, timeoutMs) {
            try {
                const { stdout } = await execFileAsync("ping", pingArgs(1, host), { timeout: timeoutMs + 2000, windowsHide: true });
                const stats = parsePing(stdout);
                return stats.packetLossPercent === null || stats.packetLossPercent < 100;
            } catch {
                return false;
            }
        },
        async statfs(path) {
            const s = statfsSync(path);
            return { blocks: Number(s.blocks), available: Number(s.bavail), blockSize: Number(s.bsize) };
        },
        memory: () => ({ total: os.totalmem(), available: availableMemory() }),
        loadAverage: () => ({ one: os.loadavg()[0], cpus: Math.max(1, os.cpus().length) }),
        rssBytes: () => process.memoryUsage().rss,
        async gmail() {
            const auth = await getGoogleClient();
            const api = google.gmail({ version: "v1", auth });
            return {
                async profileHistoryId() {
                    const res = await api.users.getProfile({ userId: "me" });
                    return String(res.data.historyId ?? "");
                },
                async history(startHistoryId, pageToken) {
                    const res = await api.users.history.list({ userId: "me", startHistoryId, historyTypes: ["messageAdded"], pageToken, maxResults: 100 });
                    const ids: string[] = [];
                    for (const h of res.data.history ?? []) for (const m of h.messagesAdded ?? []) if (m.message?.id) ids.push(m.message.id);
                    return { historyId: res.data.historyId ? String(res.data.historyId) : undefined, nextPageToken: res.data.nextPageToken ?? undefined, messageIds: ids };
                },
                async message(id) {
                    const res = await api.users.messages.get({ userId: "me", id, format: "metadata", metadataHeaders: ["From", "Subject"] });
                    return { id, labelIds: res.data.labelIds ?? [], from: header(res.data.payload?.headers, "From"), subject: header(res.data.payload?.headers, "Subject") };
                },
            };
        },
        async calendar() {
            const auth = await getGoogleClient();
            const api = google.calendar({ version: "v3", auth });
            return {
                async list(calendarId, timeMin, timeMax) {
                    const res = await api.events.list({ calendarId, timeMin, timeMax, singleEvents: true, orderBy: "startTime", maxResults: 100 });
                    return (res.data.items ?? []).map(item => ({
                        id: item.id ?? "",
                        title: item.summary ?? "",
                        startMs: item.start?.dateTime ? Date.parse(item.start.dateTime) : null,
                        location: item.location ?? "",
                        cancelled: item.status === "cancelled",
                    }));
                },
            };
        },
    };
}
