import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { getConfig, removeProviderAndKey, setDefaultProvider, testProvider } from "../../backend/config/admin";
import { loadConfig, configPath as resolveConfigPath } from "../../backend/config/jarvisConfig";
import { readEnvFile } from "../../backend/config/envFile";
import { PLACEHOLDER_MASTER_KEY, validateEnvValue, specFor } from "../envCatalog";
import { adminOpts, applyChange, envSource, restartNotice, setEnvValue, emit, type Ctx } from "../context";
import { flagBool, flagStr, UsageError } from "../args";
import { needUi } from "../common";
import { addProviderFlow } from "./providers";
import { assignRolesInteractive, discoverAndPick, modelsCommand } from "./models";
import { generateMasterKey, promptKeys, setConfigValue } from "./config";
import { runDoctor } from "./doctor";

const defaultDataDir = () => join(homedir(), ".local", "share", "jarvis");

/** Creates .env (from .env.example when it sits next to it) so comments/ordering carry over. */
export function ensureEnvFile(ctx: Ctx): boolean {
    if (existsSync(ctx.envPath)) return false;
    mkdirSync(dirname(ctx.envPath), { recursive: true });
    const example = join(dirname(ctx.envPath), ".env.example");
    if (existsSync(example)) copyFileSync(example, ctx.envPath);
    else setEnvValue(ctx, "PORT", "3000");
    return true;
}

function refreshPaths(ctx: Ctx): void {
    if (!ctx.args.flags.config && !ctx.env.JARVIS_CONFIG_PATH) ctx.configPath = resolveConfigPath(ctx.env);
}

function masterKeyUsable(ctx: Ctx): boolean {
    const k = envSource(ctx, "JARVIS_MASTER_KEY", false).value;
    return !!k && k !== PLACEHOLDER_MASTER_KEY && k.length >= 32;
}

export async function setupCommand(ctx: Ctx): Promise<number> {
    const created = ensureEnvFile(ctx);
    return ctx.ui && !ctx.yes ? wizard(ctx, created) : nonInteractive(ctx);
}

async function nonInteractive(ctx: Ctx): Promise<number> {
    const a = ctx.args;
    const done: string[] = [];
    let generatedKey: string | undefined;
    const set = (key: string, v: string | undefined) => { if (v === undefined) return; setConfigValue(ctx, specFor(key)!, v); done.push(key); };
    set("JARVIS_DATA_DIR", flagStr(a, "data-dir")); refreshPaths(ctx);
    set("HOST", flagStr(a, "host")); set("PORT", flagStr(a, "port")); set("CORS_ORIGINS", flagStr(a, "origins"));
    if (flagBool(a, "generate") || !masterKeyUsable(ctx)) {
        generatedKey = generateMasterKey(ctx.env.API_KEY_PREFIX || "jvs");
        setEnvValue(ctx, "JARVIS_MASTER_KEY", generatedKey); done.push("JARVIS_MASTER_KEY");
    }
    if (flagStr(a, "type")) {
        const p = await addProviderFlow(ctx);
        done.push(`provider:${p.id}`);
        if (!flagBool(a, "no-models") && !flagBool(a, "offline")) {
            await discoverAndPick(ctx, p.id).catch(e => ctx.stderr(`model discovery failed: ${e.message}\n`));
        }
    }
    if (["fast", "deep", "embedding", "subagent"].some(r => flagStr(a, r))) {
        const saved = ctx.args;
        ctx.args = { positionals: ["models", "roles"], flags: saved.flags };
        const json = ctx.json; ctx.json = true; const out = ctx.stdout; ctx.stdout = () => {};
        try { await modelsCommand(ctx); } finally { ctx.json = json; ctx.stdout = out; ctx.args = saved; }
        done.push("roles");
    }
    const checks = await runDoctor(ctx, { offline: true });
    emit(ctx, { configured: done, ...(generatedKey ? { masterKey: generatedKey } : {}), restartNeeded: true, backups: ctx.backups, problems: checks.filter(c => c.status === "fail") },
        () => `Configured: ${done.join(", ") || "nothing to change"}.${generatedKey ? `\nMaster key (shown once, enter it in the app): ${generatedKey}` : ""}\n${restartNotice(ctx)}`);
    return checks.some(c => c.status === "fail" && c.id !== "provider:default") ? 1 : 0;
}

