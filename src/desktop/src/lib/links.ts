const ALLOWED = new Set(["http:", "https:", "mailto:"]);

export function safeUrl(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw.trim());
    return ALLOWED.has(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}
