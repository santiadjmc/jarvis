import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync, chmodSync } from "fs";
import { dirname, join } from "path";
import { randomBytes } from "crypto";

/**
 * Minimal, comment-preserving .env editor. Only the lines that belong to the keys being
 * changed are touched; comments, blank lines, ordering and unrelated entries stay as-is.
 */

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LINE_RE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=)(.*)$/;

export function defaultEnvPath(): string {
    return process.env.JARVIS_ENV_PATH?.trim() || join(__dirname, "..", "..", "..", ".env");
}

function formatValue(value: string): string {
    if (value === "") return "";
    if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

function parseValue(raw: string): string {
    const v = raw.trim();
    if (v.startsWith('"')) {
        const end = v.lastIndexOf('"');
        if (end > 0) return v.slice(1, end).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    if (v.startsWith("'")) {
        const end = v.lastIndexOf("'");
        if (end > 0) return v.slice(1, end);
    }
    const hash = v.search(/\s#/);
    return (hash >= 0 ? v.slice(0, hash) : v).trim();
}

function assertKey(key: string): void {
    if (!KEY_RE.test(key)) throw new Error(`Invalid environment variable name: ${JSON.stringify(key)}`);
}

/** Pure: returns new file text with `key` set to `value` (last occurrence updated, appended if absent). */
export function upsertEnvText(text: string, key: string, value: string): string {
    assertKey(key);
    if (/[\r\0]/.test(value)) throw new Error("Environment values must not contain carriage returns or NUL bytes");
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.length ? text.split(/\r?\n/) : [];
    let idx = -1;
    lines.forEach((l, i) => { const m = LINE_RE.exec(l); if (m && m[2] === key) idx = i; });
    const rendered = `${key}=${formatValue(value)}`;
    if (idx >= 0) {
        const m = LINE_RE.exec(lines[idx])!;
        lines[idx] = `${m[1]}${key}${m[3].trim() === "=" ? "=" : m[3]}${formatValue(value)}`;
    } else {
        if (lines.length && lines[lines.length - 1] === "") lines.pop();
        lines.push(rendered, "");
    }
    let out = lines.join(eol);
    if (!out.endsWith(eol)) out += eol;
    return out;
}

/** Pure: removes every assignment of `key`. Comments directly above are kept. */
export function removeEnvText(text: string, key: string): string {
    assertKey(key);
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/).filter(l => { const m = LINE_RE.exec(l); return !(m && m[2] === key); });
    return lines.join(eol);
}

export function parseEnvText(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const l of text.split(/\r?\n/)) {
        const m = LINE_RE.exec(l);
        if (m && !l.trimStart().startsWith("#")) out[m[2]] = parseValue(m[4]);
    }
    return out;
}

function writeAtomic(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, text, { encoding: "utf-8", mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
    renameSync(tmp, path);
}

function readIfExists(path: string): string {
    return existsSync(path) ? readFileSync(path, "utf-8") : "";
}

export function readEnvFile(path = defaultEnvPath()): Record<string, string> {
    return parseEnvText(readIfExists(path));
}

export function upsertEnvKey(key: string, value: string, path = defaultEnvPath()): void {
    writeAtomic(path, upsertEnvText(readIfExists(path), key, value));
}

export function removeEnvKey(key: string, path = defaultEnvPath()): boolean {
    const before = readIfExists(path);
    const after = removeEnvText(before, key);
    if (after === before) return false;
    writeAtomic(path, after);
    return true;
}
