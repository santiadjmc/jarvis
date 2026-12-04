import { randomBytes } from "node:crypto";
import { readEnvFile } from "../../backend/config/envFile";
import { ENV_SPECS, isSecretKey, maskSecret, specFor, validateEnvValue, type EnvSpec } from "../envCatalog";
import { envSource, emit, restartNotice, setEnvValue, unsetEnvValue, type Ctx } from "../context";
import { UsageError, flagBool, flagStr } from "../args";
import { needUi, readSecret, sub } from "../common";
import { table } from "../format";

export function generateMasterKey(prefix = "jvs"): string {
    return `${prefix}_${randomBytes(36).toString("base64url")}`;
}

export interface ConfigRow { key: string; group: string; value: string | null; source: string; secret: boolean; default?: string; description: string }

function row(ctx: Ctx, spec: EnvSpec, reveal: boolean): ConfigRow {
    const { value, source } = envSource(ctx, spec.key, spec.default !== undefined);
    const secret = !!spec.secret;
    const shown = value === undefined ? (spec.default ?? null) : secret && !reveal ? maskSecret(value) : value;
    return { key: spec.key, group: spec.group, value: shown, source, secret, default: spec.default, description: spec.description };
}

export function configRows(ctx: Ctx, reveal = false, group?: string): ConfigRow[] {
    const file = readEnvFile(ctx.envPath);
    const rows = ENV_SPECS.filter(s => !group || s.group.toLowerCase().startsWith(group.toLowerCase())).map(s => row(ctx, s, reveal));
    // Provider secrets and any other keys present in .env but not in the catalog.
    for (const k of Object.keys(file)) {
        if (ENV_SPECS.some(s => s.key === k)) continue;
        const spec = specFor(k);
        if (group && !(spec?.group ?? "Other").toLowerCase().startsWith(group.toLowerCase())) continue;
        rows.push(row(ctx, spec ?? { key: k, group: "Other", type: "string", secret: isSecretKey(k), description: "(not a known Jarvis setting)" }, reveal));
    }
    return rows;
}

