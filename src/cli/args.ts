import { parseArgs } from "node:util";

/** Every flag any command understands; commands pick what they need. */
export const OPTIONS = {
    json: { type: "boolean" }, yes: { type: "boolean", short: "y" }, help: { type: "boolean", short: "h" },
    force: { type: "boolean" }, offline: { type: "boolean" }, generate: { type: "boolean" }, enabled: { type: "boolean" }, disabled: { type: "boolean" },
    "no-backup": { type: "boolean" }, "show-secrets": { type: "boolean" }, "api-key-stdin": { type: "boolean" }, experimental: { type: "boolean" },
    "no-key": { type: "boolean" }, "no-models": { type: "boolean" }, all: { type: "boolean" }, pinned: { type: "boolean" }, "include-messages": { type: "boolean" },
    env: { type: "string" }, config: { type: "string" },
    id: { type: "string" }, type: { type: "string" }, "base-url": { type: "string" }, "auth-mode": { type: "string" }, flavor: { type: "string" },
    "api-key": { type: "string" }, "api-key-from-env": { type: "string" }, "api-key-env": { type: "string" }, timeout: { type: "string" },
    provider: { type: "string" }, alias: { type: "string" }, role: { type: "string" }, model: { type: "string" }, context: { type: "string" }, capabilities: { type: "string" },
    fast: { type: "string" }, deep: { type: "string" }, embedding: { type: "string" }, subagent: { type: "string" },
    out: { type: "string" }, limit: { type: "string" }, offset: { type: "string" }, confirm: { type: "string" },
    "data-dir": { type: "string" }, host: { type: "string" }, port: { type: "string" }, origins: { type: "string" },
} as const;

export interface ParsedArgs {
    positionals: string[];
    flags: Record<string, string | boolean | undefined>;
}

export class UsageError extends Error {
    constructor(message: string) { super(message); this.name = "UsageError"; }
}

export function parseCli(argv: string[]): ParsedArgs {
    try {
        const { values, positionals } = parseArgs({ args: argv, options: OPTIONS as any, allowPositionals: true, strict: true });
        return { positionals, flags: values as ParsedArgs["flags"] };
    } catch (err: any) {
        throw new UsageError(String(err.message || err));
    }
}

export function flagStr(a: ParsedArgs, name: string): string | undefined {
    const v = a.flags[name];
    return typeof v === "string" ? v : undefined;
}

export function flagBool(a: ParsedArgs, name: string): boolean {
    return a.flags[name] === true;
}

export function flagInt(a: ParsedArgs, name: string): number | undefined {
    const v = flagStr(a, name);
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v)) throw new UsageError(`--${name} must be a non-negative whole number`);
    return Number(v);
}
