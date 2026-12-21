import { existsSync, accessSync, constants, statSync } from "node:fs";
import { dirname } from "node:path";
import { loadConfig, dataDir } from "../../backend/config/jarvisConfig";
import { testProvider, getConfig } from "../../backend/config/admin";
import { readEnvFile } from "../../backend/config/envFile";
import { ProviderRegistry } from "../../backend/ai/providers/registry";
import { pendingEmbeddings, registryEmbedder } from "../../backend/agent/Memory/reembed";
import { getStats } from "../../backend/db/dataApi";
import { closeDb } from "../../backend/db/connection";
import { ENV_SPECS, PLACEHOLDER_MASTER_KEY, specFor, validateEnvValue } from "../envCatalog";
import { adminOpts, emit, type Ctx } from "../context";
import { flagBool } from "../args";

export type CheckStatus = "ok" | "warn" | "fail" | "skip";
export interface Check { id: string; status: CheckStatus; message: string; fix?: string }

const ICON: Record<CheckStatus, string> = { ok: "✔", warn: "!", fail: "✖", skip: "-" };

function effective(ctx: Ctx, key: string): string | undefined {
    const v = readEnvFile(ctx.envPath)[key] ?? ctx.env[key];
    return v === undefined || v === "" ? undefined : v;
}

