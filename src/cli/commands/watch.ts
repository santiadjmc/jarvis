import { closeDb } from "../../backend/db/connection";
import { defaultDeps } from "../../backend/awareness/adapters";
import { seedBuiltins } from "../../backend/awareness/builtins";
import { AlertManager } from "../../backend/awareness/manager";
import { AlertRouter, PresenceTable } from "../../backend/awareness/router";
import { SourceRunner } from "../../backend/awareness/runner";
import { loadSettings } from "../../backend/awareness/settings";
import { isWatcherKind } from "../../backend/awareness/specs";
import { awarenessStore, type AwarenessStore } from "../../backend/awareness/store";
import { URGENCY_NAMES, WATCHER_KINDS, type WatcherAction, type WatcherRow } from "../../backend/awareness/types";
import { createWatcher, removeWatcher, setEnabled, updateWatcher, type WatcherInput, type WriteResult } from "../../backend/awareness/watchers";
import type { Ctx } from "../context";
import { emit } from "../context";
import { UsageError, flagBool, flagStr } from "../args";
import { csv, rest, sub } from "../common";
import { table, truncate, when } from "../format";

const USAGE = `usage: jarvis watch <list|add|edit|remove|enable|disable|test|events> [args]
  list                              watchers with status and last result
  add <kind> [options]              kinds: ${WATCHER_KINDS.join(", ")}
  edit <id|name> [options]          change a watcher (same options as add)
  remove <id|name>                  delete a watcher (built-in ones can only be disabled)
  enable|disable <id|name>
  test <id|name>                    run the check once and show what would alert; nothing is delivered
  events [<id|name>] [--limit N]    recent events and what was decided

options: --name, --host, --port, --url, --path, --metric disk|memory|load, --warn PCT, --crit PCT,
  --senders a@x.com,@corp.com, --repos owner/name,..., --lead MINUTES, --interval SECONDS,
  --urgency log|digest|notify|interrupt, --max-urgency ..., --cooldown MINUTES, --expires ISO,
  --one-shot, --critical (an interrupt that may break quiet hours), --spec '{"json":"merged into the spec"}',
  --rules '{"byKind":{"service.down":3}}', --action 'tool:{"param":"fixed"}[@recovered]'`;

function parseJson(label: string, raw: string | undefined): unknown {
    if (raw === undefined) return undefined;
    try {
        return JSON.parse(raw);
    } catch {
        throw new UsageError(`--${label} must be valid JSON`);
    }
}

function num(ctx: Ctx, name: string): number | undefined {
    const v = flagStr(ctx.args, name);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new UsageError(`--${name} must be a number`);
    return n;
}

function parseActions(ctx: Ctx): WatcherAction[] | undefined {
    const raw = flagStr(ctx.args, "action");
    if (raw === undefined) return undefined;
    return raw.split(/;;/).map(chunk => {
        const m = /^([a-z0-9_.:-]+?)(?::(\{.*\}))?(@recovered)?$/is.exec(chunk.trim());
        if (!m) throw new UsageError(`--action must look like tool:{"param":"value"} (use ;; between actions, add @recovered for recovery)`);
        const params = m[2] ? parseJson("action", m[2]) : {};
        return { tool: m[1], params: params as Record<string, unknown>, on: m[3] ? "recovered" : "alert" };
    });
}

function specFromFlags(ctx: Ctx): Record<string, unknown> {
    const spec: Record<string, unknown> = {};
    const a = ctx.args;
    const host = flagStr(a, "host");
    const port = num(ctx, "port");
    const timeout = num(ctx, "timeout-ms");
    if (host) spec.host = host;
    if (port !== undefined) spec.port = port;
    if (flagStr(a, "url")) spec.url = flagStr(a, "url");
    if (flagStr(a, "path")) spec.path = flagStr(a, "path");
    if (flagStr(a, "metric")) spec.metric = flagStr(a, "metric");
    if (num(ctx, "warn") !== undefined) spec.warnAt = num(ctx, "warn");
    if (num(ctx, "crit") !== undefined) spec.criticalAt = num(ctx, "crit");
    if (flagStr(a, "senders") !== undefined) spec.senders = csv(flagStr(a, "senders"));
    if (flagStr(a, "repos") !== undefined) spec.repos = csv(flagStr(a, "repos"));
    if (num(ctx, "lead") !== undefined) spec.leadMinutes = num(ctx, "lead");
    if (timeout !== undefined) spec.timeoutMs = timeout;
    const extra = parseJson("spec", flagStr(a, "spec"));
    if (extra && typeof extra === "object") Object.assign(spec, extra);
    return spec;
}

