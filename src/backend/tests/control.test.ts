import "./isolateDataDir";
import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDb } from "../db/connection";
import { GENESIS_HASH, chainHash, verifyChain, type ChainRecord } from "../control/auditChain";
import { riskOf, scopeCovers } from "../control/risk";
import { activeSessions, endSessions, isKilled, killState, noteDeviceKill, startSession, switchOff, switchOn } from "../control/sessions";
import { evaluateDeviceCall } from "../control/gate";
import { deviceHead, ingestDeviceAudit, verifyDevice } from "../control/deviceAudit";
import toolRegistry from "../tools/registry";
import { main } from "../../cli";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, runMigrations } from "../db/migrations";

const DEVICE = "pc-1";

function makeChain(deviceId: string, count: number, from = 0, prev = GENESIS_HASH): ChainRecord[] {
    const out: ChainRecord[] = [];
    let prevHash = prev;
    for (let i = 0; i < count; i++) {
        const base = { seq: from + i, ts: 1_700_000_000_000 + i, deviceId, sessionId: "s1", tool: "pc_media", risk: "R1", outcome: "ok" as const, durationMs: 5, args: '{"action":"play"}', summary: "ok" };
        const hash = chainHash(prevHash, base);
        out.push({ ...base, prevHash, hash });
        prevHash = hash;
    }
    return out;
}

beforeEach(() => {
    const db = getDb();
    db.exec("DELETE FROM control_sessions");
    db.exec("DELETE FROM tool_audit");
    db.exec("DELETE FROM kv WHERE key = 'control.off'");
});

test("a chain verifies and any edit, reorder or gap is caught", () => {
    const chain = makeChain(DEVICE, 5);
    assert.equal(verifyChain(chain).ok, true);
    const edited = chain.map(r => ({ ...r }));
    edited[2].args = '{"action":"stop"}';
    const bad = verifyChain(edited);
    assert.equal(bad.ok, false);
    assert.equal(bad.brokenAt, 2);
    assert.equal(verifyChain([chain[0], chain[2]]).ok, false);
    assert.equal(verifyChain([chain[1], chain[0]]).ok, false);
});

test("the hash of a fixed entry is the vector the desktop and the phone check against", () => {
    const hash = chainHash(GENESIS_HASH, { seq: 0, ts: 1700000000000, deviceId: "pc-1", sessionId: "s1", tool: "pc_media", risk: "R1", outcome: "ok", durationMs: 5, args: '{"action":"play"}', summary: "ok" });
    assert.equal(hash, "5339654056f9fb7808438a128db1e64c08f9c137697d45db8f8ca3f184d55fa4");
});

test("field separators and newlines inside a value cannot forge a neighbouring field", () => {
    const a = chainHash(GENESIS_HASH, { seq: 0, ts: 1, deviceId: "d", sessionId: "", tool: "t", risk: "R1", outcome: "ok", durationMs: 0, args: "x\u001fy", summary: "" });
    const b = chainHash(GENESIS_HASH, { seq: 0, ts: 1, deviceId: "d", sessionId: "", tool: "t", risk: "R1", outcome: "ok", durationMs: 0, args: "x y", summary: "" });
    assert.equal(a, b);
});

test("risk tiers follow the action, not just the tool", () => {
    const media = toolRegistry.get("pc_media")!;
    assert.equal(riskOf(media, { action: "status" }), "R0");
    assert.equal(riskOf(media, { action: "play" }), "R1");
    assert.equal(riskOf(toolRegistry.get("pc_windows")!, { action: "close" }), "R2");
    assert.equal(riskOf({ name: "x", requiresApproval: false, alwaysAsk: true }), "R3");
    assert.equal(scopeCovers(["pc:*"], "pc:media"), true);
    assert.equal(scopeCovers(["pc:*"], "device:tap"), false);
    assert.equal(scopeCovers(["*"], "device:tap"), true);
});

test("sessions expire, are capped at R2 and refuse to start while switched off", () => {
    const t0 = Date.now();
    const res = startSession({ deviceId: DEVICE, scopes: ["pc:*"], maxRisk: "R3", ttlMs: 60_000, startedBy: "cli" }, t0);
    assert.ok(res.ok);
    if (!res.ok) return;
    assert.equal(res.session.maxRisk, "R2");
    assert.equal(activeSessions(DEVICE, t0 + 1000).length, 1);
    assert.equal(activeSessions(DEVICE, t0 + 61_000).length, 0);
    switchOff(DEVICE);
    const refused = startSession({ deviceId: DEVICE, startedBy: "cli" });
    assert.equal(refused.ok, false);
    switchOn(DEVICE);
    assert.equal(startSession({ deviceId: DEVICE, startedBy: "cli" }).ok, true);
});

