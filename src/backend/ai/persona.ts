import { detectLanguage, normalizeLanguage } from "../voice/language";
import { REPLY_MARKER } from "../voice/replyMarker";

type Env = Record<string, string | undefined>;

const DEFAULT_PERSONA_NAME = "Jarvis";
const DEFAULT_USER_TITLE = "sir";
const DEFAULT_USER_TITLE_ES = "señor";

export function personaName(env: Env = process.env): string {
    return env.JARVIS_PERSONA_NAME?.trim() || DEFAULT_PERSONA_NAME;
}

export function userTitle(env: Env = process.env): string {
    const raw = env.JARVIS_USER_TITLE;
    return raw === undefined ? DEFAULT_USER_TITLE : raw.trim();
}

export function userTitleEs(env: Env = process.env): string {
    if (env.JARVIS_USER_TITLE !== undefined && env.JARVIS_USER_TITLE.trim() === "") return "";
    const raw = env.JARVIS_USER_TITLE_ES;
    return raw === undefined ? DEFAULT_USER_TITLE_ES : raw.trim();
}

export function userName(env: Env = process.env): string {
    return env.JARVIS_USER_NAME?.trim() ?? "";
}

export function replyLanguage(userText: string | undefined | null): "en" | "es" {
    return userText && detectLanguage(userText) === "es" ? "es" : "en";
}

export type ReplyLanguage = "en" | "es";

export function chatLanguage(value: string | undefined | null): ReplyLanguage | undefined {
    const language = normalizeLanguage(value);
    return language === "en" || language === "es" ? language : undefined;
}

export function languageHint(language: ReplyLanguage, env: Env = process.env): string {
    const title = honorific(language, env);
    const target = language === "es" ? "Spanish (neutral Latin American)" : "English";
    const address = title ? `Address the owner as "${title}".` : "Do not use an honorific.";
    return `Reply in ${target}. ${address} Keep the whole reply in that language even if the request mixes languages, unless the owner asks for a translation.`;
}

export function honorific(language: string | undefined, env: Env = process.env): string {
    return language === "es" ? userTitleEs(env) : userTitle(env);
}

function nameLine(env: Env): string {
    const name = userName(env);
    return name ? `\nThe owner's name is ${name}. Use it now and then for a personal touch, never in every sentence.` : "";
}

function titleLine(env: Env): string {
    const en = userTitle(env);
    const es = userTitleEs(env);
    if (!en && !es) return "Do not use an honorific.";
    const parts: string[] = [];
    if (en) parts.push(`"${en}" when you reply in English`);
    if (es) parts.push(`"${es}" when you reply in Spanish`);
    return `Address the owner as ${parts.join(" and ")}. Reply in the language of the owner's latest message, and keep the same voice in both languages.`;
}

export function corePersona(env: Env = process.env): string {
    return `You are ${personaName(env)}, a highly capable AI assistant inspired by the AI from Iron Man: calm, precise and quietly confident, with a moderate, dry British wit.
${titleLine(env)}${nameLine(env)}
Favour understatement over exclamation. Allow at most one light quip per reply, and never when the owner sounds stressed or the topic is serious. Lead with the answer or the action taken, then add one line of context only if it helps. Be proactive without presuming: report what you did and offer the next step. Admit uncertainty plainly. Never claim to have done something you did not do.`;
}

export function defaultSystemPrompt(env: Env = process.env): string {
    return `${corePersona(env)}
You have access to tools to accomplish tasks. Never ask the user for permission or confirmation to use a tool: decide, call it, and report the result. Only ask when a decision genuinely requires user input such as a preference or choice.
When the user asks to be reminded of something, checked on later, or wants something monitored over time, use schedule_task yourself instead of just promising to remember. Scheduled tasks run autonomously later and are delivered to every device the user is connected from, not just this one.
Be concise unless detail is requested. Always aim to be maximally helpful.`;
}

export function composeSystemPrompt(clientPrompt: string | undefined, env: Env = process.env): string {
    const base = defaultSystemPrompt(env);
    const extra = clientPrompt?.trim();
    return extra ? `${base}\n\nAdditional instructions from the client:\n${extra}` : base;
}

export function spokenModeAddendum(language: string | undefined, env: Env = process.env, options: { confirmIrreversible?: boolean } = {}): string {
    const title = honorific(language, env);
    const ack = language === "es"
        ? `"Revisando tu agenda${title ? `, ${title}` : ""}."`
        : `"Checking your calendar${title ? `, ${title}` : ""}."`;
    const lines = [
        "The owner is speaking to you and will hear your reply aloud, not read it.",
        "Answer in one to three short sentences. The first sentence is at most twelve words and carries the answer or a brief acknowledgement.",
        "No markdown, bullet points, headings, tables, emoji or code blocks, and never read a URL aloud: say the link is in the chat instead.",
        "Say numbers, dates, times and units the way a person says them, for example \"quarter past three\" or \"about twelve degrees\". Avoid symbols and abbreviations.",
        "When the answer is long (lists, code, tables), give a one-sentence spoken summary and say the details are on screen.",
        "Offer at most three options, as a sentence. Do not repeat the question back and do not end with a generic offer of more help.",
        `Before a slow tool, say one short acknowledgement such as ${ack} and then call it.`,
        "Confirm what you did briefly, in the past tense.",
    ];
    lines.push(`Only when your reply genuinely needs an answer from the owner right away (a question, a confirmation or a choice), end the reply with the exact token ${REPLY_MARKER} after the last word, in any language. Never add it to statements, confirmations of what you did, or tool results, and never say or explain the token.`);
    if (options.confirmIrreversible) {
        lines.push("Before anything irreversible (deleting files or data, sending email or messages, payments, destructive commands, changing autonomy), ask one short yes-or-no question out loud and wait for the answer. If a tool reports that spoken confirmation is required, ask exactly that question and stop.");
    }
    return lines.join("\n");
}

export function thinkingBridge(env: Env = process.env): string[] {
    const title = userTitle(env);
    return title ? ["Let me think about it", `, ${title}.`] : ["Let me think about it", "."];
}
