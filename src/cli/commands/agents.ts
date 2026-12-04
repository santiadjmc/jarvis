import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    AgentAdminError, createAgent, deleteAgent, getAgent, listAgents, listInvalidFiles, updateAgent, validateAgent,
} from "../../backend/agent/Subagent/agentAdmin";
import { userAgentsDir } from "../../backend/agent/Subagent/agentRegistry";
import { AGENT_ROLES, type ResolvedAgent, type SubagentDefinitionInput } from "../../backend/agent/Subagent/agentSchema";
import { getConfig } from "../../backend/config/admin";
import { dataDir } from "../../backend/config/jarvisConfig";
import { repos } from "../../backend/db/repositories";
import type { SubagentRunRecord, SubagentStatus } from "../../backend/db/simpleRepositories";
import { ENV_BY_KEY, validateEnvValue } from "../envCatalog";
import { adminOpts, emit, envSource, restartNotice, unsetEnvValue, type Ctx } from "../context";
import { UsageError, flagBool, flagInt, flagStr } from "../args";
import { csv, needUi, readAllStdin, sub } from "../common";
import { table, truncate, when } from "../format";
import { setConfigValue } from "./config";

const RUN_STATUSES: SubagentStatus[] = ["queued", "running", "succeeded", "failed", "cancelled", "timeout"];
const OPTIONAL_FIELDS = ["model", "role", "fallbackModel", "systemPrompt", "tools", "maxSteps", "timeoutMs", "temperature"];

/** name -> env key (and the flag that sets it), for `jarvis agents settings`. */
export const SUBAGENT_SETTINGS: Record<string, { key: string; flag: string }> = {
    "max-concurrent": { key: "JARVIS_MAX_SUBAGENTS", flag: "max-concurrent" },
    "queue-max": { key: "JARVIS_SUBAGENT_QUEUE_MAX", flag: "queue-max" },
    timeout: { key: "JARVIS_SUBAGENT_TIMEOUT_MS", flag: "timeout-ms" },
    "max-depth": { key: "JARVIS_SUBAGENT_MAX_DEPTH", flag: "max-depth" },
};

// ---- helpers ----

/** Every tool name an agent may allow/deny (the real registry, lazily loaded). */
export function toolNames(): string[] {
    const reg = require("../../backend/tools/registry").default as { list(): string[] };
    return reg.list();
}

/** Model specs an agent can use: role shortcuts and the configured models. */
export function modelChoices(ctx: Ctx): { value: string; label: string; hint?: string }[] {
    const cfg = getConfig(adminOpts(ctx));
    const out: { value: string; label: string; hint?: string }[] = AGENT_ROLES.map(r => ({ value: `role:${r}`, label: `role:${r}`, hint: `the "${r}" role${cfg.roles[r] ? ` (${cfg.roles[r]})` : ""}` }));
    for (const m of cfg.models) out.push({ value: m.ref, label: m.ref, hint: m.alias ? `alias ${m.alias}` : undefined });
    return out;
}

function adminErr(e: unknown): never {
    if (e instanceof AgentAdminError && (e.code === "invalid" || e.code === "exists" || e.code === "not_found" || e.code === "builtin")) throw new UsageError(e.message);
    throw e;
}

function userFile(id: string): string { return join(userAgentsDir(), `${id.toLowerCase()}.json`); }

/** Copies an existing user agent file to <data dir>/backups/agents before it is overwritten or deleted. */
function backupAgentFile(ctx: Ctx, id: string): void {
    const src = userFile(id);
    if (ctx.args.flags["no-backup"] === true || !existsSync(src)) return;
    const dir = join(dataDir(ctx.env), "backups", "agents");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    let dest = join(dir, `${id.toLowerCase()}.json.${stamp}.bak`);
    for (let n = 1; existsSync(dest); n++) dest = join(dir, `${id.toLowerCase()}.json.${stamp}-${n}.bak`);
    copyFileSync(src, dest);
    ctx.backups.push(dest);
}

