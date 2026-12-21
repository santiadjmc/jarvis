import { open, realpath } from "fs/promises";
import { homedir, tmpdir } from "os";
import nodePath from "path";
import { osOf } from "./platform";
import { inFullAutonomy } from "../agent/autonomy";

/**
 * Guards the approval-free file tools (read_file, list_dir, search_files,
 * grep_files). Anything the model reads can be steered by prompt injection, so
 * reads are confined to allowed roots and never touch credential stores.
 *
 * Roots: JARVIS_FS_ROOTS (comma-separated absolute paths), default
 * $HOME, the working directory, the OS temp dir, /var/log, /etc, /opt and
 * /mnt (these tools only read). Use "/" to allow the whole filesystem; the
 * deny-list below still applies.
 */

const DENIED_DIR_NAMES = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".password-store", ".gcloud", "keychains"]);
const DENIED_FILE_NAMES = new Set([
    ".netrc", ".npmrc", ".pypirc", ".git-credentials", ".pgpass", ".my.cnf",
    "credentials", "credentials.json", "google_tokens.json",
]);
const ALLOWED_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template"]);
const DENIED_EXTENSIONS = [".pem", ".p12", ".pfx", ".keystore", ".jks"];
/** `.key` is also Keynote and plenty of other formats: only these names, or PEM private-key content, are refused. */
const KNOWN_KEY_FILE = /^(?:(?:server|client|private|privkey|tls|ssl|ca|host|localhost|domain|cert|account|default)(?:[._-][\w.-]*)?|.*[._-](?:private|priv|secret))\.key$/;
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const DENIED_PREFIXES = [
    "/proc", "/sys", "/dev", "/root/.ssh", "/var/run/secrets", "/run/secrets",
    // Secrets under /etc (the rest of /etc is readable by default).
    "/etc/shadow", "/etc/shadow-", "/etc/gshadow", "/etc/gshadow-", "/etc/sudoers", "/etc/sudoers.d",
    "/etc/ssh", "/etc/ssl/private", "/etc/pki/tls/private", "/etc/letsencrypt", "/etc/wireguard",
    "/etc/NetworkManager/system-connections", "/etc/ipsec.secrets", "/etc/ipsec.d/private",
    "/etc/krb5.keytab", "/etc/security/opasswd", "/etc/ppp/chap-secrets", "/etc/ppp/pap-secrets",
    "/etc/openvpn", "/etc/docker/key.json", "/etc/rancher", "/etc/kubernetes/pki", "/etc/cups/ssl",
];
const POSIX_SYSTEM_ROOTS = ["/var/log", "/etc", "/opt", "/mnt"];
const MAC_SYSTEM_ROOTS = ["/var/log", "/private/var/log", "/etc", "/private/etc", "/opt", "/Volumes"];
const MAC_DENIED_PREFIXES = ["/Library/Keychains", "/System/Library/Keychains"];

function pathApi(): typeof nodePath.posix {
    return osOf() === "win32" ? nodePath.win32 : nodePath.posix;
}

function windowsDeniedPrefixes(): string[] {
    const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const programData = process.env.ProgramData || "C:\\ProgramData";
    const home = homedir();
    return [
        nodePath.win32.join(sysRoot, "System32", "config"),
        nodePath.win32.join(programData, "Microsoft", "Crypto"),
        ...["Credentials", "Protect", "Vault", "SystemCertificates"].map(d => nodePath.win32.join(home, "AppData", "Roaming", "Microsoft", d)),
        ...["Credentials", "Vault"].map(d => nodePath.win32.join(home, "AppData", "Local", "Microsoft", d)),
    ];
}

export function systemDeniedPrefixes(): string[] {
    switch (osOf()) {
        case "win32": return windowsDeniedPrefixes();
        case "darwin": {
            const mirrored = DENIED_PREFIXES.filter(p => p.startsWith("/etc") || p.startsWith("/var")).map(p => `/private${p}`);
            return [...DENIED_PREFIXES, ...mirrored, ...MAC_DENIED_PREFIXES, nodePath.posix.join(homedir(), "Library", "Keychains")];
        }
        default: return DENIED_PREFIXES;
    }
}

