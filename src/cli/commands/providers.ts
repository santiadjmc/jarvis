import { loadConfig } from "../../backend/config/jarvisConfig";
import {
    addProviderWithKey, discoverModels, getConfig, removeProviderAndKey, setProviderApiKey, testProvider, updateProviderConfig,
} from "../../backend/config/admin";
import { PROVIDER_TYPES, providerKeyEnvName, type AuthMode, type ProviderConfig, type ProviderType } from "../../backend/config/schema";
import { adminOpts, applyChange, emit, restartNotice, type Ctx } from "../context";
import { UsageError, flagBool, flagInt, flagStr } from "../args";
import { needUi, readSecret, sub } from "../common";
import { table } from "../format";
import { maskSecret } from "../envCatalog";
import { discoverAndPick } from "./models";

const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

export interface ProviderRow {
    id: string; type: ProviderType; baseUrl?: string; binaryPath?: string; authMode: AuthMode; enabled: boolean; flavor: string;
    apiKeyEnv?: string; keyConfigured: boolean; keyPreview?: string;
}

export function providerRows(ctx: Ctx): { source: "file" | "env"; rows: ProviderRow[] } {
    const loaded = loadConfig({ path: ctx.configPath, env: ctx.env });
    return {
        source: loaded.source,
        rows: loaded.config.providers.map(p => {
            const key = p.apiKeyEnv ? ctx.env[p.apiKeyEnv] : undefined;
            return { id: p.id, type: p.type, baseUrl: p.baseUrl, binaryPath: p.binaryPath, authMode: p.authMode, enabled: p.enabled, flavor: p.flavor, apiKeyEnv: p.apiKeyEnv, keyConfigured: !!key, keyPreview: key ? maskSecret(key) : undefined };
        }),
    };
}

/** Probes a local Ollama (native /api/version); returns its OpenAI-compatible base URL or undefined. */
export async function detectOllama(ctx: Ctx, root = "http://127.0.0.1:11434"): Promise<string | undefined> {
    try {
        const f: any = ctx.fetchImpl ?? fetch;
        const res = await f(`${root}/api/version`, { method: "GET", headers: {}, signal: AbortSignal.timeout(1500) });
        if (res.ok) return `${root}/v1`;
    } catch { /* not running */ }
    return undefined;
}

function defaultId(type: ProviderType, baseUrl?: string): string {
    if (type === "anthropic") return "claude";
    if (type === "openai") return "openai";
    if (type === "claude-cli") return "claude-cli";
    try { const h = new URL(baseUrl ?? "").hostname; return /^(127\.|localhost)/.test(h) ? "local" : h.replace(/[^a-z0-9]+/gi, "-").toLowerCase().replace(/^-|-$/g, "") || "custom"; } catch { return "custom"; }
}

function parseType(v: string | undefined): ProviderType | undefined {
    if (v === undefined) return undefined;
    if (!(PROVIDER_TYPES as readonly string[]).includes(v)) throw new UsageError(`--type must be one of: ${PROVIDER_TYPES.join(", ")}`);
    return v as ProviderType;
}

function splitList(v: string | undefined, sep: RegExp): string[] | undefined {
    const items = (v ?? "").split(sep).map(x => x.trim()).filter(Boolean);
    return items.length ? items : undefined;
}

function claudeCliFields(a: Ctx["args"]): Partial<ProviderConfig> {
    const extraArgs = splitList(flagStr(a, "extra-args"), /\s+/);
    if (flagStr(a, "builtin-tools") !== undefined) throw new UsageError("--builtin-tools was removed: Claude Code's own tools are always off. Add a local MCP server instead (`jarvis mcp add`).");
    const passEnv = splitList(flagStr(a, "pass-env"), /[\s,]+/);
    return {
        ...(flagStr(a, "binary") ? { binaryPath: flagStr(a, "binary") } : {}),
        ...(flagStr(a, "default-model") ? { defaultModel: flagStr(a, "default-model") } : {}),
        ...(extraArgs ? { extraArgs } : {}),
        ...(passEnv ? { passEnv } : {}),
        ...(flagInt(a, "idle-timeout") !== undefined ? { idleTimeoutMs: flagInt(a, "idle-timeout") } : {}),
        ...(flagInt(a, "max-concurrent") ? { maxConcurrent: flagInt(a, "max-concurrent") } : {}),
        ...(flagStr(a, "fallback-model") ? { fallbackModel: flagStr(a, "fallback-model") } : {}),
    };
}

export interface NewProvider { provider: ProviderConfig; apiKey?: string }

