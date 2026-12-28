import { closeDb } from "../../backend/db/connection";
import { DigestService } from "../../backend/awareness/digest";
import { AlertManager } from "../../backend/awareness/manager";
import { AlertRouter, PresenceTable } from "../../backend/awareness/router";
import { loadSettings, parseClock, saveSettings, type AutoActRule } from "../../backend/awareness/settings";
import { awarenessStore, type AwarenessStore } from "../../backend/awareness/store";
import type { AlertRow, NewEvent } from "../../backend/awareness/types";
import type { Ctx } from "../context";
import { emit } from "../context";
import { UsageError, flagBool, flagStr } from "../args";
import { rest, sub } from "../common";
import { table, truncate, when } from "../format";

const SELFTEST_ID = "alert-selftest";
const USAGE = `usage: jarvis alert <test|list|show|ack|snooze|critical|digest|autoact> [args]
  test [--critical]            raise a fake urgency-3 alert; a running server walks it through the escalation ladder
                               (--critical lets it break quiet hours, like a real critical watcher)
  list [--limit N]             recent alerts and their state
  show <id>                    deliveries, acknowledgements and ladder position of one alert
  ack <id>                     acknowledge an alert, which stops its ladder
  snooze <id> [--minutes N]    snooze an alert (default 15 minutes)
  critical [list]              event classes that count as critical and may break quiet hours
  critical add <class>         add a class (for example service.down)
  critical remove <class>      remove a class
  digest                       print the digest as it would be built now (nothing is sent or marked)
  digest --send                ask the running server to deliver the digest now
  digest [--time HH:MM] [--enable|--disable] [--summary on|off]   daily digest time, switch and optional LLM summary
  autoact [list]               owner-authored actions that may run by themselves for critical alerts (off and empty by default)
  autoact add --kind K --tool T [--params JSON] [--watcher ID]   allow one exact action (fixed parameters)
  autoact remove <number>      remove an entry
  autoact on|off               master switch`;

function offlineManager(store: AwarenessStore): AlertManager {
    const settings = () => loadSettings();
    const router = new AlertRouter({ devices: () => [], send: () => false }, new PresenceTable(), settings);
    return new AlertManager({ store, router, settings });
}

function resolveAlert(store: AwarenessStore, ref: string | undefined): AlertRow {
    if (!ref) throw new UsageError(USAGE);
    const exact = store.getAlert(ref);
    if (exact) return exact;
    const matches = store.listRecent("owner", 200).filter(a => a.id.startsWith(ref));
    if (matches.length !== 1) throw new UsageError(`no single alert matches "${ref}"`);
    return matches[0];
}

function line(a: AlertRow): Array<string | number> {
    return [a.id.slice(0, 8), `L${a.urgency}${a.breakQuiet ? "*" : ""}`, a.state, truncate(a.title, 44), when(a.createdAt)];
}

export async function alertCommand(ctx: Ctx): Promise<number> {
    try {
        return await run(ctx);
    } finally {
        closeDb();
    }
}

