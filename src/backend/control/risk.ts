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
    pc_screenshot: "R1",
    pc_lock_screen: "R2",
    pc_exec: "R2",
    pc_processes: "R0",
    pc_system_info: "R0",
    pc_services: "R0",
    pc_files: "R0",
    pc_clipboard: "R1",
};

const ACTION_OVERRIDES: Record<string, Record<string, RiskTier>> = {
    pc_media: { list: "R0", status: "R0" },
    pc_volume: { get: "R0" },
    pc_windows: { list: "R0", active: "R0", close: "R2" },
    pc_clipboard: { status: "R0", read: "R0", write: "R1", clear: "R1" },
    pc_files: { list: "R0", stat: "R0", read: "R0", search: "R0", history: "R0", write: "R2", mkdir: "R2", move: "R2", copy: "R2", delete: "R2", undo: "R2" },
    pc_processes: { list: "R0", inspect: "R0", kill: "R2" },
    pc_services: { list: "R0", status: "R0", journal: "R0", start: "R2", stop: "R2", restart: "R2", enable: "R3", disable: "R3" },
};

const READ_ONLY_PROGRAMS = new Set(["ls", "pwd", "df", "du", "whoami", "uname", "uptime", "free", "date", "hostname", "id", "lsblk", "nproc"]);
const SHELL_SYNTAX = /[;&|<>$`(){}*?~!\\"'\n#]/;
const CRITICAL_COMMAND = [
    /\b(sudo|pkexec|doas|su|run0)\b/,
    /\brm\s+(-\w*[rf]|--recursive|--force)/,
    /\b(mkfs|wipefs|fdisk|parted|shred|crontab)\b/,
    /\bdd\s+[^|;]*\b(if|of)=/,
    /\b(shutdown|reboot|poweroff|halt)\b/,
    /\b(chmod|chown)\s+(-\w*R|--recursive)/,
    /\b(pacman|paru|yay|apt|apt-get|dnf|zypper|pip|npm)\s+(-\w+\s+)*(install|remove|uninstall|upgrade|-S|-R|-U)\b/,
    /\|\s*(ba|z)?sh\b/,
    /\bsystemctl\s+(--user\s+)?(enable|disable|mask)\b/,
];

function commandText(params: Record<string, unknown>): string {
    if (typeof params.command === "string") return params.command;
    if (Array.isArray(params.argv)) return params.argv.filter(a => typeof a === "string").join(" ");
    return "";
}

export function isProtectedPath(value: unknown): boolean {
    if (typeof value !== "string") return false;
    const path = value.replace(/\\/g, "/");
    const segments = path.split("/").filter(Boolean);
    if (segments.some(s => s === ".ssh" || s === ".gnupg" || s === "keyrings" || s === "kwalletd" || s === ".password-store")) return true;
    if (/(^|\/)\.(config\/(google-chrome|chromium|vivaldi|BraveSoftware|microsoft-edge|opera|gh|rclone|kwalletrc)|mozilla|librewolf|aws|kube|netrc|git-credentials|claude)(\/|$)/.test(path.replace(/^~/, "").replace(/^\/home\/[^/]+/, "")) ) return true;
    return /^\/(etc\/(shadow|gshadow|sudoers|ssh)|root|opt\/jarvis|var\/lib\/jarvis)(\/|$)/.test(path);
}

function escalate(name: string, params: Record<string, unknown>, base: RiskTier): RiskTier {
    switch (name) {
        case "pc_exec": {
            const text = commandText(params);
            if (CRITICAL_COMMAND.some(rx => rx.test(text))) return "R3";
            if (params.shell !== true && !Array.isArray(params.argv) && typeof params.command === "string") {
                const first = text.trim().split(/\s+/)[0] ?? "";
                if (READ_ONLY_PROGRAMS.has(first) && !SHELL_SYNTAX.test(text) && params.env === undefined) return "R0";
            }
            return base;
        }
        case "pc_files":
            if (isProtectedPath(params.path) || isProtectedPath(params.to)) return "R3";
            if (params.action === "write" && params.overwrite === true) return "R3";
            return base;
        case "pc_screenshot":
            if (params.allowSensitive === true) return "R3";
            if (params.redact === false) return maxRisk(base, "R2");
            return base;
        case "pc_processes":
        case "pc_services":
            return params.force === true && base !== "R0" ? "R3" : base;
        default:
            return base;
    }
}

export function riskOf(spec: Pick<ToolSpec, "name" | "requiresApproval" | "alwaysAsk" | "risk">, params: Record<string, unknown> = {}): RiskTier {
    if (spec.alwaysAsk) return "R3";
    const action = typeof params.action === "string" ? params.action : undefined;
    const override = action ? ACTION_OVERRIDES[spec.name]?.[action] : undefined;
    const base = override ?? spec.risk ?? BASE[spec.name] ?? (spec.requiresApproval ? "R2" : "R1");
    return escalate(spec.name, params, base);
}

export function scopeCovers(scopes: string[], capability: string | undefined): boolean {
    if (!capability) return false;
    return scopes.some(scope => scope === "*" || scope === capability || (scope.endsWith(":*") && capability.startsWith(scope.slice(0, -1))));
}
