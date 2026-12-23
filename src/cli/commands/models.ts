import { deleteModel, discoverModels, getConfig, saveModel, setRoleAssignment } from "../../backend/config/admin";
import { providerSupportsEmbeddings, type ModelEntry, type Roles } from "../../backend/config/schema";
import type { DiscoveredModel } from "../../backend/ai/providers/types";
import { adminOpts, applyChange, emit, restartNotice, type Ctx } from "../context";
import { UsageError, flagStr } from "../args";
import { csv, needUi, sub } from "../common";
import { table } from "../format";

const ROLE_NAMES = ["fast", "deep", "embedding", "subagent", "voiceFast"] as const;
type RoleName = (typeof ROLE_NAMES)[number];

function toEntry(providerId: string, m: DiscoveredModel): ModelEntry {
    return {
        ref: `${providerId}/${m.id}`,
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        capabilities: m.capabilities ?? (m.kind === "embedding" ? ["embedding"] : m.kind === "chat" ? ["chat"] : []),
    };
}

function normaliseRef(ctx: Ctx, v: string): string {
    if (v.includes("/")) return v;
    const cfg = getConfig(adminOpts(ctx));
    const pid = cfg.defaultProvider ?? cfg.providers[0]?.id;
    if (!pid) throw new UsageError("no providers configured");
    return `${pid}/${v}`;
}

/** Discovers a provider's models; adds the chosen ones (all, a --model csv, or interactive picks). */
export async function discoverAndPick(ctx: Ctx, providerId: string): Promise<string[]> {
    const found = await (ctx.ui ? ctx.ui.spinner(`Querying ${providerId}`, () => discoverModels(providerId, adminOpts(ctx))) : discoverModels(providerId, adminOpts(ctx)));
    const known = new Set(getConfig(adminOpts(ctx)).models.map(m => m.ref));
    let chosen: DiscoveredModel[];
    const wanted = csv(flagStr(ctx.args, "model"));
    if (wanted.length) {
        chosen = wanted.map(id => found.find(f => f.id === id) ?? ({ id, kind: "chat" } as DiscoveredModel));
    } else if (ctx.ui && !ctx.yes) {
        if (!found.length) { ctx.ui.warn(`${providerId} reported no models.`); return []; }
        const picks = await ctx.ui.multiselect<string>({
            message: `Models to add from ${providerId}`,
            options: found.map(m => ({ value: m.id, label: m.id, hint: [m.kind, known.has(`${providerId}/${m.id}`) ? "already added" : "", m.contextWindow ? `${m.contextWindow} ctx` : ""].filter(Boolean).join(", ") })),
            initial: found.filter(m => known.has(`${providerId}/${m.id}`)).map(m => m.id),
            required: false,
        });
        chosen = found.filter(m => picks.includes(m.id));
    } else chosen = found;
    for (const m of chosen) applyChange(ctx, () => saveModel(toEntry(providerId, m), adminOpts(ctx)));
    return chosen.map(m => `${providerId}/${m.id}`);
}

async function chooseRole(ctx: Ctx, role: RoleName, current: string | undefined, refs: string[], optional: boolean): Promise<string | undefined> {
    const ui = needUi(ctx, "role assignment needs flags");
    const none = "__none__";
    const options = [...refs.map(r => ({ value: r, label: r })), ...(optional ? [{ value: none, label: "(none)" }] : [])];
    const v = await ui.select<string>({ message: `Model for the "${role}" role`, options, initial: current && refs.includes(current) ? current : undefined });
    return v === none ? undefined : v;
}

export async function assignRolesInteractive(ctx: Ctx): Promise<void> {
    const cfg = getConfig(adminOpts(ctx));
    const refs = cfg.models.map(m => m.ref);
    if (!refs.length) { ctx.ui?.warn("No models yet. Add some with `jarvis models discover`."); return; }
    const hints: Record<RoleName, string> = { fast: "routine chat (always loaded)", deep: "reasoning-heavy tasks", embedding: "memory recall (not Anthropic)", subagent: "delegated subagents (optional)", voiceFast: "spoken replies when a faster model is available (optional)" };
    for (const role of ROLE_NAMES) {
        const optional = role === "embedding" || role === "subagent" || role === "voiceFast";
        const canEmbed = (ref: string) => { const p = cfg.providers.find(x => x.id === ref.split("/")[0]); return !p || providerSupportsEmbeddings(p.type); };
        const pool = role === "embedding" ? cfg.models.filter(m => (m.capabilities?.includes("embedding") || !m.capabilities?.length) && canEmbed(m.ref)).map(m => m.ref) : refs;
        ctx.ui!.info(`${role}: ${hints[role]}`);
        const v = await chooseRole(ctx, role, cfg.roles[role], pool.length ? pool : refs, optional);
        if (v !== cfg.roles[role]) applyChange(ctx, () => setRoleAssignment(role, v, adminOpts(ctx)));
    }
}

