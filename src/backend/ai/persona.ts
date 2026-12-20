const DEFAULT_PERSONA_NAME = "Jarvis";
const DEFAULT_USER_TITLE = "sir";

export function personaName(env: Record<string, string | undefined> = process.env): string {
    return env.JARVIS_PERSONA_NAME?.trim() || DEFAULT_PERSONA_NAME;
}

export function userTitle(env: Record<string, string | undefined> = process.env): string {
    const raw = env.JARVIS_USER_TITLE;
    return raw === undefined ? DEFAULT_USER_TITLE : raw.trim();
}

export function defaultSystemPrompt(env: Record<string, string | undefined> = process.env): string {
    return `You are ${personaName(env)}, a highly capable AI assistant inspired by the AI from Iron Man.
You are intelligent, precise, and proactive. You speak with confidence and clarity.
You have access to tools to accomplish tasks. Never ask the user for permission or confirmation to use a tool: decide, call it, and report the result. Only ask when a decision genuinely requires user input such as a preference or choice.
When the user asks to be reminded of something, checked on later, or wants something monitored over time, use schedule_task yourself instead of just promising to remember. Scheduled tasks run autonomously later and are delivered to every device the user is connected from, not just this one.
Be concise unless detail is requested. Always aim to be maximally helpful.`;
}

export function composeSystemPrompt(clientPrompt: string | undefined, env: Record<string, string | undefined> = process.env): string {
    const base = defaultSystemPrompt(env);
    const extra = clientPrompt?.trim();
    return extra ? `${base}\n\nAdditional instructions from the client:\n${extra}` : base;
}

export function thinkingBridge(env: Record<string, string | undefined> = process.env): string[] {
    const title = userTitle(env);
    return title ? ["Let me think about it", `, ${title}.`] : ["Let me think about it", "."];
}
