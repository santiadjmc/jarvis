const LEAD_MIN = 20;
const SENTENCE_END = /[.!?…。！？]+["'”’)\]]*(?=\s)|\n/g;
const SOFT_END = /[,;:—，、](?=\s)/g;

export interface SpeechCursor {
  segment: number;
  offset: number;
  spoken: boolean;
}

export function newCursor(): SpeechCursor {
  return { segment: 0, offset: 0, spoken: false };
}

function count(text: string, needle: string): number {
  let total = 0;
  let from = text.indexOf(needle);
  while (from >= 0) {
    total += 1;
    from = text.indexOf(needle, from + needle.length);
  }
  return total;
}

function open(prefix: string): number {
  const fence = count(prefix, "```") % 2 === 1 ? prefix.lastIndexOf("```") : -1;
  if (fence >= 0) return fence;
  const bracket = prefix.lastIndexOf("[");
  if (bracket >= 0) {
    const close = prefix.indexOf("]", bracket);
    if (close < 0) return bracket;
    if (prefix.startsWith("(", close + 1) && prefix.indexOf(")", close) < 0) return bracket;
  }
  return -1;
}

function safe(text: string, end: number): number {
  let limit = end;
  for (;;) {
    const cut = open(text.slice(0, limit));
    if (cut < 0) return limit;
    limit = cut;
    if (limit <= 0) return 0;
  }
}

function boundaries(text: string, pattern: RegExp): number[] {
  const found: number[] = [];
  for (const match of text.matchAll(pattern)) found.push(match.index + match[0].length);
  return found;
}

export function speakableEnd(text: string, first: boolean, final: boolean): number {
  if (final) return text.length;
  const sentences = boundaries(text, SENTENCE_END);
  if (first) {
    const soft = boundaries(text, SOFT_END).filter((end) => end >= LEAD_MIN);
    const candidates = [...sentences.slice(0, 1), ...soft.slice(0, 1)];
    if (candidates.length === 0) return 0;
    return safe(text, Math.min(...candidates));
  }
  const last = sentences[sentences.length - 1];
  return last === undefined ? 0 : safe(text, last);
}
