import type { ImageRef } from "../types/ai";
import { isValidRef } from "./store";

export function encodeImageRefs(images: ImageRef[] | undefined): string | null {
    if (!images || images.length === 0) return null;
    return JSON.stringify(images.map(i => ({ ref: i.ref, name: i.name, mime: i.mime })));
}

export function decodeImageRefs(raw: string | null | undefined): ImageRef[] {
    if (!raw) return [];
    if (isValidRef(raw)) return [{ ref: raw, name: "image", mime: "image/png" }];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter((i): i is ImageRef => !!i && isValidRef(i.ref) && typeof i.name === "string" && typeof i.mime === "string")
            .map(i => ({ ref: i.ref, name: i.name, mime: i.mime }));
    } catch {
        return [];
    }
}
