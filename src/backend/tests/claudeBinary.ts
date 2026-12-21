import { execFileSync } from "node:child_process";

function findClaude(): string | undefined {
    const candidate = process.env.CLAUDE_REAL_BINARY?.trim();
    if (candidate) return candidate;
    try {
        return execFileSync(process.platform === "win32" ? "where" : "which", ["claude"], { encoding: "utf8" }).split(/\r?\n/)[0].trim() || undefined;
    } catch {
        return undefined;
    }
}

export const realClaude = process.platform === "win32" ? undefined : findClaude();