export async function runDoctor(ctx: Ctx, opts: { offline?: boolean } = {}): Promise<Check[]> {
    const checks: Check[] = [];
    const add = (id: string, status: CheckStatus, message: string, fix?: string) => checks.push({ id, status, message, ...(fix ? { fix } : {}) });

    // Runtime
    const major = Number(process.versions.node.split(".")[0]);
    add("node", major >= 22 ? "ok" : "fail", `Node.js ${process.versions.node}`, major >= 22 ? undefined : "Install Node.js 22.19 or newer.");

    // .env
    if (existsSync(ctx.envPath)) {
        add("env-file", "ok", `.env found at ${ctx.envPath}`);
        try {
            const mode = statSync(ctx.envPath).mode & 0o077;
            if (mode) add("env-perms", "warn", ".env is readable by other users", `chmod 600 ${ctx.envPath}`);
        } catch { /* ignore */ }
    } else add("env-file", "warn", `No .env at ${ctx.envPath}`, "Run `jarvis setup` to create one.");

    // Master key
    const mk = effective(ctx, "JARVIS_MASTER_KEY");
    if (!mk) add("master-key", "fail", "JARVIS_MASTER_KEY is not set: no client can connect", "Run `jarvis config set JARVIS_MASTER_KEY --generate`.");
    else if (mk === PLACEHOLDER_MASTER_KEY) add("master-key", "fail", "JARVIS_MASTER_KEY is the public placeholder; the server refuses it", "Run `jarvis config set JARVIS_MASTER_KEY --generate`.");
    else if (mk.length < 32) add("master-key", "warn", "JARVIS_MASTER_KEY is shorter than 32 characters", "Run `jarvis config set JARVIS_MASTER_KEY --generate`.");
    else add("master-key", "ok", "Master key is set");

    // Value validation for everything in .env that we know
    const bad: string[] = [];
    for (const [k, v] of Object.entries(readEnvFile(ctx.envPath))) {
        const spec = specFor(k);
        if (!spec || k === "JARVIS_MASTER_KEY") continue;
        const err = validateEnvValue(spec, v);
        if (err) bad.push(`${k}: ${err}`);
    }
    add("env-values", bad.length ? "fail" : "ok", bad.length ? `Invalid values: ${bad.join("; ")}` : "All known .env values validate", bad.length ? "Fix with `jarvis config set <KEY> <value>`." : undefined);
    const unknown = Object.keys(readEnvFile(ctx.envPath)).filter(k => !specFor(k) && !ENV_SPECS.some(s => s.key === k));
    if (unknown.length) add("env-unknown", "warn", `Unrecognised .env keys (typo?): ${unknown.join(", ")}`, "Check spelling against `jarvis config list`.");

    // Feature groups that must be complete
    const group = (id: string, label: string, keys: string[], active: boolean) => {
        if (!active) return;
        const missing = keys.filter(k => !effective(ctx, k));
        add(id, missing.length ? "warn" : "ok", missing.length ? `${label}: missing ${missing.join(", ")}` : `${label} configured`, missing.length ? `Run \`jarvis config edit\` and fill in ${missing.join(", ")}.` : undefined);
    };
    group("google", "Google OAuth", ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"], !!(effective(ctx, "GOOGLE_CLIENT_ID") || effective(ctx, "GOOGLE_CLIENT_SECRET")));
    group("smtp", "Email (SMTP)", ["SMTP_HOST", "SMTP_FROM"], !!effective(ctx, "SMTP_HOST"));
    if (/^(1|true)$/i.test(effective(ctx, "TTS_ENABLED") ?? "")) {
        const bin = effective(ctx, "TTS_PIPER_BIN");
        if (bin && !existsSync(bin)) add("tts", "fail", `TTS_PIPER_BIN does not exist: ${bin}`, "Fix the path or install Piper.");
        else add("tts", bin ? "ok" : "warn", bin ? "Piper binary found" : "TTS enabled; relying on `piper` being on PATH", bin ? undefined : "Set TTS_PIPER_BIN if Piper isn't on PATH.");
    }

    // Data dir + database
    const dd = dataDir(ctx.env);
    try {
        const probe = existsSync(dd) ? dd : dirname(dd);
        accessSync(probe, constants.W_OK);
        add("data-dir", "ok", `Data directory ${dd} is writable`);
    } catch { add("data-dir", "fail", `Data directory ${dd} is not writable`, "Fix permissions or set JARVIS_DATA_DIR."); }
    try {
        const s = getStats();
        add("database", s.schemaVersion === s.latestSchemaVersion ? "ok" : "warn", `SQLite ok (${s.dbPath}, schema ${s.schemaVersion}/${s.latestSchemaVersion}, ${s.memories.total} memories, ${s.conversations.conversations} conversations)`);
    } catch (e: any) { add("database", "fail", `Database error: ${e.message}`, "Check JARVIS_DB_PATH / JARVIS_DATA_DIR permissions; restore from <data dir>/backups if corrupt."); }
    finally { closeDb(); }

    // Config + providers
    let cfg: ReturnType<typeof getConfig> | undefined;
    try {
        const loaded = loadConfig({ path: ctx.configPath, env: ctx.env });
        cfg = loaded.config;
        add("config", "ok", loaded.source === "file" ? `${ctx.configPath} is valid` : "No jarvis.config.json; using the AI_* env fallback", loaded.source === "env" ? "Run `jarvis providers add` to create a multi-provider config." : undefined);
    } catch (e: any) { add("config", "fail", e.message, "Fix the file or restore a backup from <data dir>/backups."); }

    if (cfg) {
        for (const p of cfg.providers) {
            if (!p.enabled) { add(`provider:${p.id}`, "skip", `${p.id} is disabled`); continue; }
            if (p.apiKeyEnv && p.authMode !== "none" && !effective(ctx, p.apiKeyEnv)) {
                add(`provider:${p.id}`, "fail", `${p.id}: ${p.apiKeyEnv} is not set`, `Run \`jarvis providers edit ${p.id} --api-key-stdin\`.`);
                continue;
            }
            if (opts.offline) { add(`provider:${p.id}`, "skip", `${p.id}: connection test skipped (--offline)`); continue; }
            try {
                const r = await testProvider(p.id, adminOpts(ctx));
                add(`provider:${p.id}`, r.ok ? "ok" : "fail", r.ok ? `${p.id}: reachable in ${r.latencyMs} ms${r.detail ? ` (${r.detail})` : ""}` : `${p.id}: ${r.error}`, r.ok ? undefined : "Check the base URL, key and that the server is running (`jarvis providers test`).");
            } catch (e: any) { add(`provider:${p.id}`, "fail", `${p.id}: ${e.message}`); }
        }
        if (cfg.models.length === 0) add("models", "warn", "No models are configured, so the app has nothing to choose from", "Run `jarvis models discover` to list what your providers offer, then `jarvis models add <provider/model>` and `jarvis models roles --fast <ref>`.");
        const refs = new Set(cfg.models.map(m => m.ref));
        const missing = Object.entries(cfg.roles).filter(([, r]) => r && !refs.has(r)).map(([role, r]) => `${role} → ${r}`);
        add("roles", missing.length ? "warn" : "ok", missing.length ? `Roles pointing at unregistered models: ${missing.join(", ")}` : `Roles: fast=${cfg.roles.fast}, deep=${cfg.roles.deep}${cfg.roles.embedding ? `, embedding=${cfg.roles.embedding}` : ""}`, missing.length ? "Run `jarvis models discover` or `jarvis models add <ref>`." : undefined);
        if (!cfg.roles.embedding) add("embedding", "warn", "No embedding role: memory search falls back to keywords", "`jarvis models roles --embedding <ref>`");
        else {
            try {
                const pending = pendingEmbeddings(registryEmbedder(new ProviderRegistry(cfg, ctx.env)));
                add("embedding", pending ? "warn" : "ok", pending ? `${pending} memories have no vector for ${cfg.roles.embedding} and are recalled by keyword only` : `Embedding role ${cfg.roles.embedding}: all memories embedded`, pending ? "Run `jarvis data reembed`." : undefined);
            } catch (e: any) { add("embedding", "warn", `Could not check embeddings: ${e.message}`); }
            finally { closeDb(); }
        }
    }

    // SearXNG (best effort, network)
    const searx = effective(ctx, "JARVIS_SEARXNG_URL");
    if (searx && !opts.offline) {
        try {
            const f: any = ctx.fetchImpl ?? fetch;
            const res = await f(searx, { method: "GET", headers: {}, signal: AbortSignal.timeout(2500) });
            add("searxng", res.ok ? "ok" : "warn", res.ok ? `SearXNG reachable at ${searx}` : `SearXNG answered HTTP ${res.status}`, res.ok ? undefined : "Check JARVIS_SEARXNG_URL.");
        } catch { add("searxng", "warn", `SearXNG not reachable at ${searx}; web_search won't work`, "Start SearXNG or set JARVIS_SEARXNG_URL."); }
    }
    return checks;
}

export async function doctorCommand(ctx: Ctx): Promise<number> {
    const checks = await runDoctor(ctx, { offline: flagBool(ctx.args, "offline") });
    const fails = checks.filter(c => c.status === "fail").length;
    const warns = checks.filter(c => c.status === "warn").length;
    emit(ctx, { ok: fails === 0, failures: fails, warnings: warns, checks }, () =>
        checks.map(c => `${ICON[c.status]} ${c.message}${c.fix ? `\n    fix: ${c.fix}` : ""}`).join("\n") + `\n\n${fails} problem(s), ${warns} warning(s).`);
    return fails ? 1 : 0;
}
