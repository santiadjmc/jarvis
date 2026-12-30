import { createHash } from "node:crypto";

export const GENESIS_HASH = "0".repeat(64);
const SEP = "\u001f";

export type AuditOutcome = "ok" | "error" | "denied" | "killed";

export interface ChainRecord {
    seq: number;
    ts: number;
    deviceId: string;
    sessionId: string;
    tool: string;
    risk: string;
    outcome: AuditOutcome;
    durationMs: number;
    args: string;
    summary: string;
    prevHash: string;
    hash: string;
}

function clean(value: string): string {
    return value.split(SEP).join(" ").replace(/\r?\n/g, " ");
}

export function canonical(r: Omit<ChainRecord, "hash" | "prevHash">): string {
    return [
        String(Math.trunc(r.seq)), String(Math.trunc(r.ts)), clean(r.deviceId), clean(r.sessionId), clean(r.tool),
        clean(r.risk), r.outcome, String(Math.trunc(r.durationMs)), clean(r.args), clean(r.summary),
    ].join(SEP);
}

export function chainHash(prevHash: string, record: Omit<ChainRecord, "hash" | "prevHash">): string {
    return createHash("sha256").update(`${prevHash}\n${canonical(record)}`).digest("hex");
}

export interface ChainCheck {
    ok: boolean;
    checked: number;
    lastSeq: number | null;
    lastHash: string;
    brokenAt?: number;
    reason?: string;
}

export function verifyChain(records: ChainRecord[], anchor: { prevHash?: string; nextSeq?: number } = {}): ChainCheck {
    let prev = anchor.prevHash ?? GENESIS_HASH;
    let expectedSeq = anchor.nextSeq;
    let lastSeq: number | null = null;
    let checked = 0;
    for (const r of records) {
        if (expectedSeq !== undefined && r.seq !== expectedSeq) {
            return { ok: false, checked, lastSeq, lastHash: prev, brokenAt: r.seq, reason: `sequence gap: expected ${expectedSeq}, found ${r.seq}` };
        }
        if (r.prevHash !== prev) {
            return { ok: false, checked, lastSeq, lastHash: prev, brokenAt: r.seq, reason: "previous hash does not match the chain" };
        }
        if (chainHash(prev, r) !== r.hash) {
            return { ok: false, checked, lastSeq, lastHash: prev, brokenAt: r.seq, reason: "entry was altered after it was written" };
        }
        prev = r.hash;
        lastSeq = r.seq;
        expectedSeq = r.seq + 1;
        checked++;
    }
    return { ok: true, checked, lastSeq, lastHash: prev };
}
