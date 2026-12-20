import type { ImagePart, ImageRef } from "../types/ai";
import { attachmentLimits } from "./limits";
import { readAttachment } from "./store";

export interface ImageContext {
    vision: boolean;
    live: Set<number>;
    parts: Map<string, ImagePart>;
}

interface WithImages {
    images?: ImageRef[];
}

export function liveImageIndexes(messages: WithImages[], limit = attachmentLimits().imageTurns): Set<number> {
    const live = new Set<number>();
    for (let i = messages.length - 1; i >= 0 && live.size < limit; i--) {
        if (messages[i].images?.length) live.add(i);
    }
    return live;
}

export async function loadImageContext(messages: WithImages[], vision: boolean, maxImageBytes = Infinity): Promise<ImageContext> {
    const context: ImageContext = { vision, live: liveImageIndexes(messages), parts: new Map() };
    if (!vision) return context;
    for (const index of context.live) {
        for (const image of messages[index].images ?? []) {
            if (context.parts.has(image.ref)) continue;
            const stored = await readAttachment(image.ref);
            if (stored && stored.meta.size <= maxImageBytes) context.parts.set(image.ref, { mime: stored.meta.mime, data: stored.data.toString("base64") });
        }
    }
    return context;
}
