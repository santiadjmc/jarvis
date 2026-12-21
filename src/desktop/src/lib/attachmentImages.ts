import { sniffImage } from "./attachments";
import type { NativeBridge } from "./bridge";

const MAX_CACHED = 64;

export interface ImageLoader {
  load(ref: string, mimeHint?: string): Promise<string>;
  clear(): void;
}

export function createImageLoader(bridge: NativeBridge): ImageLoader {
  const cache = new Map<string, Promise<string>>();

  const evict = () => {
    while (cache.size > MAX_CACHED) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) return;
      const url = cache.get(oldest);
      cache.delete(oldest);
      url?.then((value) => URL.revokeObjectURL(value)).catch(() => undefined);
    }
  };

  return {
    load(ref, mimeHint) {
      const known = cache.get(ref);
      if (known) {
        cache.delete(ref);
        cache.set(ref, known);
        return known;
      }
      const pending = bridge.fetchAttachment(ref).then((bytes) => {
        const mime = sniffImage(bytes) ?? (mimeHint?.startsWith("image/") ? mimeHint : "image/png");
        const copy = new Uint8Array(bytes);
        return URL.createObjectURL(new Blob([copy], { type: mime }));
      });
      pending.catch(() => {
        if (cache.get(ref) === pending) cache.delete(ref);
      });
      cache.set(ref, pending);
      evict();
      return pending;
    },
    clear() {
      for (const url of cache.values())
        url.then((value) => URL.revokeObjectURL(value)).catch(() => undefined);
      cache.clear();
    },
  };
}