export async function modelsCommand(ctx: Ctx): Promise<number> {
    const cmd = sub(ctx) ?? (ctx.ui ? "menu" : "list");
    const a = ctx.args;
    const arg = a.positionals[2];
    switch (cmd) {
        case "list": {
            const cfg = getConfig(adminOpts(ctx));
            const roleOf = (ref: string) => ROLE_NAMES.filter(r => cfg.roles[r] === ref).join(",");
            const rows = cfg.models.map(m => ({ ref: m.ref, alias: m.alias, contextWindow: m.contextWindow, capabilities: m.capabilities ?? [], roles: roleOf(m.ref) }));
            emit(ctx, { models: rows, roles: cfg.roles }, () => table(["REF", "ALIAS", "CONTEXT", "CAPABILITIES", "ROLES"], rows.map(r => [r.ref, r.alias, r.contextWindow, r.capabilities.join(","), r.roles])));
            return 0;
        }
        case "discover": {
            const cfg = getConfig(adminOpts(ctx));
            const only = flagStr(a, "provider") ?? arg;
            const ids = only ? [only] : cfg.providers.filter(p => p.enabled).map(p => p.id);
            const out: Record<string, unknown> = {};
            let failed = false;
            for (const id of ids) {
                try {
                    if (a.flags.all === true || a.flags.yes === true || flagStr(a, "model") || ctx.ui) {
                        const added = await discoverAndPick(ctx, id);
                        out[id] = { added };
                        if (!ctx.json) ctx.stdout(`${id}: added/updated ${added.length} model(s)\n`);
                    } else {
                        const found = await discoverModels(id, adminOpts(ctx));
                        out[id] = { found };
                        if (!ctx.json) ctx.stdout(`${id}:\n${table(["MODEL", "KIND", "CONTEXT"], found.map(m => [m.id, m.kind, m.contextWindow]))}\n(add them with --yes/--all or --model a,b)\n`);
                    }
                } catch (e: any) { failed = true; out[id] = { error: e.message }; if (!ctx.json) ctx.stderr(`${id}: ${e.message}\n`); }
            }
            if (ctx.json) emit(ctx, { providers: out, restartNeeded: ctx.restartNeeded }, () => "");
            else if (ctx.restartNeeded) ctx.stdout(restartNotice(ctx) + "\n");
            return failed ? 1 : 0;
        }
        case "add": {
            const ref = flagStr(a, "model") && flagStr(a, "provider") ? `${flagStr(a, "provider")}/${flagStr(a, "model")}` : arg;
            if (!ref) throw new UsageError("usage: jarvis models add <providerId/modelId> [--alias name] [--context N] [--capabilities chat,tools,…]");
            const entry: ModelEntry = { ref: normaliseRef(ctx, ref), ...(flagStr(a, "alias") ? { alias: flagStr(a, "alias") } : {}), ...(flagStr(a, "context") ? { contextWindow: Number(flagStr(a, "context")) } : {}), ...(flagStr(a, "capabilities") ? { capabilities: csv(flagStr(a, "capabilities")) as any } : {}) };
            applyChange(ctx, () => saveModel(entry, adminOpts(ctx)));
            emit(ctx, { saved: entry, restartNeeded: true }, () => `Saved ${entry.ref}.\n${restartNotice(ctx)}`);
            return 0;
        }
        case "alias": {
            const ref = arg; const alias = a.positionals[3] ?? flagStr(a, "alias");
            if (!ref || !alias) throw new UsageError("usage: jarvis models alias <ref> <alias>");
            const full = normaliseRef(ctx, ref);
            applyChange(ctx, () => saveModel({ ref: full, alias }, adminOpts(ctx)));
            emit(ctx, { ref: full, alias, restartNeeded: true }, () => `Aliased ${full} as "${alias}".\n${restartNotice(ctx)}`);
            return 0;
        }
        case "remove": {
            if (!arg) throw new UsageError("usage: jarvis models remove <ref>");
            const full = normaliseRef(ctx, arg);
            applyChange(ctx, () => deleteModel(full, adminOpts(ctx)));
            emit(ctx, { removed: full, restartNeeded: true }, () => `Removed ${full}.\n${restartNotice(ctx)}`);
            return 0;
        }
        case "roles": {
            const changes: Array<[RoleName, string | undefined]> = [];
            for (const r of ROLE_NAMES) {
                const v = flagStr(a, r) ?? flagStr(a, r.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`));
                if (v !== undefined) changes.push([r, v === "none" || v === "" ? undefined : normaliseRef(ctx, v)]);
            }
            if (!changes.length && ctx.ui) { await assignRolesInteractive(ctx); }
            for (const [role, ref] of changes) {
                applyChange(ctx, () => {
                    if (ref && !getConfig(adminOpts(ctx)).models.some(m => m.ref === ref)) saveModel({ ref }, adminOpts(ctx));
                    setRoleAssignment(role as keyof Roles, ref, adminOpts(ctx));
                });
            }
            const roles = getConfig(adminOpts(ctx)).roles;
            emit(ctx, { roles, restartNeeded: ctx.restartNeeded }, () => table(["ROLE", "MODEL"], ROLE_NAMES.map(r => [r, roles[r] ?? "(none)"])) + (ctx.restartNeeded ? `\n${restartNotice(ctx)}` : ""));
            return 0;
        }
        case "menu": return modelsMenu(ctx);
        default: throw new UsageError(`unknown models subcommand "${cmd}" (list, discover, add, alias, remove, roles)`);
    }
}

async function modelsMenu(ctx: Ctx): Promise<number> {
    const ui = needUi(ctx, "menu");
    for (;;) {
        const cfg = getConfig(adminOpts(ctx));
        ui.note(`fast: ${cfg.roles.fast}\ndeep: ${cfg.roles.deep}\nembedding: ${cfg.roles.embedding ?? "(none)"}\nsubagent: ${cfg.roles.subagent ?? "(none)"}\n\n${cfg.models.length} model(s) registered`, "Models");
        const c = await ui.select<string>({ message: "Models", options: [
            { value: "discover", label: "Discover models from a provider" }, { value: "roles", label: "Assign roles (fast / deep / embedding / subagent)" },
            { value: "alias", label: "Set an alias" }, { value: "add", label: "Add a model by name" }, { value: "remove", label: "Remove a model" }, { value: "back", label: "Back" } ] });
        if (c === "back") return 0;
        ctx.backedUp = false;
        try {
            if (c === "discover") {
                const id = await ui.select<string>({ message: "Provider", options: cfg.providers.map(p => ({ value: p.id, label: p.id, hint: p.type })) });
                const added = await discoverAndPick(ctx, id);
                ui.success(`${added.length} model(s) registered from ${id}.`);
            } else if (c === "roles") await assignRolesInteractive(ctx);
            else {
                if (!cfg.models.length && c !== "add") { ui.info("No models yet."); continue; }
                if (c === "add") {
                    const ref = await ui.text({ message: "Model ref (<providerId>/<modelId>)", validate: v => (/^[a-z0-9][a-z0-9_-]*\/.+$/.test(v) ? undefined : "like ollama/llama3.2") });
                    applyChange(ctx, () => saveModel({ ref }, adminOpts(ctx)));
                } else {
                    const ref = await ui.select<string>({ message: "Which model?", options: cfg.models.map(m => ({ value: m.ref, label: m.ref, hint: m.alias })) });
                    if (c === "alias") { const alias = await ui.text({ message: "Alias", validate: v => (v.trim() ? undefined : "required") }); applyChange(ctx, () => saveModel({ ref, alias }, adminOpts(ctx))); }
                    else applyChange(ctx, () => deleteModel(ref, adminOpts(ctx)));
                }
                ui.success("Saved.");
            }
            if (ctx.restartNeeded) ui.info(restartNotice(ctx));
        } catch (e: any) { if (e?.name === "CancelError") return 0; ui.warn(e.message); }
    }
}