/** Collects a provider definition from flags, prompting for whatever is missing when a terminal is available. */
export async function collectProvider(ctx: Ctx): Promise<NewProvider> {
    const a = ctx.args;
    let type = parseType(flagStr(a, "type"));
    if (!type) {
        const ui = needUi(ctx, "--type is required");
        type = await ui.select<ProviderType>({
            message: "Provider type",
            options: [
                { value: "openai-compatible", label: "OpenAI-compatible", hint: "Ollama, LM Studio, vLLM, llama.cpp, OpenRouter, NIM…" },
                { value: "anthropic", label: "Anthropic (Claude)" },
                { value: "claude-cli", label: "Claude CLI", hint: "your Claude subscription, through the official claude binary" },
                { value: "openai", label: "OpenAI" },
            ],
        });
    }
    let baseUrl = flagStr(a, "base-url");
    let flavor = flagStr(a, "flavor") as ProviderConfig["flavor"] | undefined;
    let authMode = flagStr(a, "auth-mode") as AuthMode | undefined;

    if (type === "openai-compatible" && !baseUrl) {
        const ui = needUi(ctx, "--base-url is required for openai-compatible providers");
        const ollama = await detectOllama(ctx);
        if (ollama && await ui.confirm({ message: `Ollama detected at ${ollama}. Use it?`, initial: true })) {
            baseUrl = ollama; flavor ??= "ollama"; authMode ??= "none";
        } else {
            baseUrl = await ui.text({ message: "Base URL (the /v1 root)", placeholder: "http://127.0.0.1:1234/v1", validate: v => { try { new URL(v); return undefined; } catch { return "must be an absolute URL"; } } });
        }
    }

    if (type === "claude-cli") {
        authMode = "none";
        if (flagStr(a, "api-key") || flagBool(a, "api-key-stdin") || flagStr(a, "api-key-from-env") || baseUrl) throw new UsageError("claude-cli uses the local claude login: no API key or base URL");
    } else if (type === "anthropic") {
        authMode ??= "api-key";
        if (authMode !== "api-key") throw new UsageError("anthropic --auth-mode must be api-key");
    } else if (type === "openai") {
        authMode = "api-key";
    }

    let apiKey: string | undefined;
    const wantsKey = type !== "openai-compatible" || authMode === "api-key" || (!authMode && !flagBool(a, "no-key"));
    if (type !== "claude-cli" && !flagBool(a, "no-key")) {
        const label = `${type === "anthropic" ? "Anthropic" : type === "openai" ? "OpenAI" : "Provider"} API key${type === "openai-compatible" ? " (blank = none)" : ""}`;
        if (wantsKey || flagStr(a, "api-key") || flagBool(a, "api-key-stdin") || flagStr(a, "api-key-from-env")) {
            apiKey = await readSecret(ctx, label, { allowEmpty: type === "openai-compatible" });
        }
    }
    if (type === "openai-compatible") authMode = apiKey ? "api-key" : (authMode ?? "none");
    if (type !== "claude-cli" && (type === "anthropic" || type === "openai") && !apiKey && !ctx.ui && !flagBool(a, "no-key")) {
        throw new UsageError(`${type} providers need a key: pass --api-key-stdin, --api-key-from-env NAME (or --no-key to add it later)`);
    }

    let id = flagStr(a, "id");
    if (!id) {
        const dflt = defaultId(type, baseUrl);
        id = ctx.ui && !ctx.yes ? await ctx.ui.text({ message: "Provider id (used in model refs like <id>/<model>)", initial: dflt, validate: v => (ID_RE.test(v) ? undefined : "lowercase letters, digits, - or _") }) : dflt;
    }
    if (!ID_RE.test(id)) throw new UsageError("--id must be lowercase letters, digits, '-' or '_'");

    const provider: ProviderConfig = {
        id, type, authMode: authMode ?? "api-key", enabled: true, flavor: flavor ?? "auto",
        ...(baseUrl ? { baseUrl } : {}),
        ...(flagInt(a, "timeout") ? { timeoutMs: flagInt(a, "timeout") } : {}),
        ...(type === "claude-cli" ? claudeCliFields(a) : {}),
        ...(type !== "claude-cli" && (apiKey || type !== "openai-compatible") ? { apiKeyEnv: flagStr(a, "api-key-env") ?? providerKeyEnvName(id) } : {}),
    };
    return { provider, apiKey };
}

export async function addProviderFlow(ctx: Ctx): Promise<ProviderConfig> {
    const { provider, apiKey } = await collectProvider(ctx);
    applyChange(ctx, () => addProviderWithKey(provider, apiKey, adminOpts(ctx)));
    return provider;
}

async function runTest(ctx: Ctx, id: string) {
    const r = await testProvider(id, adminOpts(ctx));
    return { id, ...r };
}

