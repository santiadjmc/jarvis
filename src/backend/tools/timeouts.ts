export const APPROVAL_TIMEOUT_MS = 60_000;
export const APPROVAL_SLACK_MS = 5_000;
export const DEVICE_TOOL_TIMEOUT_MS = 90_000;

export const NOTIFY_WAIT_SLACK_MS = 15_000;
export const NOTIFY_MAX_WAIT_SECONDS = 120;

export function deviceWaitMs(approvalRequired: boolean, extraMs = 0): number {
    const base = Math.max(DEVICE_TOOL_TIMEOUT_MS, extraMs);
    return approvalRequired ? APPROVAL_TIMEOUT_MS + APPROVAL_SLACK_MS + base : base;
}

export function notifyExtraWaitMs(tool: string, params: Record<string, unknown> | undefined): number {
    if (tool !== "pc_notify" || !params) return 0;
    const actions = params.actions;
    if (!Array.isArray(actions) || actions.length === 0) return 0;
    const raw = typeof params.waitSeconds === "number" ? params.waitSeconds : Number(params.waitSeconds);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    const seconds = Math.min(raw, NOTIFY_MAX_WAIT_SECONDS);
    return Math.round(seconds * 1000) + NOTIFY_WAIT_SLACK_MS;
}

export const NO_RESPONSE_ERROR = "Device did not respond in time";
export const NO_APPROVAL_ERROR = "The request was waiting for owner approval on the device and nobody approved it in time";
