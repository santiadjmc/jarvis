import { parseArgs } from "node:util";

/** Every flag any command understands; commands pick what they need. */
export const OPTIONS = {
    json: { type: "boolean" }, yes: { type: "boolean", short: "y" }, help: { type: "boolean", short: "h" },
    force: { type: "boolean" }, offline: { type: "boolean" }, generate: { type: "boolean" }, enabled: { type: "boolean" }, disabled: { type: "boolean" },
    "dry-run": { type: "boolean" }, "no-backup": { type: "boolean" }, "show-secrets": { type: "boolean" }, "api-key-stdin": { type: "boolean" },
    "no-key": { type: "boolean" }, "no-models": { type: "boolean" }, all: { type: "boolean" }, pinned: { type: "boolean" }, "include-messages": { type: "boolean" },
    "can-spawn": { type: "boolean" }, "auto-approve": { type: "boolean" }, auto: { type: "boolean" }, tool: { type: "string" }, "no-spawn": { type: "boolean" }, "prompt-stdin": { type: "boolean" },
    name: { type: "string" }, description: { type: "string" }, fallback: { type: "string" }, prompt: { type: "string" }, "prompt-file": { type: "string" },
    allow: { type: "string" }, deny: { type: "string" }, "max-steps": { type: "string" }, temperature: { type: "string" }, "timeout-ms": { type: "string" },
    clear: { type: "string" }, status: { type: "string" }, agent: { type: "string" }, file: { type: "string" },
    "max-concurrent": { type: "string" }, "queue-max": { type: "string" }, "max-depth": { type: "string" },
    env: { type: "string" }, config: { type: "string" },
    id: { type: "string" }, type: { type: "string" }, "base-url": { type: "string" }, "auth-mode": { type: "string" }, flavor: { type: "string" },
    binary: { type: "string" }, "default-model": { type: "string" }, "extra-args": { type: "string" }, "builtin-tools": { type: "string" }, "pass-env": { type: "string" }, "idle-timeout": { type: "string" }, "fallback-model": { type: "string" },
    "api-key": { type: "string" }, "api-key-from-env": { type: "string" }, "api-key-env": { type: "string" }, timeout: { type: "string" },
    provider: { type: "string" }, alias: { type: "string" }, role: { type: "string" }, model: { type: "string" }, context: { type: "string" }, capabilities: { type: "string" },
    fast: { type: "string" }, deep: { type: "string" }, embedding: { type: "string" }, subagent: { type: "string" }, "voice-fast": { type: "string" },
    batch: { type: "string" }, "delay-ms": { type: "string" }, out: { type: "string" }, limit: { type: "string" }, offset: { type: "string" }, confirm: { type: "string" },
    command: { type: "string" }, args: { type: "string" }, url: { type: "string" }, cwd: { type: "string" }, "set-env": { type: "string" },
    "data-dir": { type: "string" }, host: { type: "string" }, port: { type: "string" }, origins: { type: "string" },
    interval: { type: "string" }, urgency: { type: "string" }, "max-urgency": { type: "string" }, cooldown: { type: "string" }, expires: { type: "string" },
    spec: { type: "string" }, rules: { type: "string" }, metric: { type: "string" }, path: { type: "string" }, warn: { type: "string" }, crit: { type: "string" },
    senders: { type: "string" }, repos: { type: "string" }, lead: { type: "string" }, critical: { type: "boolean" }, "one-shot": { type: "boolean" }, action: { type: "string" },
    scopes: { type: "string" }, risk: { type: "string" }, device: { type: "string" }, minutes: { type: "string" }, time: { type: "string" }, summary: { type: "string" }, enable: { type: "boolean" }, disable: { type: "boolean" }, send: { type: "boolean" }, kind: { type: "string" }, params: { type: "string" }, watcher: { type: "string" },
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
