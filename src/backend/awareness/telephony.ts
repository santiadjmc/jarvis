import type { AlertRow } from "./types";

export interface TelephonyResult {
    ok: boolean;
    acked?: boolean;
    error?: string;
}

export interface TelephonyProvider {
    readonly name: string;
    sendSms(alert: AlertRow): Promise<TelephonyResult>;
    placeCall(alert: AlertRow): Promise<TelephonyResult>;
}

export class FakeTelephony implements TelephonyProvider {
    readonly name = "fake";
    readonly sms: string[] = [];
    readonly calls: string[] = [];

    async sendSms(alert: AlertRow): Promise<TelephonyResult> {
        this.sms.push(alert.id);
        return { ok: true };
    }

    async placeCall(alert: AlertRow): Promise<TelephonyResult> {
        this.calls.push(alert.id);
        return { ok: true };
    }
}
