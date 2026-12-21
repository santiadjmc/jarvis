import { AsyncLocalStorage } from "node:async_hooks";
import Log from "../Log";
import { repos } from "../db/repositories";

export const AUTONOMY_LEVELS = ["ask", "on", "full"] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

const LEVEL_KEY = "runtime.autonomy";
const LEGACY_KEY = "runtime.autoApprove";

let override: AutonomyLevel | null = null;
let lastSeen: AutonomyLevel | null = null;

export function parseAutonomy(value: unknown): AutonomyLevel | undefined {
    if (typeof value !== "string") return undefined;
    const v = value.trim().toLowerCase();
    if (v === "off") return "ask";
    return (AUTONOMY_LEVELS as readonly string[]).includes(v) ? v as AutonomyLevel : undefined;
}

function envDefault(): AutonomyLevel {
    return ["1", "true", "yes"].includes((process.env.JARVIS_AUTO_APPROVE || "").toLowerCase()) ? "on" : "ask";
}

function stored(): AutonomyLevel | null {
    try {
        const level = parseAutonomy(repos().kv.get<unknown>(LEVEL_KEY));
        if (level) return level;
        const legacy = repos().kv.get<unknown>(LEGACY_KEY);
        return typeof legacy === "boolean" ? (legacy ? "on" : "ask") : null;
    } catch (err: any) {
        Log.warn("Reading the autonomy setting failed", { error: err.message });
        return null;
    }
}

export function getAutonomy(): AutonomyLevel {
    return stored() ?? override ?? envDefault();
}

export function setAutonomy(level: AutonomyLevel, source = "unknown"): AutonomyLevel {
    const previous = getAutonomy();
    override = level;
    lastSeen = level;
    try {
        repos().kv.set(LEVEL_KEY, level);
        repos().kv.set(LEGACY_KEY, level !== "ask");
    } catch (err: any) {
        Log.warn("Persisting the autonomy setting failed", { error: err.message });
    }
    if (previous !== level) Log.warn("Autonomy level changed", { from: previous, to: level, by: source });
    return level;
}

export function isAutoApproveEnabled(): boolean {
    return getAutonomy() !== "ask";
}

export function setAutoApprove(value: boolean, source = "unknown"): AutonomyLevel {
    if (!value) return setAutonomy("ask", source);
    return setAutonomy(getAutonomy() === "full" ? "full" : "on", source);
}

const scope = new AsyncLocalStorage<AutonomyLevel>();

export function withToolAutonomy<T>(level: AutonomyLevel | undefined, fn: () => T): T {
    return level ? scope.run(level, fn) : fn();
}

export function toolAutonomy(): AutonomyLevel | undefined {
    return scope.getStore();
}

export function inFullAutonomy(): boolean {
    return scope.getStore() === "full";
}

export function watchAutonomy(onChange: (level: AutonomyLevel) => void, intervalMs = 1500): () => void {
    lastSeen = getAutonomy();
    const timer = setInterval(() => {
        const now = getAutonomy();
        if (now !== lastSeen) {
            lastSeen = now;
            onChange(now);
        }
    }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
}
