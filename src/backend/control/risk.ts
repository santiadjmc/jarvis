import type { ToolSpec } from "../tools/types";

export const RISK_TIERS = ["R0", "R1", "R2", "R3"] as const;
export type RiskTier = (typeof RISK_TIERS)[number];

export function parseRisk(value: unknown): RiskTier | undefined {
    if (typeof value !== "string") return undefined;
    const v = value.trim().toUpperCase();
    return (RISK_TIERS as readonly string[]).includes(v) ? v as RiskTier : undefined;
}

export function riskRank(tier: RiskTier): number {
    return RISK_TIERS.indexOf(tier);
}

export function maxRisk(a: RiskTier, b: RiskTier): RiskTier {
    return riskRank(a) >= riskRank(b) ? a : b;
}

const BASE: Record<string, RiskTier> = {
    device_get_time: "R0",
    device_get_info: "R0",
    device_get_battery: "R0",
    device_list_installed_apps: "R0",
    device_accessibility_status: "R0",
    device_get_location: "R0",
    device_read_screen: "R0",
    device_get_clipboard: "R0",
    device_list_contacts: "R0",
    device_vibrate: "R1",
    device_show_notification: "R1",
    device_open_url: "R1",
    device_launch_app: "R1",
    device_play_music: "R1",
    device_navigate: "R1",
    device_set_clipboard: "R1",
    device_tap: "R1",
    device_swipe: "R1",
    device_type_text: "R2",
    device_call_number: "R2",
    device_send_sms: "R2",
    device_send_whatsapp_message: "R2",
    device_run_command: "R2",
    pc_media: "R1",
    pc_volume: "R1",
    pc_launch: "R1",
    pc_notify: "R1",
    pc_windows: "R1",
    pc_lock_screen: "R2",
};

const ACTION_OVERRIDES: Record<string, Record<string, RiskTier>> = {
    pc_media: { list: "R0", status: "R0" },
    pc_volume: { get: "R0" },
    pc_windows: { list: "R0", close: "R2" },
};

export function riskOf(spec: Pick<ToolSpec, "name" | "requiresApproval" | "alwaysAsk" | "risk">, params: Record<string, unknown> = {}): RiskTier {
    if (spec.alwaysAsk) return "R3";
    const action = typeof params.action === "string" ? params.action : undefined;
    const override = action ? ACTION_OVERRIDES[spec.name]?.[action] : undefined;
    if (override) return override;
    return spec.risk ?? BASE[spec.name] ?? (spec.requiresApproval ? "R2" : "R1");
}

export function scopeCovers(scopes: string[], capability: string | undefined): boolean {
    if (!capability) return false;
    return scopes.some(scope => scope === "*" || scope === capability || (scope.endsWith(":*") && capability.startsWith(scope.slice(0, -1))));
}
