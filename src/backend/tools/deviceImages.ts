import type { ImagePart, ImageRef } from "../types/ai";
import { attachmentLimits } from "../attachments/limits";
import { sniffImage } from "../attachments/mime";
import { readAttachment, saveAttachment } from "../attachments/store";
import type { ToolResult } from "./types";

const SCREEN_TOOLS = new Set(["pc_screenshot", "pc_windows"]);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function isScreenTool(name: string): boolean {
    return SCREEN_TOOLS.has(name);
}

export interface ExtractedImages {
    result: ToolResult;
    images: ImageRef[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function markUntrusted(result: ToolResult): ToolResult {
    if (!result.success || !isRecord(result.data)) return result;
    return { ...result, data: { ...result.data, untrusted: true } };
}

export async function extractDeviceImages(name: string, result: ToolResult): Promise<ExtractedImages> {
    if (!isScreenTool(name)) return { result, images: [] };
    const marked = markUntrusted(result);
    if (!marked.success || !isRecord(marked.data)) return { result: marked, images: [] };
    const { image, ...rest } = marked.data;
    if (image === undefined) return { result: marked, images: [] };
    const fail = (error: string): ExtractedImages => ({ result: { ...marked, success: false, data: null, error }, images: [] });
    if (!isRecord(image) || typeof image.data !== "string" || !BASE64.test(image.data)) return fail("The screenshot came back in an unreadable form.");
    const bytes = Buffer.from(image.data, "base64");
    const mime = sniffImage(bytes);
    if (!mime) return fail("The screenshot is not a PNG, JPEG, WebP or GIF image.");
    const { maxBytes } = attachmentLimits();
    if (bytes.length > maxBytes) return fail(`The screenshot is ${bytes.length} bytes, above the ${maxBytes} byte limit. Ask for a smaller longEdge or a region.`);
    const extension = mime === "image/png" ? "png" : mime === "image/jpeg" ? "jpg" : mime.slice(6);
    const stored = await saveAttachment(bytes, { name: `screenshot-${Date.now()}.${extension}`, mime });
    return {
        result: { ...marked, data: { ...rest, image: { ref: stored.ref, mime, bytes: bytes.length } } },
        images: [{ ref: stored.ref, name: stored.name, mime }],
    };
}

export async function loadImageParts(images: ImageRef[] | undefined): Promise<ImagePart[]> {
    const parts: ImagePart[] = [];
    for (const image of images ?? []) {
        const stored = await readAttachment(image.ref);
        if (stored) parts.push({ mime: stored.meta.mime, data: stored.data.toString("base64") });
    }
    return parts;
}
