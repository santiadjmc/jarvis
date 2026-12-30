import { closeDb } from "../../backend/db/connection";
import { activeSessions, endSession, endSessions, killState, startSession, switchOff, switchOn } from "../../backend/control/sessions";
import { parseRisk } from "../../backend/control/risk";
import type { Ctx } from "../context";
import { emit } from "../context";
import { UsageError, flagInt, flagStr } from "../args";
import { csv, sub } from "../common";
import { table, when } from "../format";

const USAGE = `usage: jarvis control <status|on|off|start|stop> [args]
  status                          kill switch state and active control sessions
  off [device|all]                switch device control off now (default all): ends sessions and tells connected devices to stop
  on [device|all]                 allow device control again on the server; a device that was stopped locally has to be resumed on the device
  start <device> [--scopes a,b] [--risk R1|R2] [--minutes N]   open a control session
  stop [device|session-id]        end sessions (all of them when no target is given)`;

export async function controlCommand(ctx: Ctx): Promise<number> {
    try {
        return await run(ctx);
    } finally {
        closeDb();
    }
}

async function run(ctx: Ctx): Promise<number> {
    const word = sub(ctx) ?? "status";
    const target = ctx.args.positionals[2];
    if (word === "status") {
        const kill = killState();
        const sessions = activeSessions();
        emit(ctx, { killedAll: kill.all !== null, killedDevices: Object.keys(kill.devices), sessions }, () => {
            const head = kill.all !== null ? "Device control is OFF for every device." : Object.keys(kill.devices).length ? `Device control is OFF for: ${Object.keys(kill.devices).join(", ")}.` : "Device control is on.";
            const body = sessions.length
                ? table(["SESSION", "DEVICE", "SCOPES", "RISK", "BY", "EXPIRES"], sessions.map(s => [s.id.slice(0, 8), s.deviceId.slice(0, 12), s.scopes.join(","), s.maxRisk, s.startedBy, when(s.expiresAt)]))
                : "No active control sessions.";
            return `${head}\n${body}`;
        });
        return 0;
    }
    if (word === "off") {
        const result = switchOff(target ?? "all");
        emit(ctx, { off: target ?? "all", endedSessions: result.ended.length }, () => `Device control is off for ${target ?? "every device"}; ${result.ended.length} session(s) ended.\nA running server tells connected devices within a couple of seconds. Undo with \`jarvis control on\`.`);
        return 0;
    }
    if (word === "on") {
        switchOn(target ?? "all");
        emit(ctx, { on: target ?? "all" }, () => `Device control is allowed again for ${target ?? "every device"} on the server.\nA device stopped with its own kill switch stays stopped until it is resumed on the device.`);
        return 0;
    }
    if (word === "start") {
        if (!target) throw new UsageError(USAGE);
        const risk = flagStr(ctx.args, "risk");
        if (risk && !parseRisk(risk)) throw new UsageError("--risk must be R0, R1 or R2");
        const minutes = flagInt(ctx.args, "minutes");
        const res = startSession({ deviceId: target, scopes: csv(flagStr(ctx.args, "scopes")), maxRisk: parseRisk(risk), ttlMs: minutes ? minutes * 60_000 : undefined, startedBy: "cli" });
        if (!res.ok) {
            emit(ctx, { error: res.error }, () => res.error);
            return 1;
        }
        const s = res.session;
        emit(ctx, { session: s }, () => `Control session ${s.id.slice(0, 8)} on ${s.deviceId}: scopes ${s.scopes.join(",")}, up to ${s.maxRisk}, until ${when(s.expiresAt)}.`);
        return 0;
    }
    if (word === "stop") {
        let ended: string[];
        if (target && activeSessions().some(s => s.id.startsWith(target))) {
            const hit = activeSessions().find(s => s.id.startsWith(target))!;
            ended = endSession(hit.id, "cli_stop") ? [hit.id] : [];
        } else {
            ended = endSessions(target, "cli_stop");
        }
        emit(ctx, { ended }, () => `${ended.length} control session(s) ended.`);
        return 0;
    }
    throw new UsageError(USAGE);
}
