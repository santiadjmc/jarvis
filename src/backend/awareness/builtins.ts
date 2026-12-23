import { KIND_INFO } from "./specs";
import type { AwarenessStore, NewWatcher } from "./store";

export const SERVER_HEALTH_ID = "builtin-server-health";
export const DISK_ID = "builtin-disk";
export const GMAIL_VIP_ID = "builtin-gmail-vip";
export const CALENDAR_LEAVE_ID = "builtin-calendar-leave";
export const GITHUB_CI_ID = "builtin-github-ci";

export function builtinWatchers(): NewWatcher[] {
    return [
        {
            id: SERVER_HEALTH_ID, name: "Jarvis server", kind: "self", origin: "builtin",
            spec: { host: "127.0.0.1", strikes: 3, recoverStrikes: 2, timeoutMs: 4000 },
            rules: { byKind: { "service.down": 3, "service.recovered": 2 } },
            defaultUrgency: 3, maxUrgency: 3, breakQuiet: true, intervalMs: KIND_INFO.self.defaultIntervalMs, cooldownMs: 60 * 60_000,
        },
        {
            id: DISK_ID, name: "Disk usage", kind: "metric", origin: "builtin",
            spec: { metric: "disk", warnAt: 85, criticalAt: 95, hysteresis: 5 },
            rules: { byKind: { "metric.high": 2, "metric.critical": 3, "metric.recovered": 2 } },
            defaultUrgency: 2, maxUrgency: 3, breakQuiet: false, intervalMs: KIND_INFO.metric.defaultIntervalMs, cooldownMs: 60 * 60_000,
        },
        {
            id: GMAIL_VIP_ID, name: "VIP email", kind: "gmail", origin: "builtin", enabled: false,
            spec: { senders: [], labels: ["INBOX"], speakContent: true, maxPerPoll: 20 },
            rules: { byKind: { "email.received": 2, "email.burst": 1 } },
            defaultUrgency: 2, maxUrgency: 3, intervalMs: KIND_INFO.gmail.defaultIntervalMs, cooldownMs: 0,
        },
        {
            id: CALENDAR_LEAVE_ID, name: "Leave now", kind: "calendar", origin: "builtin", enabled: false,
            spec: { calendarId: "primary", leadMinutes: 20, lookaheadHours: 24, requireLocation: true, speakTitle: false },
            rules: { byKind: { "calendar.leave_now": 3 } },
            defaultUrgency: 3, maxUrgency: 3, intervalMs: KIND_INFO.calendar.defaultIntervalMs, cooldownMs: 0,
        },
        {
            id: GITHUB_CI_ID, name: "GitHub CI failures", kind: "github", origin: "builtin", enabled: false,
            spec: { repos: [], tokenEnv: "JARVIS_GITHUB_TOKEN", speakDetails: true },
            rules: { byKind: { "ci.failed": 2, "ci.recovered": 1 } },
            defaultUrgency: 2, maxUrgency: 2, intervalMs: KIND_INFO.github.defaultIntervalMs, cooldownMs: 0,
        },
    ];
}

export function seedBuiltins(store: AwarenessStore, now = Date.now()): string[] {
    const created: string[] = [];
    for (const w of builtinWatchers()) {
        if (store.getWatcher(w.id!)) continue;
        store.insertWatcher(w, now);
        created.push(w.id!);
    }
    return created;
}

export function isBuiltin(id: string): boolean {
    return builtinWatchers().some(w => w.id === id);
}