function describeTest(r: { id: string; ok: boolean; latencyMs: number; modelCount?: number; error?: string; detail?: string }): string {
    if (!r.ok) return `✖ ${r.id}: ${r.error ?? "failed"}${r.detail ? ` (${r.detail})` : ""}`;
    return `✔ ${r.id}: reachable in ${r.latencyMs} ms${r.modelCount !== undefined ? `, ${r.modelCount} models` : ""}${r.detail ? ` (${r.detail})` : ""}`;
}

export async function providersCommand(ctx: Ctx): Promise<number> {
    const cmd = sub(ctx) ?? (ctx.ui ? "menu" : "list");
    const a = ctx.args;
    const idArg = ctx.args.positionals[2] ?? flagStr(a, "id");
    switch (cmd) {
        case "list": {
            const { source, rows } = providerRows(ctx);
            emit(ctx, { source, providers: rows }, () =>
                (source === "env" ? "(no jarvis.config.json yet: showing the provider synthesized from AI_* env vars)\n" : "") +
                table(["ID", "TYPE", "AUTH", "BASE URL", "KEY", "ENABLED"], rows.map(r => [r.id, r.type, r.authMode, r.baseUrl ?? (r.type === "claude-cli" ? (r.binaryPath ?? "claude") : "(vendor default)"), r.type === "claude-cli" ? "local login" : r.apiKeyEnv ? (r.keyConfigured ? `${r.apiKeyEnv} ✔` : `${r.apiKeyEnv} (missing)`) : "-", r.enabled ? "yes" : "no"])));
            return 0;
        }
        case "add": {
            const p = await addProviderFlow(ctx);
            let test: unknown;
            if (!flagBool(a, "offline")) {
                const r = await runTest(ctx, p.id);
                test = r;
                if (!ctx.json) ctx.stdout(describeTest(r) + "\n");
            }
            if (ctx.json) emit(ctx, { added: p.id, restartNeeded: true, backups: ctx.backups, test }, () => "");
            else ctx.stdout(`Added provider "${p.id}". Next: \`jarvis models discover --provider ${p.id}\` and \`jarvis models roles\`.\n${restartNotice(ctx)}\n`);
            return 0;
        }
        case "edit": {
            if (!idArg) throw new UsageError("usage: jarvis providers edit <id> [--base-url …] [--auth-mode …] [--flavor …] [--timeout ms] [--enabled|--disabled] [--api-key-stdin|--api-key-from-env NAME] [claude-cli: --binary PATH --default-model M --extra-args ‹flags› --pass-env A,B --idle-timeout ms --max-concurrent N --fallback-model ref]");
            const cfg = getConfig(adminOpts(ctx));
            const cur = cfg.providers.find(p => p.id === idArg);
            if (!cur) throw new UsageError(`Unknown provider "${idArg}"`);
            const patch: Partial<ProviderConfig> = {};
            for (const [flag, key] of [["base-url", "baseUrl"], ["auth-mode", "authMode"], ["flavor", "flavor"]] as const) {
                const v = flagStr(a, flag); if (v !== undefined) (patch as any)[key] = v;
            }
            if (flagInt(a, "timeout") !== undefined) patch.timeoutMs = flagInt(a, "timeout");
            if (cur.type === "claude-cli") Object.assign(patch, claudeCliFields(a));
            if (flagBool(a, "enabled")) patch.enabled = true;
            if (flagBool(a, "disabled")) patch.enabled = false;
            const secret = (flagBool(a, "api-key-stdin") || flagStr(a, "api-key-from-env") || flagStr(a, "api-key")) ? await readSecret(ctx, "New API key") : undefined;
            if (!Object.keys(patch).length && !secret) throw new UsageError("nothing to change: pass at least one field flag or a key source");
            applyChange(ctx, () => {
                if (Object.keys(patch).length) updateProviderConfig(idArg, patch, adminOpts(ctx));
                if (secret) setProviderApiKey(idArg, secret, adminOpts(ctx));
            });
            emit(ctx, { edited: idArg, fields: Object.keys(patch), keyUpdated: !!secret, restartNeeded: true }, () => `Updated provider "${idArg}".\n${restartNotice(ctx)}`);
            return 0;
        }
        case "remove": {
            if (!idArg) throw new UsageError("usage: jarvis providers remove <id> [--yes]");
            if (!ctx.yes) {
                const ui = needUi(ctx, `Removing "${idArg}" needs confirmation: pass --yes`);
                if (!await ui.confirm({ message: `Remove provider "${idArg}" and its models${""}?`, initial: false })) { ui.info("Cancelled."); return 0; }
            }
            applyChange(ctx, () => removeProviderAndKey(idArg, adminOpts(ctx)));
            emit(ctx, { removed: idArg, restartNeeded: true }, () => `Removed provider "${idArg}".\n${restartNotice(ctx)}`);
            return 0;
        }
        case "test": {
            const ids = idArg ? [idArg] : getConfig(adminOpts(ctx)).providers.filter(p => p.enabled).map(p => p.id);
            const results: Array<{ id: string; ok: boolean; latencyMs: number; modelCount?: number; error?: string; detail?: string }> = [];
            for (const id of ids) {
                try { results.push(await runTest(ctx, id)); } catch (e: any) { results.push({ id, ok: false, latencyMs: 0, error: e.message }); }
            }
            emit(ctx, { results }, () => results.map(describeTest).join("\n") || "No providers configured.");
            return results.every(r => r.ok) ? 0 : 1;
        }
        case "menu": return providersMenu(ctx);
        default: throw new UsageError(`unknown providers subcommand "${cmd}" (list, add, edit, remove, test)`);
    }
}

