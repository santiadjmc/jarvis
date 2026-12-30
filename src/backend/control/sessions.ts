import { randomUUID } from "node:crypto";
import { getDb } from "../db/connection";
import { repos } from "../db/repositories";
import { RISK_TIERS, parseRisk, riskRank, scopeCovers, type RiskTier } from "./risk";

export const STARTERS = ["owner_turn", "suggestion", "cli", "ui"] as const;
export type SessionStarter = (typeof STARTERS)[number];

export const DEFAULT_TTL_MS = 10 * 60_000;
export const MIN_TTL_MS = 30_000;
export const MAX_TTL_MS = 8 * 60 * 60_000;
export const MAX_SESSION_RISK: RiskTier = "R2";

const KILL_KEY = "control.off";

export interface ControlSession {
    id: string;
    deviceId: string;
    scopes: string[];
    maxRisk: RiskTier;
    startedAt: number;
    expiresAt: number;
    startedBy: SessionStarter;
    startedRef: string | null;
}

export interface KillState {
    all: number | null;
    devices: Record<string, number>;
}

interface SessionRow {
    id: string;
    device_id: string;
    scopes_json: string;
    max_risk: string;
    started_at: number;
    expires_at: number;
    started_by: string;
    started_ref: string | null;
}

function toSession(row: SessionRow): ControlSession {
    let scopes: string[] = [];
    try {
        const parsed = JSON.parse(row.scopes_json);
        if (Array.isArray(parsed)) scopes = parsed.filter((s): s is string => typeof s === "string");
    } catch {
        scopes = [];
    }
    return {
        id: row.id, deviceId: row.device_id, scopes, maxRisk: parseRisk(row.max_risk) ?? "R1",
        startedAt: row.started_at, expiresAt: row.expires_at, startedBy: row.started_by as SessionStarter, startedRef: row.started_ref,
    };
}

export function killState(): KillState {
    const raw = repos().kv.get<Partial<KillState>>(KILL_KEY);
    const devices: Record<string, number> = {};
    if (raw?.devices && typeof raw.devices === "object") {
        for (const [id, at] of Object.entries(raw.devices)) if (typeof at === "number") devices[id] = at;
    }
    return { all: typeof raw?.all === "number" ? raw.all : null, devices };
}

export function isKilled(deviceId: string): boolean {
    const state = killState();
    return state.all !== null || deviceId in state.devices;
}

export function expireSessions(now = Date.now()): number {
    return Number(getDb().prepare("UPDATE control_sessions SET ended_at = ?, end_reason = 'expired' WHERE ended_at IS NULL AND expires_at <= ?").run(now, now).changes);
}

export function activeSessions(deviceId?: string, now = Date.now()): ControlSession[] {
    expireSessions(now);
    const rows = (deviceId
        ? getDb().prepare("SELECT * FROM control_sessions WHERE ended_at IS NULL AND device_id = ? ORDER BY started_at DESC").all(deviceId)
        : getDb().prepare("SELECT * FROM control_sessions WHERE ended_at IS NULL ORDER BY started_at DESC").all()) as unknown as SessionRow[];
    return rows.map(toSession);
}

export function getSession(id: string): ControlSession | undefined {
    const row = getDb().prepare("SELECT * FROM control_sessions WHERE id = ?").get(id) as SessionRow | undefined;
    return row ? toSession(row) : undefined;
}

export interface StartRequest {
    deviceId: string;
    scopes?: string[];
    maxRisk?: RiskTier;
    ttlMs?: number;
    startedBy: SessionStarter;
    ref?: string;
}

export type StartResult = { ok: true; session: ControlSession } | { ok: false; error: string };

export function normalizeScopes(scopes: string[] | undefined): string[] {
    const cleaned = (scopes ?? []).map(s => s.trim().toLowerCase()).filter(s => /^(\*|[a-z0-9_]+:(\*|[a-z0-9_]+))$/.test(s));
    return cleaned.length ? [...new Set(cleaned)].slice(0, 32) : ["*"];
}

export function startSession(req: StartRequest, now = Date.now()): StartResult {
    if (!req.deviceId) return { ok: false, error: "A device is required." };
    if (isKilled(req.deviceId)) return { ok: false, error: "Device control is switched off. Run `jarvis control on` first." };
    const ttl = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, req.ttlMs ?? DEFAULT_TTL_MS));
    const requested = req.maxRisk ?? "R1";
    const maxRisk = riskRank(requested) > riskRank(MAX_SESSION_RISK) ? MAX_SESSION_RISK : requested;
    const session: ControlSession = {
        id: randomUUID(), deviceId: req.deviceId, scopes: normalizeScopes(req.scopes), maxRisk,
        startedAt: now, expiresAt: now + ttl, startedBy: req.startedBy, startedRef: req.ref?.slice(0, 120) ?? null,
    };
    getDb().prepare("INSERT INTO control_sessions (id, device_id, scopes_json, max_risk, started_at, expires_at, started_by, started_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(session.id, session.deviceId, JSON.stringify(session.scopes), session.maxRisk, session.startedAt, session.expiresAt, session.startedBy, session.startedRef);
    return { ok: true, session };
}

export function endSession(id: string, reason: string, now = Date.now()): boolean {
    return Number(getDb().prepare("UPDATE control_sessions SET ended_at = ?, end_reason = ? WHERE id = ? AND ended_at IS NULL").run(now, reason.slice(0, 60), id).changes) > 0;
}

export function endSessions(deviceId: string | undefined, reason: string, now = Date.now()): string[] {
    const open = activeSessions(deviceId, now);
    for (const s of open) endSession(s.id, reason, now);
    return open.map(s => s.id);
}

export function findCovering(deviceId: string, capability: string | undefined, risk: RiskTier, now = Date.now()): ControlSession | undefined {
    return activeSessions(deviceId, now).find(s => scopeCovers(s.scopes, capability) && riskRank(risk) <= riskRank(s.maxRisk));
}

export function switchOff(target: string | "all", now = Date.now()): { ended: string[] } {
    const state = killState();
    if (target === "all") state.all = now;
    else state.devices[target] = now;
    repos().kv.set(KILL_KEY, state);
    return { ended: endSessions(target === "all" ? undefined : target, "kill_switch", now) };
}

export function switchOn(target: string | "all"): void {
    if (target === "all") {
        repos().kv.delete(KILL_KEY);
        return;
    }
    const state = killState();
    delete state.devices[target];
    repos().kv.set(KILL_KEY, state);
}

export function noteDeviceKill(deviceId: string, killed: boolean, now = Date.now()): void {
    if (killed) switchOff(deviceId, now);
    else if (deviceId in killState().devices) switchOn(deviceId);
}

export const RISK_LIST = RISK_TIERS;