function inputFromFlags(ctx: Ctx, kind: string | undefined): WatcherInput {
    const a = ctx.args;
    const input: WatcherInput = {};
    if (kind) input.kind = kind;
    if (flagStr(a, "name")) input.name = flagStr(a, "name");
    const spec = specFromFlags(ctx);
    if (Object.keys(spec).length > 0) input.spec = spec;
    const rules = parseJson("rules", flagStr(a, "rules"));
    if (rules !== undefined) input.rules = rules;
    if (num(ctx, "interval") !== undefined) input.intervalSeconds = num(ctx, "interval");
    if (flagStr(a, "urgency")) input.urgency = flagStr(a, "urgency");
    if (flagStr(a, "max-urgency")) input.maxUrgency = flagStr(a, "max-urgency");
    if (num(ctx, "cooldown") !== undefined) input.cooldownMinutes = num(ctx, "cooldown");
    if (flagBool(a, "one-shot")) input.oneShot = true;
    if (flagBool(a, "critical")) input.critical = true;
    if (flagStr(a, "expires")) {
        const at = Date.parse(flagStr(a, "expires")!);
        if (Number.isNaN(at)) throw new UsageError("--expires must be an ISO 8601 date");
        input.expiresAt = at;
    }
    const actions = parseActions(ctx);
    if (actions) input.actions = actions;
    if (flagBool(a, "disabled")) input.enabled = false;
    return input;
}

function describe(w: WatcherRow) {
    return {
        id: w.id, name: w.name, kind: w.kind, enabled: w.enabled, origin: w.origin, urgency: URGENCY_NAMES[w.defaultUrgency], maxUrgency: URGENCY_NAMES[w.maxUrgency],
        critical: w.breakQuiet, everySeconds: Math.round(w.intervalMs / 1000), status: w.status, lastRunAt: w.lastRunAt, lastError: w.lastError, spec: w.spec, rules: w.rules,
        actions: w.actions, oneShot: w.oneShot, expiresAt: w.expiresAt,
    };
}

function shortId(w: WatcherRow): string {
    return w.origin === "builtin" ? w.id : w.id.slice(0, 8);
}

function done(ctx: Ctx, result: WriteResult, verb: string): number {
    if (!result.ok) throw new UsageError(result.error);
    emit(ctx, { ...describe(result.watcher), notes: result.notes }, () => `Watcher ${verb}: ${result.watcher.name} (${shortId(result.watcher)}), ${result.watcher.kind}, ${URGENCY_NAMES[result.watcher.defaultUrgency]}, every ${Math.round(result.watcher.intervalMs / 1000)}s${result.watcher.enabled ? "" : " (disabled)"}.\n${result.notes.map(n => `Note: ${n}`).join("\n")}${result.notes.length ? "\n" : ""}A running server picks this up within a few seconds.`);
    return 0;
}

function need(store: AwarenessStore, ctx: Ctx): WatcherRow {
    const ref = rest(ctx)[0];
    if (!ref) throw new UsageError(USAGE);
    const w = store.findWatcher(ref);
    if (!w) throw new UsageError(`no watcher matches "${ref}" (or the name is ambiguous); see \`jarvis watch list\``);
    return w;
}

function dryRunner(store: AwarenessStore): { runner: SourceRunner; manager: AlertManager } {
    const settings = () => loadSettings();
    const router = new AlertRouter({ devices: () => [], send: () => false }, new PresenceTable(), settings);
    const manager = new AlertManager({ store, router, settings });
    return { manager, runner: new SourceRunner({ store, manager, deps: defaultDeps() }) };
}