async function run(ctx: Ctx): Promise<number> {
    const store = awarenessStore();
    const word = sub(ctx) ?? "list";
    if (word === "help") {
        ctx.stdout(USAGE + "\n");
        return 0;
    }
    if (word === "test") {
        const critical = flagBool(ctx.args, "critical");
        const now = Date.now();
        const base = {
            name: "Alert self-test", kind: "self" as const, spec: { host: "127.0.0.1" }, rules: { byKind: { "alert.selftest": 3 } },
            defaultUrgency: 3 as const, maxUrgency: 3 as const, breakQuiet: critical, intervalMs: 3_600_000, cooldownMs: 0, enabled: false,
        };
        const watcher = store.getWatcher(SELFTEST_ID)
            ? store.updateWatcher(SELFTEST_ID, { breakQuiet: critical, enabled: false }, now)!
            : store.insertWatcher({ id: SELFTEST_ID, ...base }, now);
        const event: NewEvent = {
            source: "cli", kind: "alert.selftest", dedupeKey: `selftest:${now}`, occurredAt: now, subject: "Jarvis alert self-test: walking the escalation ladder",
            facts: { name: "Alert self-test" }, untrusted: false, taintSources: [], severityHint: 3, alertKey: `selftest:${now}`,
        };
        const result = offlineManager(store).ingest(watcher, [event]);
        const alert = result.alerts[0] ? store.getAlert(result.alerts[0]) : undefined;
        emit(ctx, { alert: alert ?? null, outcome: result.outcomes }, () => {
            if (!alert) return `The self-test alert was not created (${result.outcomes.map(o => o.outcome).join(", ") || "no outcome"}).`;
            return `Raised ${critical ? "critical " : ""}self-test alert ${alert.id.slice(0, 8)}${alert.held ? " (held: quiet hours, and this one is not critical)" : ""}.\n`
                + `A running server delivers it to your best device now, then climbs the ladder. Acknowledge it anywhere, or run: jarvis alert ack ${alert.id.slice(0, 8)}\n`
                + `Follow it with: jarvis alert show ${alert.id.slice(0, 8)}`;
        });
        return 0;
    }
    if (word === "list") {
        const limit = Number(flagStr(ctx.args, "limit") ?? 20);
        const rows = store.listRecent("owner", Number.isFinite(limit) ? limit : 20);
        emit(ctx, { alerts: rows }, () => rows.length ? table(["ID", "LEVEL", "STATE", "TITLE", "CREATED"], rows.map(line)) + "\n* critical" : "No alerts yet.");
        return 0;
    }
    if (word === "show") {
        const alert = resolveAlert(store, rest(ctx)[0]);
        const deliveries = store.listDeliveries(alert.id);
        const acks = store.listAcks(alert.id);
        emit(ctx, { alert, deliveries, acks }, () => [
            `${alert.title} [${alert.state}] level ${alert.urgency}${alert.breakQuiet ? " critical" : ""}, rung ${alert.escalationStep}${alert.nextEscalationAt ? `, next at ${new Date(alert.nextEscalationAt).toISOString()}` : ""}`,
            deliveries.length ? table(["STEP", "CHANNEL", "RESULT", "SENT"], deliveries.map(d => [d.step, d.channel, d.error ? `${d.result}: ${d.error}` : d.result, when(d.sentAt)])) : "No deliveries yet.",
            acks.length ? table(["VIA", "ACTION", "AT"], acks.map(a => [a.via, a.action, when(a.at)])) : "Not acknowledged.",
        ].join("\n"));
        return 0;
    }
    if (word === "ack" || word === "snooze") {
        const alert = resolveAlert(store, rest(ctx)[0]);
        const minutes = Number(flagStr(ctx.args, "minutes") ?? 15);
        if (!Number.isFinite(minutes) || minutes < 1) throw new UsageError("--minutes must be at least 1");
        const out = offlineManager(store).acknowledge([alert.id], word, { via: "cli", snoozeMs: minutes * 60_000 });
        emit(ctx, { alert: out[0] ?? null }, () => `${word === "ack" ? "Acknowledged" : `Snoozed for ${minutes} minutes`}: ${alert.title}`);
        return 0;
    }
    if (word === "critical") {
        const action = rest(ctx)[0] ?? "list";
        const current = loadSettings().criticalClasses;
        if (action === "list") {
            emit(ctx, { criticalClasses: current }, () => current.length ? `Critical classes:\n${current.map(c => `  ${c}`).join("\n")}` : "No critical classes. Only watchers flagged --critical may break quiet hours.");
            return 0;
        }
        const name = rest(ctx)[1]?.trim().toLowerCase();
        if ((action !== "add" && action !== "remove") || !name || !/^[a-z0-9_.:-]{1,64}$/.test(name)) throw new UsageError(USAGE);
        const next = action === "add" ? [...new Set([...current, name])] : current.filter(c => c !== name);
        saveSettings({ criticalClasses: next });
        emit(ctx, { criticalClasses: next }, () => `Critical classes: ${next.join(", ") || "none"}`);
        return 0;
    }
    if (word === "digest") return digest(ctx, store);
    if (word === "autoact") return autoact(ctx);
    throw new UsageError(USAGE);
}

