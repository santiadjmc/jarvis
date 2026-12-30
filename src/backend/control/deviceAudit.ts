import { getDb } from "../db/connection";
import { GENESIS_HASH, verifyChain, type ChainCheck, type ChainRecord } from "./auditChain";

const MAX_BATCH = 200;

interface Row {
    seq: number;
    ts: number;
    device_id: string;
    session_id: string | null;
    tool: string;
    risk: string | null;
    outcome: string | null;
    duration_ms: number | null;
    args: string;
    summary: string;
    prev_hash: string;
    hash: string;
}

function toRecord(r: Row): ChainRecord {
    return {
        seq: r.seq, ts: r.ts, deviceId: r.device_id, sessionId: r.session_id ?? "", tool: r.tool, risk: r.risk ?? "",
        outcome: (r.outcome ?? "ok") as ChainRecord["outcome"], durationMs: r.duration_ms ?? 0, args: r.args, summary: r.summary,
        prevHash: r.prev_hash, hash: r.hash,
    };
}

export function deviceHead(deviceId: string): { nextSeq: number; lastHash: string } {
    const row = getDb().prepare("SELECT seq, hash FROM tool_audit WHERE source = 'device' AND device_id = ? ORDER BY seq DESC LIMIT 1").get(deviceId) as { seq: number; hash: string } | undefined;
    return row ? { nextSeq: row.seq + 1, lastHash: row.hash } : { nextSeq: 0, lastHash: GENESIS_HASH };
}

export function loadDeviceChain(deviceId: string): ChainRecord[] {
    const rows = getDb().prepare("SELECT * FROM tool_audit WHERE source = 'device' AND device_id = ? ORDER BY seq ASC").all(deviceId) as unknown as Row[];
    return rows.map(toRecord);
}

export function deviceIdsWithAudit(): string[] {
    const rows = getDb().prepare("SELECT DISTINCT device_id FROM tool_audit WHERE source = 'device' AND device_id IS NOT NULL ORDER BY device_id").all() as Array<{ device_id: string }>;
    return rows.map(r => r.device_id);
}

export function verifyDevice(deviceId: string): ChainCheck {
    const chain = loadDeviceChain(deviceId);
    if (chain.length === 0) return verifyChain(chain);
    return verifyChain(chain, { prevHash: chain[0].seq === 0 ? GENESIS_HASH : chain[0].prevHash, nextSeq: chain[0].seq });
}

export interface SyncResult {
    accepted: number;
    lastSeq: number;
    rejected?: string;
}

export function ingestDeviceAudit(deviceId: string, entries: ChainRecord[]): SyncResult {
    const head = deviceHead(deviceId);
    const batch = entries.slice(0, MAX_BATCH).filter(e => e.seq >= head.nextSeq).sort((a, b) => a.seq - b.seq);
    const lastSeq = head.nextSeq - 1;
    if (batch.length === 0) return { accepted: 0, lastSeq };
    if (batch.some(e => e.deviceId !== deviceId)) return { accepted: 0, lastSeq, rejected: "entry belongs to a different device" };
    const anchored = head.nextSeq === 0 && batch[0].seq !== 0 ? { prevHash: batch[0].prevHash, nextSeq: batch[0].seq } : { prevHash: head.lastHash, nextSeq: head.nextSeq };
    const check = verifyChain(batch, anchored);
    if (!check.ok) return { accepted: 0, lastSeq, rejected: check.reason };
    const db = getDb();
    const insert = db.prepare(
        "INSERT OR IGNORE INTO tool_audit (ts, level, tool, args, approval, success, summary, duration_ms, source, device_id, session_id, risk, seq, prev_hash, hash, outcome) VALUES (?, 'device', ?, ?, 'auto', ?, ?, ?, 'device', ?, ?, ?, ?, ?, ?, ?)",
    );
    db.exec("BEGIN IMMEDIATE");
    try {
        for (const e of batch) {
            insert.run(
                e.ts, e.tool, e.args, e.outcome === "ok" ? 1 : 0, e.summary, e.durationMs,
                e.deviceId, e.sessionId || null, e.risk || null, e.seq, e.prevHash, e.hash, e.outcome,
            );
        }
        db.exec("COMMIT");
    } catch (err) {
        db.exec("ROLLBACK");
        throw err;
    }
    return { accepted: batch.length, lastSeq: batch[batch.length - 1].seq };
}
