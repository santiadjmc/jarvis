import type { TtsVoice } from "./types";

export function normalizeLanguage(value: string | undefined | null): string | undefined {
    const v = (value ?? "").trim().toLowerCase();
    if (!v || v === "auto" || v === "multi") return undefined;
    const base = v.split(/[-_]/)[0];
    return /^[a-z]{2,3}$/.test(base) ? base : undefined;
}

const STOPWORDS: Record<string, string[]> = {
    es: ["el", "la", "los", "las", "de", "que", "y", "en", "un", "una", "es", "por", "con", "para", "no", "se", "lo", "como", "más", "pero", "su", "al", "está", "estoy", "hola", "gracias", "puedo", "tengo", "muy", "qué", "cómo", "sí", "tu", "mi", "del", "son", "hay", "esto", "esta"],
    en: ["the", "and", "is", "to", "of", "in", "you", "that", "it", "for", "with", "are", "this", "have", "not", "was", "be", "on", "your", "can", "will", "what", "how", "hello", "thanks", "there", "from", "they", "but", "just", "here", "i'm", "it's", "do", "my"],
    fr: ["le", "la", "les", "des", "est", "et", "en", "un", "une", "que", "pour", "pas", "vous", "je", "il", "dans", "ce", "sur", "avec", "bonjour", "merci", "très", "suis", "nous", "mais", "ça"],
    pt: ["o", "a", "os", "as", "de", "que", "e", "em", "um", "uma", "não", "para", "com", "por", "você", "mais", "mas", "olá", "obrigado", "está", "são", "isso", "muito", "tenho", "também"],
    it: ["il", "lo", "la", "gli", "di", "che", "e", "in", "un", "una", "per", "non", "con", "sono", "ciao", "grazie", "come", "più", "ma", "questo", "della", "anche", "molto", "ho"],
    de: ["der", "die", "das", "und", "ist", "nicht", "ich", "ein", "eine", "zu", "mit", "den", "für", "auf", "sie", "wir", "hallo", "danke", "sehr", "aber", "auch", "das", "wie", "haben"],
};

const MARKERS: Array<{ language: string; pattern: RegExp; weight: number }> = [
    { language: "es", pattern: /[¿¡ñ]/g, weight: 3 },
    { language: "pt", pattern: /[ãõ]/g, weight: 2 },
    { language: "fr", pattern: /[èêëçùûœ]/g, weight: 1 },
    { language: "de", pattern: /[äöüß]/g, weight: 2 },
];

export function detectLanguage(text: string): string | undefined {
    const words = text.toLowerCase().match(/[\p{L}']+/gu) ?? [];
    if (words.length === 0) return undefined;
    const scores = new Map<string, number>();
    for (const [language, list] of Object.entries(STOPWORDS)) {
        const set = new Set(list);
        let score = 0;
        for (const w of words) if (set.has(w)) score++;
        scores.set(language, score);
    }
    const lowered = text.toLowerCase();
    for (const m of MARKERS) {
        const hits = lowered.match(m.pattern)?.length ?? 0;
        scores.set(m.language, (scores.get(m.language) ?? 0) + hits * m.weight);
    }
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
    const [best, second] = ranked;
    if (!best || best[1] < 1) return undefined;
    if (second && best[1] - second[1] < 1 && words.length > 2) return undefined;
    return best[0];
}

export const DEFAULT_VOICES: Record<string, string> = { en: "bm_george", es: "em_alex" };

function matchVoice(voices: TtsVoice[], name: string): TtsVoice | undefined {
    return voices.find(v => v.id === name || v.id.endsWith(`:${name}`));
}

export function pickVoice(voices: TtsVoice[], language: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
    if (!language) return undefined;
    const configured = env[`TTS_VOICE_${language.toUpperCase()}`]?.trim();
    if (configured) return matchVoice(voices, configured)?.id ?? configured;
    const preferred = DEFAULT_VOICES[language];
    const preferredHit = preferred ? matchVoice(voices.filter(v => v.language === language), preferred) : undefined;
    return preferredHit?.id ?? voices.find(v => v.language === language)?.id;
}
