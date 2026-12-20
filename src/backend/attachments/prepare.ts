import type { Attachment } from "../../shared/protocol";
import type { ImageRef } from "../types/ai";
import { attachmentLimits, formatBytes } from "./limits";
import { classifyAttachment, looksBinary, normalizeMime, safeName, sniffImage } from "./mime";
import { getAttachmentMeta, isValidRef, readAttachment, saveAttachment } from "./store";

export type AttachmentErrorCode = "ATTACHMENT_TOO_LARGE" | "ATTACHMENT_UNSUPPORTED" | "ATTACHMENT_NOT_FOUND";

export class AttachmentError extends Error {
    constructor(readonly code: AttachmentErrorCode, message: string) {
        super(message);
        this.name = "AttachmentError";
    }
}

export interface PreparedImage {
    name: string;
    mime: string;
    ref?: string;
    data?: Buffer;
    size: number;
}

export interface PreparedText {
    name: string;
    text: string;
}

export interface PreparedAttachments {
    images: PreparedImage[];
    texts: PreparedText[];
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function stripDataUrl(data: string): string {
    const match = /^data:[^;,]*;base64,/i.exec(data);
    return match ? data.slice(match[0].length) : data;
}

function decodedSize(base64: string): number {
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    return Math.max(0, Math.floor(base64.length * 3 / 4) - padding);
}

function decodeText(buf: Buffer, name: string): string {
    const { maxTextBytes } = attachmentLimits();
    if (buf.length > maxTextBytes) {
        throw new AttachmentError("ATTACHMENT_TOO_LARGE", `"${name}" is ${formatBytes(buf.length)}, over the ${formatBytes(maxTextBytes)} limit for text files.`);
    }
    if (looksBinary(buf)) {
        throw new AttachmentError("ATTACHMENT_UNSUPPORTED", `"${name}" looks like a binary file; only images and text files can be attached.`);
    }
    return buf.toString("utf-8");
}

function unsupported(name: string, mime: string): AttachmentError {
    return new AttachmentError(
        "ATTACHMENT_UNSUPPORTED",
        `"${name}" (${normalizeMime(mime) || "unknown type"}) cannot be attached. Supported: PNG, JPEG, WebP and GIF images, and text files (plain text, JSON, Markdown, CSV, source code).`,
    );
}

export async function prepareAttachments(list: Attachment[] | undefined): Promise<PreparedAttachments> {
    const out: PreparedAttachments = { images: [], texts: [] };
    if (!list || list.length === 0) return out;
    const limits = attachmentLimits();

    let inlineTotal = 0;
    for (const att of list) {
        if (att.data === undefined) continue;
        const bytes = decodedSize(stripDataUrl(att.data));
        if (bytes > limits.maxBytes) {
            throw new AttachmentError(
                "ATTACHMENT_TOO_LARGE",
                `"${att.name}" is ${formatBytes(bytes)}, over the ${formatBytes(limits.maxBytes)} limit for inline attachments. Upload it with POST /api/attachments and send its ref instead.`,
            );
        }
        inlineTotal += bytes;
    }
    if (inlineTotal > limits.maxTotalBytes) {
        throw new AttachmentError("ATTACHMENT_TOO_LARGE", `Inline attachments total ${formatBytes(inlineTotal)}, over the ${formatBytes(limits.maxTotalBytes)} limit. Upload large files with POST /api/attachments and send refs instead.`);
    }

    for (const att of list) {
        const name = safeName(att.name);
        if (att.data !== undefined) {
            const encoded = stripDataUrl(att.data);
            if (!BASE64.test(encoded)) throw new AttachmentError("ATTACHMENT_UNSUPPORTED", `"${name}" is not valid base64 data.`);
            const kind = classifyAttachment(att.mime, name);
            if (!kind) throw unsupported(name, att.mime);
            const buf = Buffer.from(encoded, "base64");
            if (kind === "image") {
                const sniffed = sniffImage(buf);
                if (!sniffed) throw new AttachmentError("ATTACHMENT_UNSUPPORTED", `"${name}" is not a valid PNG, JPEG, WebP or GIF image.`);
                out.images.push({ name, mime: sniffed, data: buf, size: buf.length });
            } else {
                out.texts.push({ name, text: decodeText(buf, name) });
            }
            continue;
        }

        if (!isValidRef(att.ref)) throw new AttachmentError("ATTACHMENT_NOT_FOUND", `"${name}" refers to an unknown upload.`);
        const meta = await getAttachmentMeta(att.ref);
        if (!meta) throw new AttachmentError("ATTACHMENT_NOT_FOUND", `The upload for "${name}" was not found; it may have expired. Upload it again.`);
        const kind = classifyAttachment(meta.mime, meta.name);
        if (kind === "image") {
            out.images.push({ name: meta.name, mime: meta.mime, ref: meta.ref, size: meta.size });
        } else if (kind === "text") {
            const stored = await readAttachment(att.ref);
            if (!stored) throw new AttachmentError("ATTACHMENT_NOT_FOUND", `The upload for "${name}" was not found; it may have expired. Upload it again.`);
            out.texts.push({ name: meta.name, text: decodeText(stored.data, meta.name) });
        } else {
            throw unsupported(name, meta.mime);
        }
    }
    return out;
}

export async function storePreparedImages(images: PreparedImage[]): Promise<ImageRef[]> {
    const refs: ImageRef[] = [];
    for (const img of images) {
        if (img.ref) {
            refs.push({ ref: img.ref, name: img.name, mime: img.mime });
            continue;
        }
        const stored = await saveAttachment(img.data!, { name: img.name, mime: img.mime });
        refs.push({ ref: stored.ref, name: stored.name, mime: stored.mime });
    }
    return refs;
}

export function renderTextAttachments(texts: PreparedText[]): string {
    return texts
        .map(t => `<attachment name=${JSON.stringify(t.name)}>\n${t.text.replace(/<\/attachment/gi, "<\\/attachment")}\n</attachment>`)
        .join("\n\n");
}