function describeRow(a: ResolvedAgent): string[] {
    return [a.id, a.name, a.source + (a.overridesBundled ? " (override)" : ""), a.model ?? (a.role ? `role:${a.role}` : "role:subagent"), a.canSpawn ? "yes" : "", truncate(a.description, 50)];
}

function view(a: ResolvedAgent) {
    const { systemPrompt, ...rest } = a;
    return { ...rest, systemPrompt: systemPrompt ?? null, file: a.source === "user" ? userFile(a.id) : null };
}

function humanAgent(a: ResolvedAgent): string {
    const lines = [
        `${a.name}  [${a.id}]  (${a.source}${a.overridesBundled ? ", overrides the bundled agent" : ""})`, a.description, "",
        `model:        ${a.model ?? (a.role ? `role:${a.role}` : "role:subagent (default)")}`,
        `fallback:     ${a.fallbackModel ?? "(none)"}`,
        `tools allow:  ${a.tools?.allow?.join(", ") ?? "(all approval-free server tools)"}`,
        `tools deny:   ${a.tools?.deny?.join(", ") ?? "(none)"}`,
        `maxSteps:     ${a.maxSteps ?? "(default)"}`,
        `timeoutMs:    ${a.timeoutMs ?? "(JARVIS_SUBAGENT_TIMEOUT_MS)"}`,
        `temperature:  ${a.temperature ?? "(provider default)"}`,
        `canSpawn:     ${a.canSpawn}`,
    ];
    if (a.source === "user") lines.push(`file:         ${userFile(a.id)}`);
    lines.push("", "system prompt:", a.systemPrompt ? a.systemPrompt : "(none)");
    return lines.join("\n");
}

function parseNum(flag: string, v: string, int: boolean): number {
    const n = Number(v);
    if (v.trim() === "" || !Number.isFinite(n) || (int && !Number.isInteger(n))) throw new UsageError(`--${flag} must be ${int ? "a whole number" : "a number"}`);
    return n;
}

async function promptFromFlags(ctx: Ctx): Promise<string | undefined> {
    const a = ctx.args;
    const file = flagStr(a, "prompt-file");
    if (file) {
        if (!existsSync(file)) throw new UsageError(`--prompt-file: ${file} does not exist`);
        return readFileSync(file, "utf-8").replace(/\s+$/, "");
    }
    if (flagBool(a, "prompt-stdin")) return (await (ctx.readStdin ?? readAllStdin)()).replace(/\s+$/, "");
    return flagStr(a, "prompt");
}

/** Builds a definition (or a patch for `edit`) from flags. Only flags that were given appear. */
async function inputFromFlags(ctx: Ctx): Promise<Record<string, unknown>> {
    const a = ctx.args;
    const d: Record<string, unknown> = {};
    const name = flagStr(a, "name"); if (name !== undefined) d.name = name;
    const desc = flagStr(a, "description"); if (desc !== undefined) d.description = desc;
    const model = flagStr(a, "model"); if (model !== undefined) d.model = model;
    const role = flagStr(a, "role"); if (role !== undefined) d.role = role;
    const fb = flagStr(a, "fallback"); if (fb !== undefined) d.fallbackModel = fb;
    const prompt = await promptFromFlags(ctx); if (prompt !== undefined) d.systemPrompt = prompt;
    const ms = flagStr(a, "max-steps"); if (ms !== undefined) d.maxSteps = parseNum("max-steps", ms, true);
    const to = flagStr(a, "timeout-ms"); if (to !== undefined) d.timeoutMs = parseNum("timeout-ms", to, true);
    const tp = flagStr(a, "temperature"); if (tp !== undefined) d.temperature = parseNum("temperature", tp, false);
    if (flagBool(a, "can-spawn") && flagBool(a, "no-spawn")) throw new UsageError("--can-spawn and --no-spawn conflict");
    if (flagBool(a, "can-spawn")) d.canSpawn = true;
    if (flagBool(a, "no-spawn")) d.canSpawn = false;
    return d;
}