async function wizard(ctx: Ctx, createdEnv: boolean): Promise<number> {
    const ui = needUi(ctx, "setup");
    ui.intro("Jarvis setup");
    ui.info(createdEnv ? `Created ${ctx.envPath}.` : `Using ${ctx.envPath}. Existing values are the defaults; nothing changes unless you change it.`);
    ui.info("Config changes are backed up to <data dir>/backups before every write. Ctrl+C cancels at any time.");

    // 1. Data dir
    const curDir = envSource(ctx, "JARVIS_DATA_DIR", false).value ?? defaultDataDir();
    const dir = (await ui.text({ message: "Data directory (database, config, backups)", initial: curDir })).trim();
    if (dir && dir !== (ctx.env.JARVIS_DATA_DIR ?? "") && !(dir === defaultDataDir() && !ctx.env.JARVIS_DATA_DIR)) { setEnvValue(ctx, "JARVIS_DATA_DIR", dir); refreshPaths(ctx); }

    // 2. Server
    const host = await ui.select<string>({ message: "Who may connect to the server?", initial: envSource(ctx, "HOST", true).value === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0", options: [
        { value: "0.0.0.0", label: "Any device on my network", hint: "needed for the phone app (HOST=0.0.0.0)" },
        { value: "127.0.0.1", label: "This machine only", hint: "HOST=127.0.0.1" } ] });
    setConfigValue(ctx, specFor("HOST")!, host);
    await promptKeys(ctx, ["PORT"]);
    ui.info("TLS: Jarvis serves plain HTTP. For HTTPS, put it behind a reverse proxy (Caddy/nginx) and enable TRUST_PROXY.");
    await promptKeys(ctx, ["TRUST_PROXY", "CORS_ORIGINS"]);

    // 3. Master key
    if (masterKeyUsable(ctx)) {
        if (await ui.confirm({ message: "A master key is already set. Generate a new one? (invalidates the key in your apps)", initial: false })) {
            const k = generateMasterKey(ctx.env.API_KEY_PREFIX || "jvs"); setEnvValue(ctx, "JARVIS_MASTER_KEY", k);
            ui.note(`${k}\n\nShown once. Enter it in the Jarvis app.`, "New master key");
        }
    } else {
        const k = generateMasterKey(ctx.env.API_KEY_PREFIX || "jvs"); setEnvValue(ctx, "JARVIS_MASTER_KEY", k);
        ui.note(`${k}\n\nShown once. Enter it in the Jarvis app as the server key. It is stored in ${ctx.envPath}.`, "Your master key");
    }

    // 4. Provider(s)
    const before = loadConfig({ path: ctx.configPath, env: ctx.env });
    let addedId: string | undefined;
    if (before.source === "env" || await ui.confirm({ message: "Add another AI provider?", initial: false })) {
        for (;;) {
            try {
                const p = await addProviderFlow(ctx);
                addedId = addedId ?? p.id;
                const r = await ui.spinner(`Testing ${p.id}`, () => testProvider(p.id, adminOpts(ctx)));
                r.ok ? ui.success(`${p.id}: reachable (${r.latencyMs} ms${r.modelCount !== undefined ? `, ${r.modelCount} models` : ""}${r.detail ? `, ${r.detail}` : ""})`) : ui.warn(`${p.id}: ${r.error}. It's saved; fix it later with \`jarvis providers edit ${p.id}\`.`);
                if (r.ok) await discoverAndPick(ctx, p.id);
            } catch (e: any) { if (e?.name === "CancelError") throw e; ui.warn(e.message); }
            if (!await ui.confirm({ message: "Add another provider?", initial: false })) break;
        }
    }

    // 5. Roles
    if (addedId && before.source === "env") applyChange(ctx, () => setDefaultProvider(addedId!, adminOpts(ctx)));
    await assignRolesInteractive(ctx);
    const cfg = getConfig(adminOpts(ctx));
    const stale = cfg.providers.find(p => p.id === "default" && before.source === "env");
    if (stale && addedId && !Object.values(cfg.roles).some(r => r?.startsWith("default/"))) {
        if (await ui.confirm({ message: 'Remove the placeholder "default" provider created from your old AI_* env vars?', initial: true })) {
            applyChange(ctx, () => removeProviderAndKey("default", adminOpts(ctx), false));
        }
    }

    // 6. Optional features
    const features = await ui.multiselect<string>({ message: "Optional features to configure now (space to select, enter to skip)", required: false, options: [
        { value: "searxng", label: "Web search (SearXNG URL)" }, { value: "google", label: "Google (Gmail, Calendar, Drive, YouTube OAuth)" },
        { value: "email", label: "Email sending (SMTP)" }, { value: "tts", label: "Text-to-speech (Piper)" },
        { value: "pm", label: "Process manager (auto-restart settings)" }, { value: "tools", label: "Tools & safety (allowlist, auto-approve, file roots)" },
        { value: "redis", label: "Redis cache" }, { value: "context", label: "Context & memory tuning" } ] });
    const groups: Record<string, string[]> = {
        searxng: ["JARVIS_SEARXNG_URL"],
        google: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI", "GOOGLE_REFRESH_TOKEN_DAYS"],
        email: ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASS", "SMTP_FROM"],
        tts: ["TTS_ENABLED", "TTS_VOICE", "TTS_SPEED", "TTS_PIPER_BIN", "TTS_MODEL_DIR"],
        pm: ["PM_MAX_RESTARTS", "PM_RESTART_DELAY", "PM_HANG_TIMEOUT", "PM_WEBHOOK_URL"],
        tools: ["JARVIS_TOOLS", "JARVIS_DEVICE_TOOLS", "JARVIS_AUTO_APPROVE", "JARVIS_FS_ROOTS", "JARVIS_FETCH_ALLOW_PRIVATE", "JARVIS_PROVENANCE_GUARDS"],
        redis: ["REDIS_URL"],
        context: ["JARVIS_NUM_CTX", "JARVIS_COMPACT_THRESHOLD", "JARVIS_MEMORY_AUTOLOAD", "JARVIS_MEMORY_TOP_K"],
    };
    for (const f of features) {
        if (f === "google") ui.info("Create a 'Web application' OAuth client at https://console.cloud.google.com/apis/credentials and set the redirect URI to match GOOGLE_REDIRECT_URI.");
        await promptKeys(ctx, groups[f]);
    }

    // 7. Verify
    const checks = await ui.spinner("Checking the result", () => runDoctor(ctx, { offline: true }));
    const bad = checks.filter(c => c.status === "fail" || c.status === "warn");
    ui.note(bad.length ? bad.map(c => `${c.status === "fail" ? "✖" : "!"} ${c.message}${c.fix ? `\n    ${c.fix}` : ""}`).join("\n") : "Everything looks good.", "Doctor");
    ui.outro(`Done. ${restartNotice(ctx)} Start with \`npm start\`; re-run any time with \`npm run jarvis\`.`);
    return 0;
}

export { validateEnvValue, readEnvFile, UsageError };
