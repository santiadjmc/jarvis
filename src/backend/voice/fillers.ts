import { honorific } from "../ai/persona";

type Env = Record<string, string | undefined>;

export type FillerKind = "late" | "tool" | "still";

const LATE: Record<"en" | "es", string[]> = {
    en: ["One moment", "Right away", "Let me see"],
    es: ["Un momento", "Enseguida", "Déjame ver"],
};

const STILL: Record<"en" | "es", string> = {
    en: "Still working on it",
    es: "Sigo con ello",
};

const GENERIC_TOOL: Record<"en" | "es", string> = {
    en: "Working on it",
    es: "Trabajando en ello",
};

const TOOL_PHRASES: Array<{ pattern: RegExp; en: string; es: string }> = [
    { pattern: /calendar|event|agenda/, en: "Checking your calendar", es: "Revisando tu agenda" },
    { pattern: /gmail|email|mail/, en: "Looking at your mail", es: "Revisando tu correo" },
    { pattern: /weather/, en: "Checking the weather", es: "Consultando el tiempo" },
    { pattern: /web_search|fetch_url|http_request|youtube/, en: "Searching for that", es: "Buscando eso" },
    { pattern: /remember|recall|memor|history|forget/, en: "Let me recall", es: "Déjame recordar" },
    { pattern: /schedule|task/, en: "Setting that up", es: "Programando eso" },
    { pattern: /git_/, en: "Checking the repository", es: "Revisando el repositorio" },
    { pattern: /browser/, en: "Opening that up", es: "Abriendo eso" },
    { pattern: /run_command|launch_app|process/, en: "Running that now", es: "Ejecutando eso" },
    { pattern: /file|dir|drive/, en: "Looking through the files", es: "Revisando los archivos" },
    { pattern: /device_|system|ping|port|ip/, en: "Checking on that", es: "Comprobando eso" },
];

let rotation = 0;

export function resetFillerRotation(): void {
    rotation = 0;
}

function lang(language: string | undefined): "en" | "es" {
    return language === "es" ? "es" : "en";
}

export function fillerPhrase(kind: FillerKind, language: string | undefined, env: Env = process.env, tool?: string): string {
    const l = lang(language);
    const title = honorific(l, env);
    let base: string;
    if (kind === "late") base = LATE[l][rotation++ % LATE[l].length];
    else if (kind === "still") base = STILL[l];
    else {
        const hit = tool ? TOOL_PHRASES.find(p => p.pattern.test(tool)) : undefined;
        base = hit ? hit[l] : GENERIC_TOOL[l];
    }
    return title ? `${base}, ${title}.` : `${base}.`;
}
