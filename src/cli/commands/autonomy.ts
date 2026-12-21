import { AUTONOMY_LEVELS, getAutonomy, parseAutonomy, setAutonomy, type AutonomyLevel } from "../../backend/agent/autonomy";
import { listToolAudit } from "../../backend/audit/toolAudit";
import { closeDb } from "../../backend/db/connection";
import type { Ctx } from "../context";
import { emit } from "../context";
import { UsageError, flagBool, flagInt, flagStr } from "../args";
import { needUi, sub } from "../common";
import { table, truncate, when } from "../format";

const MEANING: Record<AutonomyLevel, string> = {
    ask: "risky tools ask for approval; tool filters and outbound guards apply",
    on: "approvals are skipped; tool filters and outbound guards still apply",
    full: "no approvals, no tool allow/deny, no outbound or path guards; only the instructions limit Jarvis. Every call is audited",
};

export async function autonomyCommand(ctx: Ctx): Promise<number> {
    try { return await run(ctx); } finally { closeDb(); }
}

async function run(ctx: Ctx): Promise<number> {
    const word = sub(ctx) ?? "status";
    if (word === "status") {
        const level = getAutonomy();
        emit(ctx, { autonomy: level, meaning: MEANING[level] }, () => `Autonomy: ${level}\n${MEANING[level]}\nA running server picks changes up within a couple of seconds.`);
        return 0;
    }
    const level = parseAutonomy(word);
    if (!level) throw new UsageError(`usage: jarvis autonomy [status|${AUTONOMY_LEVELS.join("|")}|off]`);
    if (level === "full" && !ctx.yes) {
        const ui = needUi(ctx, "Full autonomy needs confirmation: pass --yes");
        ui.warn(`Full autonomy: ${MEANING.full}.`);
        if (!await ui.confirm({ message: "Switch to full autonomy?", initial: false })) { ui.info("Cancelled."); return 0; }
    }
    const before = getAutonomy();
    setAutonomy(level, "cli");
    emit(ctx, { autonomy: level, previous: before, meaning: MEANING[level] }, () => `Autonomy is now ${level} (was ${before}).\n${MEANING[level]}\nA running server picks this up within a couple of seconds. Undo with \`jarvis autonomy ask\`.`);
    return 0;
}

export async function auditCommand(ctx: Ctx): Promise<number> {
    try {
        const a = ctx.args;
        const rows = listToolAudit({ limit: flagInt(a, "limit") ?? 30, tool: flagStr(a, "tool"), autoOnly: flagBool(a, "auto") });
        emit(ctx, { entries: rows }, () => rows.length
            ? table(["TIME", "LEVEL", "TOOL", "APPROVAL", "OK", "ARGS", "RESULT"], rows.map(r => [when(r.ts), r.level, r.tool, r.approval, r.success === null ? "" : r.success ? "yes" : "no", truncate(r.args, 40), truncate(r.summary, 50)]))
            : "No audited tool calls yet.");
        return 0;
    } finally {
        closeDb();
    }
}