function defaultSystemRoots(): string[] {
    switch (osOf()) {
        case "win32": return [];
        case "darwin": return MAC_SYSTEM_ROOTS;
        default: return POSIX_SYSTEM_ROOTS;
    }
}

function dataDir(): string {
    return process.env.JARVIS_DATA_DIR || pathApi().join(homedir(), ".local", "share", "jarvis");
}

function within(target: string, root: string): boolean {
    const p = pathApi();
    const fold = (v: string) => (osOf() === "win32" ? v.toLowerCase() : v);
    const t = fold(target);
    const r = fold(root);
    if (r === p.sep || (osOf() === "win32" && /^[a-z]:\\?$/.test(r) && t.startsWith(r.slice(0, 2)))) return true;
    return t === r || t.startsWith(r.endsWith(p.sep) ? r : r + p.sep);
}

export function allowedRoots(): string[] {
    const raw = (process.env.JARVIS_FS_ROOTS || "").split(",").map(s => s.trim()).filter(Boolean);
    const roots = raw.length > 0 ? raw : [homedir(), process.cwd(), tmpdir(), ...defaultSystemRoots()];
    return roots.map(r => pathApi().resolve(r));
}

/** Returns a reason string when the (already resolved, real) path is denied. */
export function deniedReason(path: string): string | null {
    for (const prefix of [...systemDeniedPrefixes(), pathApi().resolve(dataDir())]) {
        if (within(path, prefix)) return `access to ${prefix} is not allowed`;
    }
    const parts = path.split(pathApi().sep);
    for (const part of parts) {
        if (DENIED_DIR_NAMES.has(part.toLowerCase())) return `access to ${part} directories is not allowed`;
    }
    const name = pathApi().basename(path).toLowerCase();
    if (DENIED_FILE_NAMES.has(name)) return `${name} may contain credentials`;
    if ((name === ".env" || name.startsWith(".env.")) && !ALLOWED_ENV_TEMPLATES.has(name)) return `${name} may contain secrets`;
    if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(name)) return `${name} looks like a private key`;
    if (DENIED_EXTENSIONS.some(ext => name.endsWith(ext))) return `${name} looks like a key or certificate store`;
    if (KNOWN_KEY_FILE.test(name)) return `${name} looks like a private key`;
    if (!allowedRoots().some(root => within(path, root))) {
        return `path is outside the allowed roots (${allowedRoots().join(", ")}); set JARVIS_FS_ROOTS to change`;
    }
    return null;
}

/**
 * Resolves symlinks (falling back to the lexical path when the target does not
 * exist) and checks the result. Returns the real path, or throws with a reason.
 */
export async function assertReadablePath(path: string): Promise<string> {
    const lexical = pathApi().resolve(path);
    if (inFullAutonomy()) return lexical;
    let real = lexical;
    try {
        real = await realpath(lexical);
    } catch {
        // Nonexistent paths are checked lexically; the caller's fs call will fail anyway.
    }
    const reason = deniedReason(lexical) ?? deniedReason(real) ?? await keyContentReason(real);
    if (reason) throw new Error(`Refusing to read ${lexical}: ${reason}`);
    return real;
}

/** Any other `.key` file is refused only if it actually holds a PEM private key. */
async function keyContentReason(path: string): Promise<string | null> {
    if (!path.toLowerCase().endsWith(".key")) return null;
    let handle;
    try {
        handle = await open(path, "r");
        const buffer = Buffer.alloc(4096);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return PEM_PRIVATE_KEY.test(buffer.subarray(0, bytesRead).toString("latin1")) ? `${pathApi().basename(path)} contains a private key` : null;
    } catch {
        return null; // not a readable file (directory, missing): the caller's fs call decides
    } finally {
        await handle?.close();
    }
}

/** Boolean variant for directory walkers (skip silently). */
export async function isReadablePath(path: string): Promise<boolean> {
    try {
        await assertReadablePath(path);
        return true;
    } catch {
        return false;
    }
}
