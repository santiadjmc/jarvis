import type { LadderSettings } from "./settings";
import type { AlertRow } from "./types";

export type RungId = "fcm" | "telegram" | "echo" | "sms" | "call";

export interface Rung {
    id: RungId;
    at: number;
}

export interface RungResult {
    result: string;
    error?: string;
}

export interface RungHandler {
    id: RungId;
    available(): boolean;
    send(alert: AlertRow): Promise<RungResult> | RungResult;
}

export function ladderPlan(ladder: LadderSettings): Rung[] {
    const rungs: Rung[] = [
        { id: "fcm", at: ladder.fcmAfterMs },
        { id: "telegram", at: ladder.telegramAfterMs },
        { id: "echo", at: ladder.echoAfterMs },
        { id: "sms", at: ladder.smsAfterMs },
        { id: "call", at: ladder.callAfterMs },
    ];
    return rungs.map((r, i) => ({ r, i })).sort((a, b) => a.r.at - b.r.at || a.i - b.i).map(x => x.r);
}
