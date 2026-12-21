export const MAX_FILES = 8;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_TEXT_BYTES = 256 * 1024;

export type AttachmentKind = "image" | "text";

export type AttachmentIssueCode =
  "ATTACHMENT_TOO_LARGE" | "ATTACHMENT_UNSUPPORTED" | "TOO_MANY_ATTACHMENTS" | "MODEL_NO_VISION";

export interface AttachmentIssue {
  code: AttachmentIssueCode;
  message: string;
}

export const IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

const TEXT_APPLICATION_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/x-sh",
  "application/sql",
  "application/x-ndjson",
  "application/csv",
]);

const TEXT_EXTENSIONS = new Set(
  (
    "txt md markdown csv tsv json jsonl yaml yml toml ini cfg conf xml html htm css scss less js mjs cjs jsx ts tsx " +
    "vue svelte py rb go rs java kt kts c h cc cpp hpp cs php sh bash zsh fish ps1 bat sql swift dart lua r pl scala " +
    "clj ex exs erl hs ml log diff patch gradle tf proto graphql gql dockerfile makefile"
  ).split(" "),
);

export function normalizeMime(mime: string): string {
  return mime.split(";")[0].trim().toLowerCase();
}

function extensionOf(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "").toLowerCase();
  if (base === "dockerfile" || base === "makefile") return base;
  const dot = base.lastIndexOf(".");
  return dot === -1 ? "" : base.slice(dot + 1);
}

export function classifyFile(mime: string, name: string): AttachmentKind | null {
  const type = normalizeMime(mime);
  if ((IMAGE_MIMES as readonly string[]).includes(type)) return "image";
  if (type.startsWith("image/")) return null;
  if (type.startsWith("text/") || TEXT_APPLICATION_MIMES.has(type)) return "text";
  if (type === "" || type === "application/octet-stream" || type.startsWith("application/x-")) {
    return TEXT_EXTENSIONS.has(extensionOf(name)) ? "text" : null;
  }
  return null;
}

export function sniffImage(bytes: Uint8Array): (typeof IMAGE_MIMES)[number] | null {
  const startsWith = (...values: number[]) =>
    values.every((value, index) => bytes[index] === value);
  const ascii = (from: number, text: string) =>
    [...text].every((char, index) => bytes[from + index] === char.charCodeAt(0));
  if (bytes.length >= 8 && startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "image/png";
  }
  if (bytes.length >= 3 && startsWith(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (bytes.length >= 6 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) return "image/gif";
  if (bytes.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return null;
}

export function looksBinary(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, 8192);
  for (let index = 0; index < end; index += 1) if (bytes[index] === 0) return true;
  return false;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface FileFacts {
  name: string;
  type: string;
  size: number;
}

export type Precheck = { ok: true; kind: AttachmentKind } | { ok: false; issue: AttachmentIssue };

export function precheckFile(file: FileFacts, existing: number): Precheck {
  if (existing >= MAX_FILES) {
    return {
      ok: false,
      issue: {
        code: "TOO_MANY_ATTACHMENTS",
        message: `A message can carry up to ${MAX_FILES} attachments.`,
      },
    };
  }
  const kind = classifyFile(file.type, file.name);
  if (!kind) {
    return {
      ok: false,
      issue: {
        code: "ATTACHMENT_UNSUPPORTED",
        message: `"${file.name}" cannot be attached. Use a PNG, JPEG, WebP or GIF image, or a text file such as plain text, JSON, Markdown, CSV or source code.`,
      },
    };
  }
  if (file.size === 0) {
    return {
      ok: false,
      issue: { code: "ATTACHMENT_UNSUPPORTED", message: `"${file.name}" is empty.` },
    };
  }
  if (file.size > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      issue: {
        code: "ATTACHMENT_TOO_LARGE",
        message: `"${file.name}" is ${formatBytes(file.size)}, over the ${formatBytes(MAX_UPLOAD_BYTES)} upload limit.`,
      },
    };
  }
  if (kind === "text" && file.size > MAX_TEXT_BYTES) {
    return {
      ok: false,
      issue: {
        code: "ATTACHMENT_TOO_LARGE",
        message: `"${file.name}" is ${formatBytes(file.size)}, over the ${formatBytes(MAX_TEXT_BYTES)} limit for text files.`,
      },
    };
  }
  return { ok: true, kind };
}

export type ContentCheck = { ok: true; mime: string } | { ok: false; issue: AttachmentIssue };

export function inspectBytes(kind: AttachmentKind, name: string, bytes: Uint8Array): ContentCheck {
  if (kind === "image") {
    const mime = sniffImage(bytes);
    if (!mime) {
      return {
        ok: false,
        issue: {
          code: "ATTACHMENT_UNSUPPORTED",
          message: `"${name}" is not a valid PNG, JPEG, WebP or GIF image.`,
        },
      };
    }
    return { ok: true, mime };
  }
  if (looksBinary(bytes)) {
    return {
      ok: false,
      issue: {
        code: "ATTACHMENT_UNSUPPORTED",
        message: `"${name}" looks like a binary file; only images and text files can be attached.`,
      },
    };
  }
  return { ok: true, mime: "text/plain" };
}

export function lacksVision(capabilities: readonly string[] | undefined): boolean {
  return capabilities !== undefined && capabilities.length > 0 && !capabilities.includes("vision");
}

export function visionIssue(modelName: string): AttachmentIssue {
  return {
    code: "MODEL_NO_VISION",
    message: `${modelName} cannot read images. Pick another model or remove the images.`,
  };
}
