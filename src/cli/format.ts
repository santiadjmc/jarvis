/** Plain (colour-free, so it survives piping) table + helpers. */
export function table(headers: string[], rows: Array<Array<string | number | boolean | null | undefined>>): string {
    const cells = rows.map(r => r.map(c => (c === null || c === undefined ? "" : String(c))));
    const widths = headers.map((h, i) => Math.max(h.length, ...cells.map(r => (r[i] ?? "").length)));
    const line = (r: string[]) => r.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
    return [line(headers), line(widths.map(w => "-".repeat(w))), ...cells.map(line)].join("\n");
}

export function bytes(n: number | null): string {
    if (n === null) return "n/a";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
    return `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

export function truncate(s: string, n: number): string {
    const one = s.replace(/\s+/g, " ").trim();
    return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

export function when(ms: number | undefined): string {
    return ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 16) : "";
}