export async function watchCommand(ctx: Ctx): Promise<number> {
    try {
        return await run(ctx);
    } finally {
        closeDb();
    }
}

async function run(ctx: Ctx): Promise<number> {
    const store = awarenessStore();
    const word = sub(ctx) ?? "list";
    if (word !== "help") seedBuiltins(store);
    const writeCtx = { origin: "user" as const, allowCritical: true };

    if (word === "list") {
        const rows = store.listWatchers();
        emit(ctx, { watchers: rows.map(describe) }, () => rows.length
            ? table(["ID", "NAME", "KIND", "ON", "EVERY", "URGENCY", "STATUS", "LAST RUN"], rows.map(w => [shortId(w), truncate(w.name, 28), w.kind, w.enabled ? "yes" : "no", `${Math.round(w.intervalMs / 1000)}s`, URGENCY_NAMES[w.defaultUrgency] + (w.breakQuiet ? "*" : ""), w.lastError ? `error: ${truncate(w.lastError, 30)}` : w.status, when(w.lastRunAt ?? undefined)])) + "\n* may break quiet hours"
            : "No watchers yet.");
        return 0;
    }
    if (word === "add") {
        const kind = rest(ctx)[0];
        if (!kind || !isWatcherKind(kind)) throw new UsageError(`add needs a kind: ${WATCHER_KINDS.join(", ")}`);
        const input = inputFromFlags(ctx, kind);
        if (!input.name) {
            const spec = (input.spec ?? {}) as Record<string, unknown>;
            input.name = `${kind} ${String(spec.host ?? spec.url ?? spec.metric ?? spec.repos ?? "watcher")}`.slice(0, 80);
        }
        return done(ctx, createWatcher(store, input, writeCtx), "added");
    }
    if (word === "edit") {
        const w = need(store, ctx);
        return done(ctx, updateWatcher(store, w.id, inputFromFlags(ctx, undefined), writeCtx), "updated");
    }
    if (word === "remove") {
        const w = need(store, ctx);
        const result = removeWatcher(store, w.id);
        if (!result.ok) throw new UsageError(result.error);
        emit(ctx, { removed: w.id }, () => `Removed ${w.name}.`);
        return 0;
    }
    if (word === "enable" || word === "disable") {
        const w = need(store, ctx);
        return done(ctx, setEnabled(store, w.id, word === "enable"), word === "enable" ? "enabled" : "disabled");
    }
    if (word === "test") {
        const w = need(store, ctx);
        const { runner, manager } = dryRunner(store);
        const result = await runner.dryRun(w);
        const previews = manager.preview(w, result.events);
        emit(ctx, { watcher: w.id, error: result.error ?? null, events: result.events.length, wouldAlert: previews }, () => {
            if (result.error) return `${w.name}: the check failed: ${result.error}\nNothing was delivered.`;
            if (previews.length === 0) return `${w.name}: the check ran and would not alert right now (single-strike evaluation; nothing was delivered or stored).`;
            return `${w.name}: would produce ${previews.length} event(s) (nothing was delivered or stored):\n` + previews.map(p => `  ${p.pass ? URGENCY_NAMES[p.urgency as 0] : "filtered"}  ${p.kind}: ${p.title}\n    ${p.delivery}${p.spoken ? `\n    spoken: ${p.spoken}` : ""}`).join("\n");
        });
        return 0;
    }
    if (word === "events") {
        const ref = rest(ctx)[0];
        const w = ref ? store.findWatcher(ref) : undefined;
        if (ref && !w) throw new UsageError(`no watcher matches "${ref}"`);
        const limit = num(ctx, "limit") ?? 30;
        const events = store.listEvents({ watcherId: w?.id, limit });
        emit(ctx, { events }, () => events.length
            ? table(["TIME", "KIND", "STATUS", "SUBJECT", "DECISION"], events.map(e => [when(e.ingestedAt), e.kind, e.status, truncate(e.subject, 40), truncate(e.decision ?? "", 48)]))
            : "No events yet.");
        return 0;
    }
    if (word === "help") {
        ctx.stdout(USAGE + "\n");
        return 0;
    }
    throw new UsageError(USAGE);
}
