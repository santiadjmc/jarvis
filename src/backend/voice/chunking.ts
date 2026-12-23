const BOUNDARY = /[,;:—–][ \t]+|[.!?](?:\s+|$)|\n+/g;
const SENTENCE_END = /[.!?]\s*$|\n+$/;

export const FIRST_CLAUSE_MIN_WORDS = 4;
export const FIRST_SENTENCE_MIN_WORDS = 2;

function wordCount(text: string): number {
    return (text.match(/[\p{L}\p{N}']+/gu) ?? []).length;
}

export function extractFirstChunk(buffer: string, clauseWords = FIRST_CLAUSE_MIN_WORDS, sentenceWords = FIRST_SENTENCE_MIN_WORDS): { complete: string; remainder: string } {
    for (const match of buffer.matchAll(BOUNDARY)) {
        const cutoff = match.index! + match[0].length;
        const prefix = buffer.slice(0, cutoff);
        const sentence = SENTENCE_END.test(prefix);
        if (wordCount(prefix) >= (sentence ? sentenceWords : clauseWords)) return { complete: prefix, remainder: buffer.slice(cutoff) };
    }
    return { complete: "", remainder: buffer };
}

export function extractSentences(buffer: string): { complete: string; remainder: string } {
    const matches = [...buffer.matchAll(/[.!?](?:\s+|$)|\n+/g)];
    if (matches.length === 0) return { complete: "", remainder: buffer };
    const last = matches[matches.length - 1];
    const cutoff = last.index! + last[0].length;
    return { complete: buffer.slice(0, cutoff), remainder: buffer.slice(cutoff) };
}

export function spokenWords(text: string, fraction: number): string {
    const words = text.trim().split(/\s+/).filter(Boolean);
    const take = Math.max(0, Math.min(words.length, Math.floor(words.length * fraction)));
    return words.slice(0, take).join(" ");
}

export function estimateSpeechMs(text: string): number {
    return Math.max(200, Math.round((text.length / 15) * 1000));
}
