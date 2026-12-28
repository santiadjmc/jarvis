import { createSign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import Log from "../Log";
import type { AlertRow } from "./types";

export const FCM_CHANNEL_ID = "jarvis_alerts_critical";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
const TOKEN_SKEW_MS = 60_000;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface ServiceAccount {
    project_id: string;
    client_email: string;
    private_key: string;
    token_uri?: string;
}

export type FcmSendResult = "sent" | "invalid_token" | "failed";

export function credentialsPath(env: NodeJS.ProcessEnv = process.env, configured?: string): string | null {
    const fromEnv = env.JARVIS_FCM_CREDENTIALS?.trim();
    if (fromEnv) return fromEnv;
    return configured?.trim() ? configured.trim() : null;
}

export function readServiceAccount(path: string): ServiceAccount {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<ServiceAccount>;
    if (!raw.project_id || !raw.client_email || !raw.private_key) throw new Error("service account JSON is missing project_id, client_email or private_key");
    return { project_id: raw.project_id, client_email: raw.client_email, private_key: raw.private_key, token_uri: raw.token_uri };
}

export function fcmPayload(alert: AlertRow, token: string): Record<string, unknown> {
    return {
        message: {
            token,
            data: {
                type: "alert",
                alertId: alert.id,
                ackToken: alert.ackToken ?? "",
                channelId: FCM_CHANNEL_ID,
                urgency: String(alert.urgency),
                critical: alert.breakQuiet ? "1" : "0",
                title: alert.title.slice(0, 120),
                createdAt: String(alert.createdAt),
            },
            android: { priority: "HIGH", ttl: "600s" },
        },
    };
}

function b64url(input: Buffer | string): string {
    return Buffer.from(input).toString("base64url");
}

export function signJwt(account: ServiceAccount, nowMs: number): string {
    const iat = Math.floor(nowMs / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({ iss: account.client_email, scope: FCM_SCOPE, aud: account.token_uri ?? DEFAULT_TOKEN_URI, iat, exp: iat + 3600 }));
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claims}`);
    return `${header}.${claims}.${signer.sign(account.private_key).toString("base64url")}`;
}

export interface FcmOptions {
    path: string | null;
    fetchImpl?: FetchFn;
    now?: () => number;
}

export class FcmSender {
    private account: ServiceAccount | null = null;
    private accessToken: { value: string; expiresAt: number } | null = null;
    private readonly fetchImpl: FetchFn;
    private readonly now: () => number;
    readonly reason: string | null = null;

    constructor(private readonly opts: FcmOptions) {
        this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
        this.now = opts.now ?? Date.now;
        let reason: string | null = null;
        if (!opts.path) {
            reason = "JARVIS_FCM_CREDENTIALS is not set";
        } else {
            try {
                this.account = readServiceAccount(opts.path);
                if ((statSync(opts.path).mode & 0o077) !== 0) Log.warn("FCM service account file is readable by other users; chmod 600 it", { path: opts.path });
            } catch (err: any) {
                reason = `cannot read the service account (${err?.code ?? err?.message ?? "error"})`;
            }
        }
        this.reason = reason;
    }

    configured(): boolean {
        return this.account !== null;
    }

    logStartup(): void {
        if (this.configured()) Log.info("FCM critical push enabled", { project: this.account!.project_id });
        else Log.info(`FCM critical push rung skipped: ${this.reason}`);
    }

    private async token(): Promise<string> {
        const now = this.now();
        if (this.accessToken && this.accessToken.expiresAt - TOKEN_SKEW_MS > now) return this.accessToken.value;
        const account = this.account!;
        const body = new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: signJwt(account, now) });
        const res = await this.fetchImpl(account.token_uri ?? DEFAULT_TOKEN_URI, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
        if (!res.ok) throw new Error(`token request failed (HTTP ${res.status})`);
        const json = (await res.json()) as { access_token?: string; expires_in?: number };
        if (!json.access_token) throw new Error("token response had no access_token");
        this.accessToken = { value: json.access_token, expiresAt: now + (json.expires_in ?? 3600) * 1000 };
        return json.access_token;
    }

    async send(alert: AlertRow, deviceToken: string): Promise<{ result: FcmSendResult; error?: string }> {
        if (!this.account) return { result: "failed", error: "not configured" };
        try {
            const bearer = await this.token();
            const res = await this.fetchImpl(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.account.project_id)}/messages:send`, {
                method: "POST",
                headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
                body: JSON.stringify(fcmPayload(alert, deviceToken)),
            });
            if (res.ok) return { result: "sent" };
            if (res.status === 401) this.accessToken = null;
            const text = await res.text().catch(() => "");
            if (res.status === 404 || /UNREGISTERED|not a valid FCM registration token/i.test(text)) return { result: "invalid_token", error: `HTTP ${res.status}` };
            return { result: "failed", error: `HTTP ${res.status}` };
        } catch (err: any) {
            return { result: "failed", error: String(err?.message ?? err).slice(0, 200) };
        }
    }
}
