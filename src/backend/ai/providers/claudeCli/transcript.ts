import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_SEGMENT = 200;

export function projectSegment(cwd: string): string {
    let real = cwd;
    try { real = realpathSync(cwd); } catch { real = cwd; }
    return real.replace(/[^a-zA-Z0-9]/g, "-");
}

export function transcriptPath(configDir: string | undefined, cwd: string, sessionId: string): string | undefined {
    const segment = projectSegment(cwd);
    if (segment.length > MAX_SEGMENT) return undefined;
    return join(configDir?.trim() || join(homedir(), ".claude"), "projects", segment, `${sessionId}.jsonl`);
}

export function transcriptExists(configDir: string | undefined, cwd: string, sessionId: string): boolean {
    const file = transcriptPath(configDir, cwd, sessionId);
    return file === undefined ? true : existsSync(file);
}
