import { ProviderError } from "../types";

const NOT_LOGGED_IN = /not logged in|please run \/login|\/login|oauth token (?:has )?expired|invalid authentication|authentication[_ ]error|invalid api key|credit balance is too low/i;
const USAGE_LIMIT = /usage limit|limit reached|hit your (?:\w+ )?limit|out of (?:extra )?usage|5-hour limit|weekly limit|quota/i;
const RATE_LIMIT = /rate[_ -]?limit|too many requests|\b429\b|overloaded|\b529\b/i;
const SESSION_LOST = /no conversation found|session .*not found|could not find session/i;

export interface LimitInfo {
    status?: string;
    resetsAt?: number;
    type?: string;
}

export function formatReset(resetAtMs: number): string {
    return new Date(resetAtMs).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}

function epochFrom(text: string): number | undefined {
    const m = text.match(/\|\s*(\d{9,13})\b/);
    if (!m) return undefined;
    const n = Number(m[1]);
    return n < 1e12 ? n * 1000 : n;
}

function resetPhrase(text: string): string | undefined {
    const m = text.match(/resets?\s+(?:at\s+)?([^.\n|]+)/i);
    return m ? m[1].trim() : undefined;
}

export function classifyFailure(text: string, limit?: LimitInfo): ProviderError | undefined {
    const body = text.trim();
    if (SESSION_LOST.test(body)) return new ProviderError("The Claude CLI session for this conversation no longer exists.", "session_lost");
    if (NOT_LOGGED_IN.test(body) && !USAGE_LIMIT.test(body)) {
        return new ProviderError("Claude CLI is not logged in. Run `claude auth login` as the user that runs Jarvis, then try again.", "not_logged_in");
    }
    const rejected = limit?.status === "rejected";
    if (USAGE_LIMIT.test(body) || rejected || RATE_LIMIT.test(body)) {
        const kind = RATE_LIMIT.test(body) && !USAGE_LIMIT.test(body) && !rejected ? "rate_limit" : "usage_limit";
        const resetAt = (limit?.resetsAt ? limit.resetsAt * 1000 : undefined) ?? epochFrom(body);
        const head = kind === "usage_limit" ? "Claude usage limit reached." : "Claude is rate limited right now.";
        const phrase = resetAt ? `at ${formatReset(resetAt)}` : resetPhrase(body);
        return new ProviderError(`${head}${phrase ? ` It resets ${phrase}.` : " Try again later."}`, kind, resetAt);
    }
    return undefined;
}

export function binaryMissing(binary: string): ProviderError {
    return new ProviderError(`The Claude CLI was not found (tried "${binary}"). Install Claude Code or set binaryPath on this provider.`, "binary_missing");
}