function digest(ctx: Ctx, store: AwarenessStore): number {
    const a = ctx.args;
    const time = flagStr(a, "time");
    const summary = flagStr(a, "summary");
    if (time !== undefined || summary !== undefined || flagBool(a, "enable") || flagBool(a, "disable")) {
        const current = loadSettings().digest;
        if (time !== undefined && parseClock(time) === null) throw new UsageError("--time must look like 08:00");
        if (summary !== undefined && summary !== "on" && summary !== "off") throw new UsageError("--summary must be on or off");
        const next = {
            enabled: flagBool(a, "disable") ? false : flagBool(a, "enable") ? true : current.enabled,
            time: time !== undefined ? time.trim().padStart(5, "0") : current.time,
            summary: summary !== undefined ? summary === "on" : current.summary,
        };
        saveSettings({ digest: next });
        emit(ctx, { digest: next }, () => `Digest ${next.enabled ? "on" : "off"} at ${next.time}, summary ${next.summary ? "on" : "off"}.`);
        return 0;
    }
    const settings = () => loadSettings();
    const router = new AlertRouter({ devices: () => [], send: () => false }, new PresenceTable(), settings);
    const service = new DigestService({ store, router, settings });
    if (flagBool(a, "send")) {
        service.requestSend();
        emit(ctx, { queued: true }, () => "Digest queued. A running server delivers it within a few seconds.");
        return 0;
    }
    const data = service.build();
    emit(ctx, data, () => data.text);
    return 0;
}

function autoact(ctx: Ctx): number {
    const action = rest(ctx)[0] ?? "list";
    const current = loadSettings().autoAct;
    const show = () => `Auto-act is ${current.enabled ? "ON" : "off"}.\n` + (current.allow.length ? current.allow.map((r, i) => `  ${i + 1}. ${r.kind} -> ${r.tool} ${JSON.stringify(r.params)}${r.watcherId ? ` (watcher ${r.watcherId})` : ""}`).join("\n") : "The allow-list is empty.");
    if (action === "list") {
        emit(ctx, { autoAct: current }, show);
        return 0;
    }
    if (action === "on" || action === "off") {
        saveSettings({ autoAct: { ...current, enabled: action === "on" } });
        emit(ctx, { enabled: action === "on" }, () => `Auto-act ${action}.`);
        return 0;
    }
    if (action === "add") {
        const kind = flagStr(ctx.args, "kind")?.trim().toLowerCase();
        const tool = flagStr(ctx.args, "tool")?.trim();
        if (!kind || !tool) throw new UsageError("autoact add needs --kind and --tool");
        let params: unknown = {};
        const raw = flagStr(ctx.args, "params");
        if (raw !== undefined) {
            try { params = JSON.parse(raw); } catch { throw new UsageError("--params must be valid JSON"); }
        }
        if (!params || typeof params !== "object" || Array.isArray(params)) throw new UsageError("--params must be a JSON object");
        const rule: AutoActRule = { kind, tool, params: params as Record<string, unknown>, ...(flagStr(ctx.args, "watcher") ? { watcherId: flagStr(ctx.args, "watcher") } : {}) };
        saveSettings({ autoAct: { ...current, allow: [...current.allow, rule] } });
        emit(ctx, { added: rule }, () => `Added: ${kind} -> ${tool}. Auto-act stays ${current.enabled ? "on" : "off"}; turn it on with: jarvis alert autoact on`);
        return 0;
    }
    if (action === "remove") {
        const n = Number(rest(ctx)[1]);
        if (!Number.isInteger(n) || n < 1 || n > current.allow.length) throw new UsageError("autoact remove needs the entry number from the list");
        saveSettings({ autoAct: { ...current, allow: current.allow.filter((_, i) => i !== n - 1) } });
        emit(ctx, { removed: n }, () => `Removed entry ${n}.`);
        return 0;
    }
    throw new UsageError(USAGE);
}
