export const MIN_CLAUDE_VERSION = "2.1.299";

export function parseVersion(text: string): number[] | undefined {
    const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function versionAtLeast(found: string, minimum: string = MIN_CLAUDE_VERSION): boolean {
    const a = parseVersion(found);
    const b = parseVersion(minimum);
    if (!a || !b) return false;
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] > b[i];
    }
    return true;
}