/** undefined: no tools flags; null: tools cleared; otherwise the merged tools object. */
function toolsFromFlags(ctx: Ctx, current?: { allow?: string[]; deny?: string[] }): { allow?: string[]; deny?: string[] } | undefined | null {
    const allow = flagStr(ctx.args, "allow"), deny = flagStr(ctx.args, "deny");
    if (allow === undefined && deny === undefined) return undefined;
    const t: { allow?: string[]; deny?: string[] } = { ...(current ?? {}) };
    if (allow !== undefined) { if (allow === "") delete t.allow; else t.allow = csv(allow); }
    if (deny !== undefined) { if (deny === "") delete t.deny; else t.deny = csv(deny); }
    return t.allow || t.deny ? t : null;
}

function reportWarnings(ctx: Ctx, warnings: string[]): void {
    if (!ctx.json) for (const w of warnings) ctx.stderr(`warning: ${w}\n`);
}

function afterWrite(ctx: Ctx, extra: Record<string, unknown>, human: string): void {
    ctx.restartNeeded = true;
    emit(ctx, { ...extra, backups: ctx.backups, restartNeeded: true }, () => `${human}\n${restartNotice(ctx)}`);
}

// ---- interactive pieces ----

function editInEditor(ctx: Ctx, initial: string): string {
    const editor = ctx.env.VISUAL || ctx.env.EDITOR;
    if (!editor) throw new UsageError("$EDITOR is not set");
    const dir = mkdtempSync(join(tmpdir(), "jarvis-agent-"));
    const file = join(dir, "system-prompt.md");
    try {
        writeFileSync(file, initial, { mode: 0o600 });
        const r = spawnSync(`${editor} ${JSON.stringify(file)}`, { stdio: "inherit", shell: true });
        if (r.status !== 0) throw new Error(`editor exited with status ${r.status}`);
        return readFileSync(file, "utf-8").replace(/\s+$/, "");
    } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function promptSystemPrompt(ctx: Ctx, current: string | undefined): Promise<string | undefined> {
    const ui = needUi(ctx, "system prompt needs a terminal or --prompt/--prompt-file");
    const hasEditor = !!(ctx.env.VISUAL || ctx.env.EDITOR);
    const how = await ui.select<string>({ message: "System prompt (the agent's persona / extra instructions)", options: [
        ...(current !== undefined ? [{ value: "keep", label: "Keep the current prompt" }] : []),
        ...(hasEditor ? [{ value: "editor", label: "Write it in $EDITOR" }] : []),
        { value: "lines", label: "Type it here (one line at a time; an empty line finishes)" },
        { value: "none", label: "No custom prompt" } ] });
    if (how === "keep") return current;
    if (how === "none") return undefined;
    if (how === "editor") return editInEditor(ctx, current ?? "") || undefined;
    const lines: string[] = [];
    for (;;) {
        const l = await ui.text({ message: lines.length ? `Line ${lines.length + 1} (empty = done)` : "Line 1" });
        if (l.trim() === "") break;
        lines.push(l);
    }
    return lines.length ? lines.join("\n") : undefined;
}

async function pickModel(ctx: Ctx, message: string, current: string | undefined, optional: boolean): Promise<string | undefined> {
    const ui = needUi(ctx, "model picker needs a terminal or --model");
    const CUSTOM = "__custom__", NONE = "__none__";
    const choices = modelChoices(ctx);
    const v = await ui.select<string>({ message, initial: current && choices.some(c => c.value === current) ? current : undefined, options: [
        ...(optional ? [{ value: NONE, label: "(none)" }] : []), ...choices, { value: CUSTOM, label: "Other (type a name or alias)" } ] });
    if (v === NONE) return undefined;
    if (v === CUSTOM) return (await ui.text({ message: "Model name, alias or <provider>/<model>", initial: current, validate: x => (x.trim() ? undefined : "required") })).trim();
    return v;
}

async function optionalNumber(ctx: Ctx, message: string, current: number | undefined, int: boolean): Promise<number | undefined> {
    const v = (await needUi(ctx, "wizard needs a terminal").text({ message: `${message} (blank = default)`, initial: current === undefined ? "" : String(current),
        validate: x => (x.trim() === "" || (Number.isFinite(Number(x)) && (!int || Number.isInteger(Number(x)))) ? undefined : "must be a number") })).trim();
    return v === "" ? undefined : Number(v);
}

/** The shared wizard behind `create` (base undefined) and `edit` (base = current definition). */
async function wizard(ctx: Ctx, base?: ResolvedAgent, presetId?: string): Promise<SubagentDefinitionInput> {
    const ui = needUi(ctx, "the wizard needs a terminal; pass flags instead (see `jarvis agents --help`)");
    const taken = new Set(listAgents().map(a => a.id.toLowerCase()));
    const id = base ? base.id : (presetId ?? (await ui.text({ message: "Agent id (letters, digits, - _)", validate: v => !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(v) ? "1-48 chars: letters, digits, '-' or '_'" : taken.has(v.toLowerCase()) ? "already exists (use edit, or pick another id)" : undefined })).trim());
    const name = (await ui.text({ message: "Display name", initial: base?.name ?? id, validate: v => (v.trim() ? undefined : "required") })).trim();
    const description = (await ui.text({ message: "Description (what is this agent good at? the main agent reads this to pick it)", initial: base?.description, validate: v => (v.trim() ? undefined : "required") })).trim();
    const baseModel = base?.model ?? (base?.role ? `role:${base.role}` : undefined);
    const model = await pickModel(ctx, "Model", baseModel ?? "role:subagent", false);
    const fallbackModel = await pickModel(ctx, "Fallback model (used when the primary fails)", base?.fallbackModel, true);
    const systemPrompt = await promptSystemPrompt(ctx, base?.systemPrompt);

    const tools = toolNames();
    const toolOpts = tools.map(t => ({ value: t, label: t }));
    const mode = await ui.select<string>({ message: "Tools", initial: base?.tools?.allow ? "allow" : "all", options: [
        { value: "all", label: "All approval-free tools (optionally deny some)" }, { value: "allow", label: "Only the tools I pick" } ] });
    let allow: string[] | undefined;
    if (mode === "allow") allow = await ui.multiselect<string>({ message: "Allowed tools", options: toolOpts, initial: (base?.tools?.allow ?? []).filter(t => tools.includes(t)), required: false });
    const deny = await ui.multiselect<string>({ message: "Denied tools (always removed)", options: toolOpts, initial: (base?.tools?.deny ?? []).filter(t => tools.includes(t)), required: false });

    const maxSteps = await optionalNumber(ctx, "Max steps (LLM/tool round trips)", base?.maxSteps, true);
    const timeoutMs = await optionalNumber(ctx, "Timeout in ms", base?.timeoutMs, true);
    const temperature = await optionalNumber(ctx, "Temperature (0-2)", base?.temperature, false);
    const canSpawn = await ui.confirm({ message: "May this agent start subagents itself (delegate_task)?", initial: base?.canSpawn ?? false });
    if (canSpawn && allow && !allow.includes("delegate_task")) allow = [...allow, "delegate_task"];

    return {
        id, name, description, ...(model ? { model } : {}), ...(fallbackModel ? { fallbackModel } : {}), ...(systemPrompt ? { systemPrompt } : {}),
        ...(allow?.length || deny.length ? { tools: { ...(allow?.length ? { allow } : {}), ...(deny.length ? { deny } : {}) } } : {}),
        ...(maxSteps !== undefined ? { maxSteps } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(temperature !== undefined ? { temperature } : {}), canSpawn,
    };
}

// ---- subcommands ----

function need(ctx: Ctx, usage: string): string {
    const id = ctx.args.positionals[2] ?? flagStr(ctx.args, "id");
    if (!id) throw new UsageError(`usage: ${usage}`);
    return id;
}

function mustGet(id: string): ResolvedAgent {
    const a = getAgent(id);
    if (!a) throw new UsageError(`unknown agent "${id}" (see \`jarvis agents list\`)`);
    return a;
}

function plain(a: ResolvedAgent): Record<string, unknown> {
    const { source: _s, overridesBundled: _o, ...def } = a;
    return def;
}

function listCmd(ctx: Ctx): number {
    let agents = listAgents();
    const src = flagStr(ctx.args, "type");
    if (src) agents = agents.filter(a => a.source === src);
    const invalid = listInvalidFiles();
    emit(ctx, { agents: agents.map(view), invalidFiles: invalid, agentsDir: userAgentsDir() }, () => {
        const parts = [table(["ID", "NAME", "SOURCE", "MODEL", "SPAWN", "DESCRIPTION"], agents.map(describeRow))];
        if (invalid.length) parts.push("", "Invalid files (not loaded):", ...invalid.map(f => `  ${f.file}: ${f.errors.join("; ")}`));
        parts.push("", `User agents live in ${userAgentsDir()}`);
        return parts.join("\n");
    });
    return 0;
}

async function createCmd(ctx: Ctx): Promise<number> {
    const flags = await inputFromFlags(ctx);
    const id = ctx.args.positionals[2] ?? flagStr(ctx.args, "id");
    let input: SubagentDefinitionInput;
    if (ctx.ui && !ctx.yes && flags.name === undefined && flags.description === undefined) input = await wizard(ctx, undefined, id);
    else {
        if (!id) throw new UsageError("usage: jarvis agents create <id> --name N --description D [--model M|--role fast|deep|subagent] [--fallback M] [--prompt T|--prompt-file F|--prompt-stdin] [--allow a,b] [--deny a,b] [--max-steps N] [--timeout-ms N] [--temperature X] [--can-spawn]");
        input = { ...flags, id, name: (flags.name as string | undefined) ?? id, description: (flags.description as string | undefined) ?? "" } as SubagentDefinitionInput;
        const tools = toolsFromFlags(ctx);
        if (tools) input.tools = tools;
    }
    const report = validateAgent(input);
    if (!report.ok) throw new UsageError(report.errors.join("; "));
    reportWarnings(ctx, report.warnings);
    const overrides = getAgent(input.id)?.source === "bundled";
    let created: ResolvedAgent;
    try { created = createAgent(input); } catch (e) { adminErr(e); }
    afterWrite(ctx, { created: view(created), warnings: report.warnings, overridesBundled: overrides }, `Created agent "${created.id}"${overrides ? " (overrides the bundled agent of the same id; delete it to restore the bundled one)" : ""} in ${userFile(created.id)}.`);
    return 0;
}

async function editCmd(ctx: Ctx): Promise<number> {
    const id = need(ctx, "jarvis agents edit <id> [--name …] [--model …] [--clear field,field] …");
    const current = mustGet(id);
    const patch = await inputFromFlags(ctx);
    const tools = toolsFromFlags(ctx, current.tools);
    if (tools !== undefined) patch.tools = tools;
    for (const f of csv(flagStr(ctx.args, "clear"))) {
        const field = f === "prompt" ? "systemPrompt" : f === "fallback" ? "fallbackModel" : f;
        if (!OPTIONAL_FIELDS.includes(field)) throw new UsageError(`--clear: can't clear "${f}" (one of: model, role, fallback, prompt, tools, maxSteps, timeoutMs, temperature)`);
        patch[field] = null;
    }
    // --model replaces a role shortcut and vice versa.
    if (typeof patch.model === "string" && patch.role === undefined && current.role) patch.role = null;
    if (typeof patch.role === "string" && patch.model === undefined && current.model) patch.model = null;
    if (!Object.keys(patch).length) {
        if (!ctx.ui) throw new UsageError("nothing to change: pass flags such as --name, --model, --prompt, --allow, --clear");
        const w = await wizard(ctx, current) as Record<string, unknown>;
        delete w.id;
        for (const k of OPTIONAL_FIELDS) patch[k] = null;
        Object.assign(patch, w);
    }
    const merged: Record<string, unknown> = { ...plain(current), ...patch, id: current.id };
    for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
    const report = validateAgent(merged);
    if (!report.ok) throw new UsageError(report.errors.join("; "));
    reportWarnings(ctx, report.warnings);
    const wasBundled = current.source === "bundled";
    let updated: ResolvedAgent;
    try { backupAgentFile(ctx, current.id); updated = updateAgent(current.id, patch as Partial<SubagentDefinitionInput>); } catch (e) { adminErr(e); }
    afterWrite(ctx, { updated: view(updated), warnings: report.warnings }, `Updated agent "${updated.id}"${wasBundled ? " (saved as a user override of the bundled agent; delete it to restore the original)" : ""}.`);
    return 0;
}

async function duplicateCmd(ctx: Ctx): Promise<number> {
    const src = mustGet(need(ctx, "jarvis agents duplicate <id> <new-id> [--name N]"));
    let newId = ctx.args.positionals[3];
    if (!newId && ctx.ui && !ctx.yes) newId = (await ctx.ui.text({ message: "Id for the copy", initial: `${src.id}-copy`, validate: v => (/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(v) ? undefined : "1-48 chars: letters, digits, '-' or '_'") })).trim();
    if (!newId) throw new UsageError("usage: jarvis agents duplicate <id> <new-id> [--name N]");
    const input = { ...plain(src), id: newId, name: flagStr(ctx.args, "name") ?? `${src.name} (copy)` } as SubagentDefinitionInput;
    let created: ResolvedAgent;
    try { created = createAgent(input); } catch (e) { adminErr(e); }
    afterWrite(ctx, { created: view(created), copiedFrom: src.id }, `Duplicated "${src.id}" as "${created.id}".`);
    return 0;
}

async function deleteCmd(ctx: Ctx): Promise<number> {
    const id = need(ctx, "jarvis agents delete <id> [--yes]");
    const a = mustGet(id);
    if (a.source !== "user") throw new UsageError(`agent "${id}" is ${a.source}, not user-defined; only files in ${userAgentsDir()} can be deleted`);
    const restores = !!a.overridesBundled;
    const warn = restores ? `"${id}" is a user override of a bundled agent. Deleting it RESTORES the bundled "${id}".` : `Delete user agent "${id}"?`;
    if (!ctx.yes) {
        if (!ctx.ui) throw new UsageError("deleting needs --yes when not interactive");
        if (!await ctx.ui.confirm({ message: `${warn} Continue?`, initial: false })) { emit(ctx, { deleted: false }, () => "Nothing deleted."); return 0; }
    }
    let res: { restoredBundled: boolean };
    try { backupAgentFile(ctx, id); res = deleteAgent(id); } catch (e) { adminErr(e); }
    afterWrite(ctx, { deleted: id, restoredBundled: res.restoredBundled }, res.restoredBundled ? `Deleted the override; the bundled agent "${id}" is active again.` : `Deleted agent "${id}".`);
    return 0;
}

function validateCmd(ctx: Ctx): number {
    const results: { target: string; ok: boolean; errors: string[]; warnings: string[] }[] = [];
    const file = flagStr(ctx.args, "file");
    const id = ctx.args.positionals[2];
    const push = (target: string, input: unknown) => { const r = validateAgent(input); results.push({ target, ok: r.ok, errors: r.errors, warnings: r.warnings }); };
    if (file) {
        let raw: unknown;
        try { raw = JSON.parse(readFileSync(file, "utf-8")); } catch (e: any) { throw new UsageError(`--file: ${e.message}`); }
        push(file, raw);
    } else if (id) push(id, plain(mustGet(id)));
    else {
        for (const a of listAgents()) push(a.id, plain(a));
        for (const f of listInvalidFiles()) results.push({ target: f.file, ok: false, errors: f.errors, warnings: [] });
    }
    const ok = results.every(r => r.ok);
    emit(ctx, { ok, results }, () => results.map(r => `${r.ok ? "ok  " : "FAIL"} ${r.target}${r.errors.length ? `: ${r.errors.join("; ")}` : ""}${r.warnings.length ? `  (warnings: ${r.warnings.join("; ")})` : ""}`).join("\n") + `\n${ok ? "All valid." : "Some definitions are invalid."}`);
    return ok ? 0 : 1;
}

// ---- runs ----

function duration(r: SubagentRunRecord): string {
    if (!r.startedAt) return "";
    const s = Math.round(((r.finishedAt ?? Date.now()) - r.startedAt) / 1000);
    return s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`;
}

function runsCmd(ctx: Ctx): number {
    const a = ctx.args;
    const action = a.positionals[2];
    const r = repos().subagentRuns;
    if (action === "show") {
        const key = a.positionals[3];
        if (!key) throw new UsageError("usage: jarvis agents runs show <run id (or unique prefix)>");
        const hits = r.list({ limit: 5000 }).filter(x => x.id.startsWith(key));
        const run = hits.find(x => x.id === key) ?? (hits.length === 1 ? hits[0] : undefined);
        if (!run) throw new UsageError(hits.length > 1 ? `"${key}" matches ${hits.length} runs; give more characters` : `no run matching "${key}"`);
        emit(ctx, { run }, () => [
            `${run.id}  ${run.agent}  ${run.status}${run.origin === "external" ? "  (external origin)" : ""}`,
            `created ${when(run.createdAt)}  duration ${duration(run) || "n/a"}  mode ${run.mode}  depth ${run.depth}  model ${run.model ?? "n/a"}`,
            `steps ${run.steps}  tokens ${run.promptTokens} in / ${run.completionTokens} out${run.tainted ? `  TAINTED (${run.taintSources.join(", ")})` : ""}${run.parentRunId ? `  parent ${run.parentRunId}` : ""}`,
            "", "task:", run.task,
            ...(run.error ? ["", `error: ${run.error}`] : []), ...(run.result ? ["", "result:", run.result] : []),
        ].join("\n"));
        return 0;
    }
    if (action && action !== "list") throw new UsageError(`unknown runs action "${action}" (list, show)`);
    const status = flagStr(a, "status") as SubagentStatus | undefined;
    if (status && !RUN_STATUSES.includes(status)) throw new UsageError(`--status must be one of: ${RUN_STATUSES.join(", ")}`);
    const agent = flagStr(a, "agent");
    const limit = flagInt(a, "limit") ?? 20;
    let runs = r.list({ status, limit: agent ? 5000 : limit });
    if (agent) runs = runs.filter(x => x.agent.toLowerCase() === agent.toLowerCase()).slice(0, limit);
    emit(ctx, { runs }, () => runs.length
        ? table(["RUN", "AGENT", "STATUS", "CREATED", "TIME", "STEPS", "MODEL", "TASK"], runs.map(x => [x.id.slice(0, 8), x.agent, x.status, when(x.createdAt), duration(x), x.steps, x.model, truncate(x.task, 40)])) + "\n(show one: jarvis agents runs show <id>)"
        : "No subagent runs.");
    return 0;
}

// ---- settings ----

function settingsRows(ctx: Ctx) {
    return Object.entries(SUBAGENT_SETTINGS).map(([name, { key }]) => {
        const spec = ENV_BY_KEY.get(key)!;
        const { value, source } = envSource(ctx, key, true);
        return { name, key, value: value ?? spec.default ?? null, source, default: spec.default ?? null, description: spec.description };
    });
}

async function settingsCmd(ctx: Ctx): Promise<number> {
    const a = ctx.args;
    if (a.positionals[2] === "unset") {
        const name = a.positionals[3];
        const s = name ? SUBAGENT_SETTINGS[name] : undefined;
        if (!s) throw new UsageError(`usage: jarvis agents settings unset <${Object.keys(SUBAGENT_SETTINGS).join("|")}>`);
        const removed = unsetEnvValue(ctx, s.key);
        emit(ctx, { unset: s.key, removed, restartNeeded: true }, () => `${s.key} removed from .env (default applies).\n${restartNotice(ctx)}`);
        return 0;
    }
    const given = Object.values(SUBAGENT_SETTINGS).filter(s => flagStr(a, s.flag) !== undefined);
    if (!given.length && ctx.ui && !ctx.yes) {
        for (const row of settingsRows(ctx)) {
            const spec = ENV_BY_KEY.get(row.key)!;
            const v = (await ctx.ui.text({ message: `${row.key}: ${spec.description}`, initial: String(row.value ?? ""), validate: x => validateEnvValue(spec, x) })).trim();
            if (v !== String(row.value ?? "")) setConfigValue(ctx, spec, v);
        }
    }
    for (const s of given) setConfigValue(ctx, ENV_BY_KEY.get(s.key)!, flagStr(a, s.flag)!);
    const rows = settingsRows(ctx);
    emit(ctx, { settings: rows, restartNeeded: ctx.restartNeeded }, () => table(["SETTING", "ENV KEY", "VALUE", "SOURCE"], rows.map(r => [r.name, r.key, r.value, r.source])) + (ctx.restartNeeded ? `\n${restartNotice(ctx)}` : ""));
    return 0;
}

// ---- command + menu ----

export async function agentsCommand(ctx: Ctx): Promise<number> {
    const cmd = sub(ctx) ?? (ctx.ui ? "menu" : "list");
    switch (cmd) {
        case "list": return listCmd(ctx);
        case "show": {
            const a = mustGet(need(ctx, "jarvis agents show <id>"));
            emit(ctx, { agent: view(a) }, () => humanAgent(a));
            return 0;
        }
        case "create": return createCmd(ctx);
        case "edit": return editCmd(ctx);
        case "duplicate": return duplicateCmd(ctx);
        case "delete": case "remove": return deleteCmd(ctx);
        case "validate": return validateCmd(ctx);
        case "runs": return runsCmd(ctx);
        case "settings": return settingsCmd(ctx);
        case "menu": return agentsMenu(ctx);
        default: throw new UsageError(`unknown agents subcommand "${cmd}" (list, show, create, edit, duplicate, delete, validate, runs, settings)`);
    }
}

async function agentsMenu(ctx: Ctx): Promise<number> {
    const ui = needUi(ctx, "menu");
    const saved = ctx.args;
    const run = async (positionals: string[], flags: Record<string, string | boolean | undefined> = {}) => {
        ctx.args = { positionals: ["agents", ...positionals], flags: { ...saved.flags, ...flags } };
        ctx.backedUp = false;
        try { await agentsCommand(ctx); } finally { ctx.args = saved; }
    };
    for (;;) {
        const agents = listAgents();
        const user = agents.filter(a => a.source === "user").length;
        ui.note(`${agents.length} agent(s): ${agents.length - user} bundled/legacy, ${user} user-defined\nUser agents: ${userAgentsDir()}`, "Subagents");
        const c = await ui.select<string>({ message: "Subagents", options: [
            { value: "list", label: "List agents" }, { value: "show", label: "Show an agent" }, { value: "create", label: "Create an agent" },
            { value: "edit", label: "Edit an agent", hint: "editing a bundled agent saves a user override" }, { value: "duplicate", label: "Duplicate an agent" },
            { value: "delete", label: "Delete an agent", hint: "deleting an override restores the bundled agent" }, { value: "validate", label: "Validate all definitions" },
            { value: "runs", label: "Recent runs" }, { value: "settings", label: "Limits (concurrency, queue, timeout, depth)" }, { value: "back", label: "Back" } ] });
        if (c === "back") return 0;
        try {
            if (["list", "validate", "create", "settings"].includes(c)) await run([c]);
            else if (c === "runs") {
                const status = await ui.select<string>({ message: "Which runs?", options: [{ value: "all", label: "All recent" }, ...RUN_STATUSES.map(s => ({ value: s, label: s }))] });
                await run(["runs"], status === "all" ? {} : { status });
            } else {
                const pool = listAgents().filter(a => c !== "delete" || a.source === "user");
                if (!pool.length) { ui.info("No agents available for that."); continue; }
                const id = await ui.select<string>({ message: "Which agent?", options: pool.map(a => ({ value: a.id, label: `${a.id}  ${a.name}`, hint: a.source + (a.overridesBundled ? " override" : "") })) });
                await run([c, id]);
            }
        } catch (e: any) {
            if (e?.name === "CancelError") continue;
            ui.warn(e.message);
        }
        if (ctx.restartNeeded) ui.info(restartNotice(ctx));
    }
}