test("the kill switch ends sessions and a device report switches only that device", () => {
    startSession({ deviceId: DEVICE, startedBy: "cli" });
    startSession({ deviceId: "phone-1", startedBy: "cli" });
    noteDeviceKill(DEVICE, true);
    assert.equal(isKilled(DEVICE), true);
    assert.equal(isKilled("phone-1"), false);
    assert.equal(activeSessions(DEVICE).length, 0);
    assert.equal(activeSessions("phone-1").length, 1);
    noteDeviceKill(DEVICE, false);
    assert.equal(isKilled(DEVICE), false);
    switchOff("all");
    assert.equal(isKilled("phone-1"), true);
    assert.notEqual(killState().all, null);
    switchOn("all");
    assert.equal(isKilled("phone-1"), false);
});

const media = () => toolRegistry.get("pc_media")!;
const lock = () => toolRegistry.get("pc_lock_screen")!;

test("without a session the existing approval and autonomy behaviour is unchanged", () => {
    const ask = evaluateDeviceCall({ spec: lock(), params: {}, deviceId: DEVICE, autonomy: "ask", tainted: false });
    assert.ok(ask.allow && ask.needsApproval);
    const full = evaluateDeviceCall({ spec: lock(), params: {}, deviceId: DEVICE, autonomy: "full", tainted: false });
    assert.ok(full.allow && !full.needsApproval);
    const read = evaluateDeviceCall({ spec: media(), params: { action: "status" }, deviceId: DEVICE, autonomy: "ask", tainted: false });
    assert.ok(read.allow && !read.needsApproval && read.risk === "R0");
});

test("a covering session pre-approves R1 and R2 but never R3", () => {
    startSession({ deviceId: DEVICE, scopes: ["pc:*"], maxRisk: "R2", startedBy: "owner_turn" });
    const r2 = evaluateDeviceCall({ spec: lock(), params: {}, deviceId: DEVICE, autonomy: "ask", tainted: false });
    assert.ok(r2.allow && !r2.needsApproval && r2.sessionId);
    const r3 = evaluateDeviceCall({ spec: { name: "pc_x", capability: "pc:x", requiresApproval: true, alwaysAsk: true }, params: {}, deviceId: DEVICE, autonomy: "ask", tainted: false });
    assert.ok(r3.allow && r3.needsApproval && r3.risk === "R3");
    const outside = evaluateDeviceCall({ spec: toolRegistry.get("device_tap")!, params: {}, deviceId: DEVICE, autonomy: "ask", tainted: false });
    assert.ok(outside.allow && outside.needsApproval && !outside.sessionId);
});

test("untrusted context cannot start an R2 action on its own, even in full autonomy", () => {
    const alone = evaluateDeviceCall({ spec: lock(), params: {}, deviceId: DEVICE, autonomy: "full", tainted: true });
    assert.ok(alone.allow && alone.needsApproval && alone.reason === "untrusted_context");
    startSession({ deviceId: DEVICE, scopes: ["pc:*"], maxRisk: "R2", startedBy: "owner_turn" });
    const inside = evaluateDeviceCall({ spec: lock(), params: {}, deviceId: DEVICE, autonomy: "full", tainted: true });
    assert.ok(inside.allow && !inside.needsApproval);
    const r1 = evaluateDeviceCall({ spec: media(), params: { action: "play" }, deviceId: DEVICE, autonomy: "full", tainted: true });
    assert.ok(r1.allow && !r1.needsApproval);
});

test("a switched-off device refuses every call", () => {
    switchOff(DEVICE);
    const decision = evaluateDeviceCall({ spec: media(), params: { action: "status" }, deviceId: DEVICE, autonomy: "full", tainted: false });
    assert.equal(decision.allow, false);
});

test("control_session cannot be driven from untrusted context, watchers or subagents", async () => {
    const spec = toolRegistry.get("control_session")!;
    const tainted = await spec.execute({ action: "start", device: DEVICE }, { clientId: "c", requestId: "r", provenance: { tainted: true, sources: ["fetch_url"] } });
    assert.equal(tainted.success, false);
    const watcher = await spec.execute({ action: "start", device: DEVICE }, { clientId: "watcher:w1", requestId: "r" });
    assert.equal(watcher.success, false);
    const sub = await spec.execute({ action: "stop", device: DEVICE }, { clientId: "c", requestId: "r", subagentRunId: "run1" });
    assert.equal(sub.success, false);
    const status = await spec.execute({ action: "status" }, { clientId: "c", requestId: "r", provenance: { tainted: true, sources: ["x"] } });
    assert.equal(status.success, true);
});