function mustSpec(key: string, force: boolean): EnvSpec {
    const s = specFor(key);
    if (s) return s;
    if (force && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { key, group: "Other", type: "string", secret: isSecretKey(key), description: "custom" };
    throw new UsageError(`Unknown setting "${key}". Run \`jarvis config list\` for known keys (or pass --force to write an arbitrary variable).`);
}

/** Validates and writes one setting; returns a note when something needs the user's attention. */
export function setConfigValue(ctx: Ctx, spec: EnvSpec, value: string): void {
    const err = validateEnvValue(spec, value);
    if (err) throw new UsageError(`${spec.key}: ${err}`);
    setEnvValue(ctx, spec.key, value.trim());
}

/** Prompts for each key in turn (used by `config edit` and the setup wizard). */
export async function promptKeys(ctx: Ctx, keys: string[]): Promise<void> {
    const ui = needUi(ctx, "prompting needs a terminal");
    for (const key of keys) {
        const spec = specFor(key)!;
        const cur = envSource(ctx, key, spec.default !== undefined).value;
        const hint = spec.description + (spec.default !== undefined ? ` (default ${spec.default})` : "");
        let v: string;
        if (spec.secret) {
            const k = key === "JARVIS_MASTER_KEY" && await ui.confirm({ message: "Generate a new random master key?", initial: !cur });
            if (k) { v = generateMasterKey(ctx.env.API_KEY_PREFIX || "jvs"); ui.note(`${v}\n\nShown once. Enter it in the Jarvis app.`, "New master key"); }
            else {
                v = (await ui.password({ message: `${key}: ${hint}${cur ? " (blank = keep)" : ""}`, validate: x => (x === "" ? undefined : validateEnvValue(spec, x)) })).trim();
                if (!v) continue;
            }
        } else if (spec.type === "bool") {
            const on = await ui.confirm({ message: `${key}: ${hint}`, initial: /^(1|true)$/i.test(cur ?? spec.default ?? "0") });
            v = spec.default === "true" || spec.default === "false" ? String(on) : on ? "1" : "0";
        } else if (spec.type === "enum") {
            v = await ui.select<string>({ message: `${key}: ${hint}`, options: spec.options!.map(o => ({ value: o, label: o })), initial: cur ?? spec.default });
        } else {
            v = (await ui.text({ message: `${key}: ${hint}`, initial: cur ?? spec.default ?? "", validate: x => validateEnvValue(spec, x) })).trim();
        }
        if (v === "" && spec.optional) { if (cur) unsetEnvValue(ctx, key); continue; }
        if (v !== (cur ?? "")) setConfigValue(ctx, spec, v);
    }
}

export async function configCommand(ctx: Ctx): Promise<number> {
    const cmd = sub(ctx) ?? (ctx.ui ? "edit" : "list");
    const a = ctx.args;
    const key = a.positionals[2];
    const reveal = flagBool(a, "show-secrets");
    switch (cmd) {
        case "path":
            emit(ctx, { envPath: ctx.envPath, configPath: ctx.configPath }, () => `.env: ${ctx.envPath}\njarvis.config.json: ${ctx.configPath}`);
            return 0;
        case "list": {
            const rows = configRows(ctx, reveal, key);
            emit(ctx, { envPath: ctx.envPath, settings: rows }, () => table(["KEY", "VALUE", "SOURCE"], rows.map(r => [r.key, r.value ?? "", r.source])));
            return 0;
        }
        case "get": {
            if (!key) throw new UsageError("usage: jarvis config get <KEY> [--show-secrets]");
            const spec = mustSpec(key, true);
            const r = row(ctx, spec, reveal);
            emit(ctx, r, () => `${r.key}=${r.value ?? ""}   (${r.source}${r.secret && !reveal ? ", masked" : ""})`);
            return 0;
        }
        case "set": {
            if (!key) throw new UsageError("usage: jarvis config set <KEY> <VALUE> | --generate (master key) | --api-key-stdin (secrets)");
            const spec = mustSpec(key, flagBool(a, "force"));
            let value = a.positionals[3];
            if (flagBool(a, "generate")) {
                if (key !== "JARVIS_MASTER_KEY") throw new UsageError("--generate only applies to JARVIS_MASTER_KEY");
                value = generateMasterKey(ctx.env.API_KEY_PREFIX || "jvs");
            } else if (value === undefined && spec.secret) value = (await readSecret(ctx, key)) ?? "";
            else if (value === undefined && ctx.ui) value = await ctx.ui.text({ message: key, initial: envSource(ctx, key, !!spec.default).value ?? spec.default ?? "" });
            if (value === undefined || (value === "" && spec.secret)) throw new UsageError("missing value");
            if (spec.secret && a.positionals[3] !== undefined) ctx.stderr("warning: secret passed as an argument is visible in shell history; prefer --api-key-stdin.\n");
            setConfigValue(ctx, spec, value);
            const generated = flagBool(a, "generate");
            emit(ctx, { key, set: true, source: ".env", ...(generated ? { generatedValue: value } : {}), restartNeeded: true, backups: ctx.backups }, () =>
                `Set ${key}${spec.secret ? (generated ? `=${value}\n(shown once; store it, you'll enter it in the app)` : " (masked)") : `=${value}`}\n${restartNotice(ctx)}`);
            return 0;
        }
        case "unset": {
            if (!key) throw new UsageError("usage: jarvis config unset <KEY>");
            mustSpec(key, true);
            const removed = unsetEnvValue(ctx, key);
            emit(ctx, { key, removed, restartNeeded: removed }, () => removed ? `Removed ${key} from .env (the default applies).\n${restartNotice(ctx)}` : `${key} wasn't set in .env.`);
            return 0;
        }
        case "edit": {
            const ui = needUi(ctx, "`config edit` is interactive");
            for (;;) {
                const groups = [...new Set(ENV_SPECS.map(s => s.group))];
                const g = await ui.select<string>({ message: "Settings group", options: [...groups.map(x => ({ value: x, label: x })), { value: "__back", label: "Back" }] });
                if (g === "__back") break;
                const specs = ENV_SPECS.filter(s => s.group === g);
                const picks = await ui.multiselect<string>({
                    message: `Which ${g} settings do you want to change?`,
                    options: specs.map(s => { const r = row(ctx, s, false); return { value: s.key, label: s.key, hint: `${r.value ?? "unset"} [${r.source}]` }; }),
                    required: false,
                });
                ctx.backedUp = false;
                try { await promptKeys(ctx, picks); } catch (e: any) { if (e?.name === "CancelError") break; ui.warn(e.message); }
                if (ctx.restartNeeded) ui.info(restartNotice(ctx));
            }
            return 0;
        }
        default: throw new UsageError(`unknown config subcommand "${cmd}" (list, get, set, unset, edit, path)`);
    }
}
export { flagStr };
