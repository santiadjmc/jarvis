export interface NotificationChoice {
    deviceId: string;
    ref: string;
    event: "invoked" | "closed";
    action: string | null;
    reason: number | null;
    title: string;
    at: number;
}

const KEEP = 50;
const choices: NotificationChoice[] = [];

export function recordNotificationChoice(entry: Omit<NotificationChoice, "at">, now = Date.now()): NotificationChoice {
    const stored: NotificationChoice = { ...entry, at: now };
    choices.push(stored);
    while (choices.length > KEEP) choices.shift();
    return stored;
}

export function recentNotificationChoices(deviceId?: string, ref?: string): NotificationChoice[] {
    return choices.filter(c => (!deviceId || c.deviceId === deviceId) && (!ref || c.ref === ref)).reverse();
}

export function clearNotificationChoices(): void {
    choices.length = 0;
}
