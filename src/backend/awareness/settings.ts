import { repos } from "../db/repositories";

export type Language = "en" | "es";

export interface QuietHours {
    enabled: boolean;
    start: string;
    end: string;
}

export interface LadderSettings {
    fcmAfterMs: number;
    telegramAfterMs: number;
    echoAfterMs: number;
    smsAfterMs: number;
    callAfterMs: number;
    expireAfterMs: number;
}

export interface DigestSettings {
    enabled: boolean;
    time: string;
    summary: boolean;
}

export interface AutoActRule {
    kind: string;
    tool: string;
    params: Record<string, unknown>;
    watcherId?: string;
}

export interface AutoActSettings {
    enabled: boolean;
    allow: AutoActRule[];
}

export interface TelephonySettings {
    smsEnabled: boolean;
    callEnabled: boolean;
}

export const DEFAULT_CRITICAL_CLASSES = ["service.down", "security.unusual_login", "sensor.smoke", "sensor.leak", "sensor.co"];

export interface AwarenessSettings {
    enabled: boolean;
    language: Language;
    honorific: string;
    quietHours: QuietHours;
    caps: { interruptsPerHour: number; notifiesPerHour: number };
    ladder: LadderSettings;
    criticalClasses: string[];
    digest: DigestSettings;
    autoAct: AutoActSettings;
    telephony: TelephonySettings;
    fcmCredentialsPath?: string;
    notifyTtlMs: number;
    maxWatchers: number;
    presenceTtlMs: number;
}

export const DEFAULT_QUIET: QuietHours = { enabled: true, start: "23:00", end: "07:30" };

const KV_KEY = "awareness.settings";

export function honorificFor(language: Language, env: NodeJS.ProcessEnv = process.env): string {
    const custom = env.JARVIS_USER_TITLE?.trim();
    if (custom && custom.toLowerCase() !== "sir") return custom;
    return language === "es" ? "señor" : "sir";
}

export function parseLanguage(value: unknown): Language {
    const v = typeof value === "string" ? value.trim().toLowerCase().split(/[-_]/)[0] : "";
    return v === "es" ? "es" : "en";
}

export function parseClock(value: string): number | null {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function parseQuietHours(value: string | undefined): QuietHours | null {
    const raw = value?.trim().toLowerCase();
    if (!raw) return null;
    if (raw === "off" || raw === "none") return { ...DEFAULT_QUIET, enabled: false };
    const m = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(raw);
    if (!m || parseClock(m[1]) === null || parseClock(m[2]) === null) return null;
    return { enabled: true, start: m[1].padStart(5, "0"), end: m[2].padStart(5, "0") };
}

function positive(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function parseClasses(value: unknown): string[] {
    if (!Array.isArray(value)) return [...DEFAULT_CRITICAL_CLASSES];
    const out = value.filter((v): v is string => typeof v === "string" && /^[a-z0-9_.:-]{1,64}$/i.test(v.trim())).map(v => v.trim().toLowerCase());
    return [...new Set(out)];
}

function parseDigest(value: unknown): DigestSettings {
    const raw = (value && typeof value === "object" ? value : {}) as Partial<DigestSettings>;
    return {
        enabled: raw.enabled !== false,
        time: typeof raw.time === "string" && parseClock(raw.time) !== null ? raw.time.trim().padStart(5, "0") : "08:00",
        summary: raw.summary === true,
    };
}

function parseAutoAct(value: unknown): AutoActSettings {
    const raw = (value && typeof value === "object" ? value : {}) as Partial<AutoActSettings>;
    const allow = Array.isArray(raw.allow)
        ? raw.allow.filter((r): r is AutoActRule => !!r && typeof r.kind === "string" && typeof r.tool === "string" && !!r.params && typeof r.params === "object" && !Array.isArray(r.params))
        : [];
    return { enabled: raw.enabled === true, allow };
}

export function loadSettings(env: NodeJS.ProcessEnv = process.env, stored?: Record<string, any>): AwarenessSettings {
    let saved = stored;
    if (!saved) {
        try {
            saved = repos().kv.get<Record<string, any>>(KV_KEY) ?? {};
        } catch {
            saved = {};
        }
    }
    const language = parseLanguage(saved.language ?? env.JARVIS_LANGUAGE);
    const quiet = parseQuietHours(env.JARVIS_QUIET_HOURS) ?? DEFAULT_QUIET;
    const savedQuiet = saved.quietHours as Partial<QuietHours> | undefined;
    const quietHours: QuietHours = {
        enabled: typeof savedQuiet?.enabled === "boolean" ? savedQuiet.enabled : quiet.enabled,
        start: savedQuiet?.start && parseClock(savedQuiet.start) !== null ? savedQuiet.start : quiet.start,
        end: savedQuiet?.end && parseClock(savedQuiet.end) !== null ? savedQuiet.end : quiet.end,
    };
    const caps = saved.caps ?? {};
    const ladder = saved.ladder ?? {};
    return {
        enabled: env.JARVIS_AWARENESS === "0" || saved.enabled === false ? false : true,
        language,
        honorific: typeof saved.honorific === "string" && saved.honorific.trim() ? saved.honorific.trim() : honorificFor(language, env),
        quietHours,
        caps: {
            interruptsPerHour: positive(caps.interruptsPerHour, 3),
            notifiesPerHour: positive(caps.notifiesPerHour, 10),
        },
        ladder: {
            fcmAfterMs: positive(ladder.fcmAfterMs, 30_000),
            telegramAfterMs: positive(ladder.telegramAfterMs, 60_000),
            echoAfterMs: positive(ladder.echoAfterMs, 120_000),
            smsAfterMs: positive(ladder.smsAfterMs, 180_000),
            callAfterMs: positive(ladder.callAfterMs, 300_000),
            expireAfterMs: positive(ladder.expireAfterMs, 600_000),
        },
        criticalClasses: parseClasses(saved.criticalClasses),
        digest: parseDigest(saved.digest),
        autoAct: parseAutoAct(saved.autoAct),
        fcmCredentialsPath: typeof saved.fcm?.credentialsPath === "string" && saved.fcm.credentialsPath.trim() ? saved.fcm.credentialsPath.trim() : undefined,
        telephony: {
            smsEnabled: saved.telephony?.smsEnabled === true,
            callEnabled: saved.telephony?.callEnabled === true,
        },
        notifyTtlMs: positive(saved.notifyTtlMs, 30 * 60_000),
        maxWatchers: positive(saved.maxWatchers, 50),
        presenceTtlMs: positive(saved.presenceTtlMs, 150_000),
    };
}

export function saveSettings(patch: Record<string, unknown>): void {
    const current = repos().kv.get<Record<string, unknown>>(KV_KEY) ?? {};
    repos().kv.set(KV_KEY, { ...current, ...patch });
}

export function inQuietHours(now: number, quiet: QuietHours): boolean {
    if (!quiet.enabled) return false;
    const start = parseClock(quiet.start);
    const end = parseClock(quiet.end);
    if (start === null || end === null || start === end) return false;
    const d = new Date(now);
    const minutes = d.getHours() * 60 + d.getMinutes();
    return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

export function quietEnd(now: number, quiet: QuietHours): number {
    const end = parseClock(quiet.end) ?? 0;
    const d = new Date(now);
    d.setHours(Math.floor(end / 60), end % 60, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
}
