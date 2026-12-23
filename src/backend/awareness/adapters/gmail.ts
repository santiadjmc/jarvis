import { clean, senderAddress, senderName } from "../text";
import type { NewEvent, PollResult, WatcherRow } from "../types";
import type { AdapterDeps } from "./deps";

interface GmailCursor {
    historyId?: string;
}

const BURST_THRESHOLD = 5;
const MAX_PAGES = 5;

export function senderMatches(address: string, senders: string[]): boolean {
    const a = address.toLowerCase();
    return senders.some(raw => {
        const s = raw.trim().toLowerCase();
        if (!s) return false;
        if (s.startsWith("@")) return a.endsWith(s);
        if (s.includes("@")) return a === s;
        return a.endsWith(`@${s}`) || a.includes(s);
    });
}

function isNotFound(err: any): boolean {
    return err?.code === 404 || err?.status === 404 || err?.response?.status === 404;
}

export async function pollGmail(watcher: WatcherRow, deps: AdapterDeps): Promise<PollResult> {
    const spec = watcher.spec;
    const api = await deps.gmail();
    const cursor = (watcher.cursor ?? {}) as GmailCursor;
    if (!cursor.historyId) {
        return { events: [], cursor: { historyId: await api.profileHistoryId() } satisfies GmailCursor };
    }
    const ids: string[] = [];
    let historyId = cursor.historyId;
    let pageToken: string | undefined;
    try {
        for (let page = 0; page < MAX_PAGES; page++) {
            const res = await api.history(cursor.historyId, pageToken);
            for (const id of res.messageIds) if (!ids.includes(id)) ids.push(id);
            if (res.historyId) historyId = res.historyId;
            pageToken = res.nextPageToken;
            if (!pageToken) break;
        }
    } catch (err) {
        if (isNotFound(err)) return { events: [], cursor: { historyId: await api.profileHistoryId() } satisfies GmailCursor };
        throw err;
    }
    const wanted = (spec.labels as string[]).map(l => l.toUpperCase());
    const matched: Array<{ id: string; from: string; subject: string; labels: string[] }> = [];
    for (const id of ids.slice(-100)) {
        let info;
        try {
            info = await api.message(id);
        } catch (err) {
            if (isNotFound(err)) continue;
            throw err;
        }
        const labels = info.labelIds.map(l => l.toUpperCase());
        if (wanted.length > 0 && !wanted.some(l => labels.includes(l))) continue;
        if (labels.includes("SENT") || labels.includes("DRAFT")) continue;
        const from = senderAddress(info.from);
        const senders = spec.senders as string[];
        if (senders.length > 0 && !senderMatches(from, senders)) continue;
        matched.push({ id, from: info.from, subject: info.subject, labels });
    }
    const now = deps.now();
    const events: NewEvent[] = [];
    if (matched.length > BURST_THRESHOLD) {
        events.push({
            source: "gmail", kind: "email.burst", dedupeKey: `gmail:burst:${cursor.historyId}:${historyId}`, occurredAt: now,
            subject: `${matched.length} new emails`, facts: { count: matched.length }, untrusted: true, taintSources: ["gmail"], severityHint: 1, alertKey: `email:burst:${watcher.id}`,
        });
    } else {
        for (const m of matched.slice(0, spec.maxPerPoll as number)) {
            events.push({
                source: "gmail", kind: "email.received", dedupeKey: `gmail:${m.id}`, occurredAt: now,
                subject: clean(m.subject, 160) || "(no subject)",
                facts: {
                    from: clean(m.from, 200), fromAddr: senderAddress(m.from), senderName: clean(senderName(m.from), 80), subject: clean(m.subject, 200),
                    labels: m.labels.join(","), messageId: m.id,
                },
                untrusted: true, taintSources: ["gmail"], severityHint: 2, alertKey: `email:${m.id}`,
            });
        }
    }
    return { events, cursor: { historyId } satisfies GmailCursor };
}
