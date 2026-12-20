export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

const TEXT_APPLICATION_MIMES = new Set([
    "application/json", "application/xml", "application/javascript", "application/x-javascript",
    "application/typescript", "application/x-yaml", "application/yaml", "application/toml",
    "application/x-sh", "application/sql", "application/x-ndjson", "application/csv",
]);

const TEXT_EXTENSIONS = new Set([
    "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "html", "htm",
    "css", "scss", "less", "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte", "py", "rb", "go", "rs", "java", "kt",
    "kts", "c", "h", "cc", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "fish", "ps1", "bat", "sql", "swift", "dart",
    "lua", "r", "pl", "scala", "clj", "ex", "exs", "erl", "hs", "ml", "log", "diff", "patch", "gradle", "tf", "proto",
    "graphql", "gql", "dockerfile", "makefile",
]);

export type AttachmentKind = "image" | "text";

export function normalizeMime(mime: string): string {
    return mime.split(";")[0].trim().toLowerCase();
}

function extensionOf(name: string): string {
    const base = name.split(/[\\/]/).pop() || "";
    const lower = base.toLowerCase();
    if (lower === "dockerfile" || lower === "makefile") return lower;
    const dot = lower.lastIndexOf(".");
    return dot === -1 ? "" : lower.slice(dot + 1);
}

export function classifyAttachment(mime: string, name: string): AttachmentKind | null {
    const type = normalizeMime(mime);
    if ((IMAGE_MIMES as readonly string[]).includes(type)) return "image";
    if (type.startsWith("image/")) return null;
    if (type.startsWith("text/") || TEXT_APPLICATION_MIMES.has(type)) return "text";
    if (type === "" || type === "application/octet-stream" || type.startsWith("application/x-")) {
        return TEXT_EXTENSIONS.has(extensionOf(name)) ? "text" : null;
    }
    return null;
}

export function sniffImage(buf: Buffer): (typeof IMAGE_MIMES)[number] | null {
    if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
    if (buf.length >= 6 && (buf.subarray(0, 6).toString("latin1") === "GIF87a" || buf.subarray(0, 6).toString("latin1") === "GIF89a")) return "image/gif";
    if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
    return null;
}

export function looksBinary(buf: Buffer): boolean {
    const end = Math.min(buf.length, 8192);
    for (let i = 0; i < end; i++) if (buf[i] === 0) return true;
    return false;
}

export function safeName(name: string): string {
    const base = (name.split(/[\\/]/).pop() || "").replace(/[\u0000-\u001f\u007f"<>|?*]/g, "").trim();
    return (base || "attachment").slice(0, 255);
}
