import type { AlertRow } from "./types";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

const ENDPOINT = "https://api-v2.voicemonkey.io/announcement";

export interface EchoConfig {
    token: string;
    device: string;
}

export function echoConfig(env: NodeJS.ProcessEnv = process.env): EchoConfig | null {
    const token = env.JARVIS_VOICEMONKEY_TOKEN?.trim();
    if (!token) return null;
    return { token, device: env.JARVIS_VOICEMONKEY_DEVICE?.trim() || "echo" };
}

export class EchoAnnouncer {
    constructor(private readonly config: EchoConfig | null, private readonly fetchImpl: FetchFn = (input, init) => fetch(input, init)) {}

    configured(): boolean {
        return this.config !== null;
    }

    async announce(alert: AlertRow): Promise<{ ok: boolean; error?: string }> {
        if (!this.config) return { ok: false, error: "not configured" };
        const text = (alert.spoken ?? alert.title).slice(0, 300);
        const url = `${ENDPOINT}?${new URLSearchParams({ token: this.config.token, device: this.config.device, text }).toString()}`;
        try {
            const res = await this.fetchImpl(url, { method: "GET" });
            return res.ok ? { ok: true } : { ok: false, error: `HTTP ${res.status}` };
        } catch (err: any) {
            return { ok: false, error: String(err?.message ?? err).slice(0, 200) };
        }
    }
}
