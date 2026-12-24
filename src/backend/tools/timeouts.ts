export const APPROVAL_TIMEOUT_MS = 60_000;
export const APPROVAL_SLACK_MS = 5_000;
export const DEVICE_TOOL_TIMEOUT_MS = 90_000;

export function deviceWaitMs(approvalRequired: boolean): number {
    return approvalRequired ? APPROVAL_TIMEOUT_MS + APPROVAL_SLACK_MS + DEVICE_TOOL_TIMEOUT_MS : DEVICE_TOOL_TIMEOUT_MS;
}

export const NO_RESPONSE_ERROR = "Device did not respond in time";
export const NO_APPROVAL_ERROR = "The request was waiting for owner approval on the device and nobody approved it in time";
