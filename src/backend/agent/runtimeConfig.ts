import Log from "../Log";
import { repos } from "../db/repositories";

const KV_KEY = "runtime.autoApprove";

let autoApproveOverride: boolean | null = null;

function envDefault(): boolean {
    return ["1", "true", "yes"].includes((process.env.JARVIS_AUTO_APPROVE || "").toLowerCase());
}

function stored(): boolean | null {
    try {
        const value = repos().kv.get<unknown>(KV_KEY);
        return typeof value === "boolean" ? value : null;
    } catch (err: any) {
        Log.warn("Reading the autoApprove setting failed", { error: err.message });
        return null;
    }
}

export function isAutoApproveEnabled(): boolean {
    return stored() ?? autoApproveOverride ?? envDefault();
}

export function setAutoApprove(value: boolean): void {
    autoApproveOverride = value;
    try {
        repos().kv.set(KV_KEY, value);
    } catch (err: any) {
        Log.warn("Persisting the autoApprove setting failed", { error: err.message });
    }
}
