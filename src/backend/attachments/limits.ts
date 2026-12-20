const MB = 1024 * 1024;

function positiveInt(name: string, fallback: number): number {
    const parsed = parseInt(process.env[name] || "", 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface AttachmentLimits {
    maxBytes: number;
    maxTotalBytes: number;
    maxTextBytes: number;
    maxUploadBytes: number;
    retentionMs: number;
    imageTurns: number;
}

export function attachmentLimits(): AttachmentLimits {
    return {
        maxBytes: positiveInt("JARVIS_ATTACHMENT_MAX_BYTES", 5 * MB),
        maxTotalBytes: positiveInt("JARVIS_ATTACHMENT_MAX_TOTAL_BYTES", 15 * MB),
        maxTextBytes: positiveInt("JARVIS_ATTACHMENT_MAX_TEXT_BYTES", 256 * 1024),
        maxUploadBytes: positiveInt("JARVIS_ATTACHMENT_MAX_UPLOAD_BYTES", 20 * MB),
        retentionMs: positiveInt("JARVIS_ATTACHMENT_RETENTION_HOURS", 24) * 3600 * 1000,
        imageTurns: positiveInt("JARVIS_IMAGE_CONTEXT_TURNS", 2),
    };
}

export function wsMaxPayloadBytes(): number {
    const { maxTotalBytes } = attachmentLimits();
    return Math.max(4 * MB, Math.ceil(maxTotalBytes * 4 / 3) + MB);
}

export function formatBytes(bytes: number): string {
    if (bytes >= MB) return `${(bytes / MB).toFixed(bytes % MB === 0 ? 0 : 1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
}

export function providerImageLimit(providerType: string): number {
    if (providerType === "anthropic") return 5 * MB;
    if (providerType === "openai") return 20 * MB;
    return attachmentLimits().maxUploadBytes;
}