async function providersMenu(ctx: Ctx): Promise<number> {
    const ui = needUi(ctx, "menu");
    for (;;) {
        const { rows } = providerRows(ctx);
        ui.note(rows.map(r => `${r.id}  (${r.type}${r.enabled ? "" : ", disabled"})  ${r.baseUrl ?? ""}`).join("\n") || "No providers yet.", "Providers");
        const choice = await ui.select<string>({ message: "Providers", options: [
            { value: "add", label: "Add a provider" }, { value: "edit", label: "Edit a provider" }, { value: "test", label: "Test connections" },
            { value: "remove", label: "Remove a provider" }, { value: "back", label: "Back" } ] });
        if (choice === "back") return 0;
        ctx.backedUp = false;
        try {
            if (choice === "add") {
                ctx.args = { positionals: ["providers", "add"], flags: { ...ctx.args.flags, id: undefined, type: undefined, "base-url": undefined } };
                const p = await addProviderFlow(ctx);
                const r = await ui.spinner(`Testing ${p.id}`, () => runTest(ctx, p.id));
                r.ok ? ui.success(describeTest(r)) : ui.warn(describeTest(r));
                if (r.ok && await ui.confirm({ message: "Discover and add its models now?", initial: true })) {
                    await discoverAndPick(ctx, p.id);
                }
                ui.info(restartNotice(ctx));
                continue;
            }
            if (!rows.length) { ui.info("No providers."); continue; }
            const id = await ui.select<string>({ message: "Which provider?", options: rows.map(r => ({ value: r.id, label: r.id, hint: r.type })) });
            if (choice === "test") { const r = await ui.spinner(`Testing ${id}`, () => runTest(ctx, id)); r.ok ? ui.success(describeTest(r)) : ui.warn(describeTest(r)); }
            if (choice === "remove") {
                if (await ui.confirm({ message: `Remove "${id}"?`, initial: false })) { applyChange(ctx, () => removeProviderAndKey(id, adminOpts(ctx))); ui.success(`Removed ${id}.`); }
            }
            if (choice === "edit") {
                const cur = getConfig(adminOpts(ctx)).providers.find(p => p.id === id)!;
                const what = await ui.select<string>({ message: "Change what?", options: [
                    { value: "key", label: "API key" }, { value: "url", label: "Base URL" }, { value: "enabled", label: cur.enabled ? "Disable" : "Enable" }, { value: "timeout", label: "Timeout (ms)" } ] });
                if (what === "key") { const k = (await ui.password({ message: "New API key", validate: v => (v.trim() ? undefined : "required") })).trim(); applyChange(ctx, () => setProviderApiKey(id, k, adminOpts(ctx))); }
                if (what === "url") { const u = await ui.text({ message: "Base URL", initial: cur.baseUrl, validate: v => { try { new URL(v); return undefined; } catch { return "must be an absolute URL"; } } }); applyChange(ctx, () => updateProviderConfig(id, { baseUrl: u }, adminOpts(ctx))); }
                if (what === "enabled") applyChange(ctx, () => updateProviderConfig(id, { enabled: !cur.enabled }, adminOpts(ctx)));
                if (what === "timeout") { const t = await ui.text({ message: "Timeout in ms", initial: String(cur.timeoutMs ?? 120000), validate: v => (/^\d+$/.test(v) && +v > 0 ? undefined : "positive whole number") }); applyChange(ctx, () => updateProviderConfig(id, { timeoutMs: +t }, adminOpts(ctx))); }
                ui.success("Saved."); ui.info(restartNotice(ctx));
            }
        } catch (e: any) {
            if (e?.name === "CancelError") return 0;
            ui.warn(e.message);
        }
    }
}

export { discoverModels };
