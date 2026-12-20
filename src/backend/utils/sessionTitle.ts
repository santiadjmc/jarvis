const MAX_TITLE = 60;

export function deriveTitle(content: string): string | null {
    const firstLine = content.split(/\r?\n/).find(line => line.trim().length > 0) ?? "";
    const cleaned = firstLine
        .replace(/```/g, " ")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, "")
        .replace(/[*_~]{1,3}/g, "")
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned) return null;
    if (cleaned.length <= MAX_TITLE) return cleaned;
    const cut = cleaned.slice(0, MAX_TITLE);
    const space = cut.lastIndexOf(" ");
    const base = space > MAX_TITLE / 2 ? cut.slice(0, space) : cut;
    return `${base.replace(/[\s.,;:!?-]+$/, "")}…`;
}