test("synced device entries land in tool_audit, resend is idempotent and tampering is rejected", () => {
    const chain = makeChain(DEVICE, 4);
    assert.deepEqual(ingestDeviceAudit(DEVICE, chain.slice(0, 2)), { accepted: 2, lastSeq: 1 });
    assert.deepEqual(ingestDeviceAudit(DEVICE, chain), { accepted: 2, lastSeq: 3 });
    assert.equal(ingestDeviceAudit(DEVICE, chain).accepted, 0);
    assert.equal(deviceHead(DEVICE).nextSeq, 4);
    assert.equal(verifyDevice(DEVICE).ok, true);
    const next = makeChain(DEVICE, 2, 4, chain[3].hash);
    next[1] = { ...next[1], summary: "changed" };
    const rejected = ingestDeviceAudit(DEVICE, next);
    assert.equal(rejected.accepted, 0);
    assert.ok(rejected.rejected);
    assert.equal(ingestDeviceAudit("other", makeChain(DEVICE, 1)).accepted, 0);
    const row = getDb().prepare("SELECT source, device_id FROM tool_audit WHERE seq = 0").get() as { source: string; device_id: string };
    assert.deepEqual({ ...row }, { source: "device", device_id: DEVICE });
});

test("verify notices a row edited in the server database", () => {
    ingestDeviceAudit(DEVICE, makeChain(DEVICE, 3));
    getDb().prepare("UPDATE tool_audit SET args = 'forged' WHERE device_id = ? AND seq = 1").run(DEVICE);
    const check = verifyDevice(DEVICE);
    assert.equal(check.ok, false);
    assert.equal(check.brokenAt, 1);
});

test("a device log that starts mid-chain after local trimming still syncs", () => {
    const chain = makeChain(DEVICE, 6);
    assert.equal(ingestDeviceAudit(DEVICE, chain.slice(3)).accepted, 3);
    assert.equal(verifyDevice(DEVICE).ok, true);
});

async function cli(...args: string[]): Promise<{ code: number; out: string }> {
    let out = "";
    const code = await main(args, { stdout: s => { out += s; }, stderr: s => { out += s; } });
    return { code, out };
}

test("jarvis control and audit verify work against the database", async () => {
    const off = await cli("control", "off", DEVICE, "--json");
    assert.equal(off.code, 0);
    assert.equal(isKilled(DEVICE), true);
    const status = JSON.parse((await cli("control", "status", "--json")).out);
    assert.deepEqual(status.killedDevices, [DEVICE]);
    await cli("control", "on", DEVICE);
    assert.equal(isKilled(DEVICE), false);
    const started = await cli("control", "start", DEVICE, "--scopes", "pc:*", "--risk", "R2", "--minutes", "5", "--json");
    assert.equal(started.code, 0, started.out);
    assert.equal(activeSessions(DEVICE).length, 1);
    await cli("control", "stop", DEVICE);
    assert.equal(activeSessions(DEVICE).length, 0);
    endSessions(undefined, "test");

    ingestDeviceAudit(DEVICE, makeChain(DEVICE, 3));
    const ok = await cli("audit", "verify", "--json");
    assert.equal(ok.code, 0);
    getDb().prepare("UPDATE tool_audit SET summary = 'forged' WHERE device_id = ? AND seq = 2").run(DEVICE);
    assert.equal((await cli("audit", "verify", "--json")).code, 1);

    const dir = mkdtempSync(join(tmpdir(), "jarvis-audit-"));
    const file = join(dir, "audit.jsonl");
    writeFileSync(file, makeChain(DEVICE, 3).map(r => JSON.stringify(r)).join("\n") + "\n");
    assert.equal((await cli("audit", "verify", "--file", file, "--json")).code, 0);
    const lines = makeChain(DEVICE, 3);
    lines[1].tool = "pc_exec";
    writeFileSync(file, lines.map(r => JSON.stringify(r)).join("\n"));
    assert.equal((await cli("audit", "verify", "--file", file, "--json")).code, 1);
});

test("migration 14 keeps existing audit rows and enforces one entry per device sequence", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db, MIGRATIONS.filter(m => m.version <= 13));
    db.prepare("INSERT INTO tool_audit (ts, level, tool, args, approval) VALUES (1, 'on', 'get_time', '{}', 'auto')").run();
    assert.deepEqual(runMigrations(db), [14]);
    const old = db.prepare("SELECT source, device_id, seq FROM tool_audit").get() as { source: string; device_id: string | null; seq: number | null };
    assert.deepEqual({ ...old }, { source: "server", device_id: null, seq: null });
    const insert = "INSERT INTO tool_audit (ts, level, tool, args, approval, source, device_id, seq) VALUES (1, 'device', 't', '', 'auto', 'device', 'd', 0)";
    db.prepare(insert).run();
    assert.throws(() => db.prepare(insert).run());
    assert.throws(() => db.prepare("INSERT INTO control_sessions (id, device_id, max_risk, started_at, expires_at, started_by) VALUES ('s', 'd', 'R9', 1, 2, 'cli')").run());
});
