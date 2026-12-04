import { type Ctx } from "./context";
import { UsageError, flagBool, flagStr } from "./args";
import type { Prompter } from "./ui";

export function needUi(ctx: Ctx, what: string): Prompter {
    if (!ctx.ui) throw new UsageError(`${what} (run in a terminal for prompts, or pass it as a flag)`);
    return ctx.ui;
}

export async function readAllStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(Buffer.from(c));
    return Buffer.concat(chunks).toString("utf-8");
}

/**
 * Secret from (in order): --api-key-stdin, --api-key-from-env NAME, --api-key (discouraged: shows
 * in shell history), or a masked prompt. Returns undefined when none is available.
 */
export async function readSecret(ctx: Ctx, message: string, opts: { allowEmpty?: boolean } = {}): Promise<string | undefined> {
    const a = ctx.args;
    if (flagBool(a, "api-key-stdin")) {
        const v = (await (ctx.readStdin ?? readAllStdin)()).trim();
        if (!v) throw new UsageError("--api-key-stdin: nothing was read from stdin");
        return v;
    }
    const fromEnv = flagStr(a, "api-key-from-env");
    if (fromEnv) {
        const v = ctx.env[fromEnv]?.trim();
        if (!v) throw new UsageError(`--api-key-from-env: environment variable ${fromEnv} is empty or unset`);
        return v;
    }
    const direct = flagStr(a, "api-key");
    if (direct) {
        ctx.stderr("warning: --api-key is visible in shell history and process lists; prefer --api-key-stdin or --api-key-from-env.\n");
        return direct.trim();
    }
    if (ctx.ui) {
        const v = (await ctx.ui.password({ message, validate: opts.allowEmpty ? undefined : x => (x.trim() ? undefined : "required") })).trim();
        return v || undefined;
    }
    return undefined;
}

export function sub(ctx: Ctx): string | undefined {
    return ctx.args.positionals[1];
}

export function rest(ctx: Ctx): string[] {
    return ctx.args.positionals.slice(2);
}

export function csv(v: string | undefined): string[] {
    return (v ?? "").split(",").map(s => s.trim()).filter(Boolean);
}
