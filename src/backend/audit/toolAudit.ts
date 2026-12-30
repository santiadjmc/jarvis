import Log from "../Log";
import { getDb } from "../db/connection";
import { redactSecrets } from "../utils/egressGuard";

export type AuditApproval = "auto" | "user" | "not-required" | "denied" | "timeout" | "blocked";

export interface AuditEntry {
    ts?: number;
    level: string;
    tool: string;
    args: unknown;
    approval: AuditApproval;
    success?: boolean;
    summary?: string;
    clientId?: string;
    conversationId?: string;
    requestId?: string;
    durationMs?: number;
    deviceId?: string;
    sessionId?: string;
    risk?: string;
}

export interface AuditRow {
    id: number;
    ts: number;
    level: string;
    tool: string;
    args: string;
    approval: AuditApproval;
    success: boolean | null;
    summary: string;
    clientId: string | null;
    conversationId: string | null;
    requestId: string | null;
    durationMs: number | null;
    source: string;
    deviceId: string | null;
    sessionId: string | null;
    risk: string | null;
}

const MAX_ARGS = 2000;
const MAX_SUMMARY = 600;
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
let pruned = false;

function clip(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function summarize(value: unknown, max = MAX_SUMMARY): string {
    let text: string;
    try {
        text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
    } catch {
        text = String(value);
    }
    return clip(redactSecrets(text).text, max);
}

export function recordToolAudit(entry: AuditEntry): void {
    try {
        const db = getDb();
        if (!pruned) {
            pruned = true;
            db.prepare("DELETE FROM tool_audit WHERE ts < ?").run(Date.now() - RETENTION_MS);
        }
        db.prepare(
            "INSERT INTO tool_audit (ts, level, tool, args, approval, success, summary, client_id, conversation_id, request_id, duration_ms, device_id, session_id, risk) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
            entry.ts ?? Date.now(), entry.level, entry.tool, summarize(entry.args, MAX_ARGS), entry.approval,
            entry.success === undefined ? null : entry.success ? 1 : 0, entry.summary ? summarize(entry.summary) : "",
            entry.clientId ?? null, entry.conversationId ?? null, entry.requestId ?? null, entry.durationMs ?? null,
            entry.deviceId ?? null, entry.sessionId ?? null, entry.risk ?? null,
        );
        if (entry.approval === "auto") Log.info("Tool auto-executed", { tool: entry.tool, level: entry.level, success: entry.success });
    } catch (err: any) {
        Log.warn("Could not write the tool audit log", { error: err.message });
    }
}

export function listToolAudit(opts: { limit?: number; tool?: string; autoOnly?: boolean; since?: number; deviceId?: string; source?: string } = {}): AuditRow[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (opts.tool) { where.push("tool = ?"); args.push(opts.tool); }
    if (opts.autoOnly) where.push("approval = 'auto'");
    if (opts.since) { where.push("ts >= ?"); args.push(opts.since); }
    if (opts.deviceId) { where.push("device_id = ?"); args.push(opts.deviceId); }
    if (opts.source) { where.push("source = ?"); args.push(opts.source); }
    const sql = `SELECT * FROM tool_audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    const rows = getDb().prepare(sql).all(...args, Math.max(1, Math.min(opts.limit ?? 50, 1000))) as any[];
    return rows.map(r => ({
        id: r.id, ts: r.ts, level: r.level, tool: r.tool, args: r.args, approval: r.approval,
        success: r.success === null ? null : r.success === 1, summary: r.summary,
        clientId: r.client_id, conversationId: r.conversation_id, requestId: r.request_id, durationMs: r.duration_ms,
        source: r.source, deviceId: r.device_id, sessionId: r.session_id, risk: r.risk,
    }));
}
