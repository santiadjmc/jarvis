import { copyFileSync, existsSync, mkdirSync, readdirSync, chmodSync, unlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { defaultEnvPath, readEnvFile, removeEnvKey, upsertEnvKey } from "../backend/config/envFile";
import { configPath as resolveConfigPath, dataDir } from "../backend/config/jarvisConfig";
import type { AdminOptions } from "../backend/config/admin";
import type { FetchLike } from "../backend/ai/providers/types";
import type { Prompter } from "./ui";
import type { ParsedArgs } from "./args";

export interface Ctx {
    envPath: string;
    configPath: string;
    env: NodeJS.ProcessEnv;
    json: boolean;
    yes: boolean;
    args: ParsedArgs;
    /** Present only when interactive prompting is allowed (TTY and not --json/--yes without need). */
    ui?: Prompter;
    fetchImpl?: FetchLike;
    readStdin?: () => Promise<string>;
    stdout: (s: string) => void;
    stderr: (s: string) => void;
    /** Set when a change needs a server restart to take effect. */
    restartNeeded: boolean;
    /** Backups taken so far (for the summary). */
    backups: string[];
    /** Files already backed up during the current command, so one command = one backup set. */
    backedUp?: boolean;
}

export function adminOpts(ctx: Ctx): AdminOptions {
    return { configPath: ctx.configPath, envPath: ctx.envPath, env: ctx.env, fetchImpl: ctx.fetchImpl };
}

export function backupsDir(ctx: Ctx): string {
    return join(dataDir(ctx.env), "backups");
}

const KEEP = 25;

/** Copies .env and the config file (when present) into <data dir>/backups with a timestamp. Returns the new paths. */
export function backupConfigFiles(ctx: Ctx): string[] {
    const dir = backupsDir(ctx);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const made: string[] = [];
    for (const src of [ctx.envPath, ctx.configPath]) {
        if (!existsSync(src)) continue;
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        let dest = join(dir, `${basename(src)}.${stamp}.bak`);
        for (let n = 1; existsSync(dest); n++) dest = join(dir, `${basename(src)}.${stamp}-${n}.bak`);
        copyFileSync(src, dest);
        try { chmodSync(dest, 0o600); } catch { /* best effort */ }
        made.push(dest);
        prune(dir, basename(src));
    }
    ctx.backups.push(...made);
    return made;
}

function prune(dir: string, base: string): void {
    try {
        const files = readdirSync(dir).filter(f => f.startsWith(`${base}.`) && f.endsWith(".bak")).sort();
        for (const f of files.slice(0, Math.max(0, files.length - KEEP))) unlinkSync(join(dir, f));
    } catch { /* best effort */ }
}

function maybeBackup(ctx: Ctx): void {
    if (ctx.args.flags["no-backup"] === true || ctx.backedUp) return;
    backupConfigFiles(ctx);
    ctx.backedUp = true;
}

/** Back up, then run a config/env mutation. Marks the server restart as needed. */
export function applyChange<T>(ctx: Ctx, fn: () => T): T {
    maybeBackup(ctx);
    const r = fn();
    ctx.restartNeeded = true;
    return r;
}

export function setEnvValue(ctx: Ctx, key: string, value: string): void {
    applyChange(ctx, () => { upsertEnvKey(key, value, ctx.envPath); ctx.env[key] = value; });
}

export function unsetEnvValue(ctx: Ctx, key: string): boolean {
    return applyChange(ctx, () => { const r = removeEnvKey(key, ctx.envPath); delete ctx.env[key]; return r; });
}

export type Source = ".env" | "environment" | "default" | "unset";

export function envSource(ctx: Ctx, key: string, hasDefault: boolean): { value: string | undefined; source: Source } {
    const file = readEnvFile(ctx.envPath);
    if (key in file && file[key] !== "") return { value: file[key], source: ".env" };
    const live = ctx.env[key];
    if (live !== undefined && live !== "") return { value: live, source: "environment" };
    return { value: undefined, source: hasDefault ? "default" : "unset" };
}

export function makeCtx(args: ParsedArgs, base: Partial<Ctx> = {}): Ctx {
    const env = base.env ?? process.env;
    const envPath = (args.flags.env as string | undefined) ?? base.envPath ?? (env.JARVIS_ENV_PATH?.trim() || defaultEnvPath());
    return {
        envPath,
        configPath: (args.flags.config as string | undefined) ?? base.configPath ?? resolveConfigPath(env),
        env,
        json: args.flags.json === true,
        yes: args.flags.yes === true,
        args,
        ui: base.ui,
        fetchImpl: base.fetchImpl,
        readStdin: base.readStdin,
        stdout: base.stdout ?? (s => process.stdout.write(s)),
        stderr: base.stderr ?? (s => process.stderr.write(s)),
        restartNeeded: false,
        backups: [],
    };
}

export function emit(ctx: Ctx, data: unknown, human: () => string): void {
    ctx.stdout((ctx.json ? JSON.stringify(data, null, 2) : human()) + "\n");
}

export function restartNotice(ctx: Ctx): string {
    return "Restart the Jarvis server for this to take effect (it doesn't hot-reload configuration): `npm start` / restart your service.";
}
