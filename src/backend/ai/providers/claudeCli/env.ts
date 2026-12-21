const EXACT = new Set([
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TMPDIR", "TZ", "NO_COLOR", "CLAUDE_CONFIG_DIR",
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "COMSPEC", "PATHEXT", "TEMP", "TMP", "HOMEDRIVE", "HOMEPATH",
]);
const PREFIXES = ["LC_", "XDG_"];
const FORBIDDEN_PASS = /^(NODE_OPTIONS|NODE_PATH|DEBUG|LD_|DYLD_|OTEL_|ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CLI_|MCP_|ENABLE_TOOL_SEARCH|JARVIS_|AI_|OPENAI_)/i;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function normal(name: string): string {
    return process.platform === "win32" ? name.toUpperCase() : name;
}

export function isAllowedEnv(name: string): boolean {
    const n = normal(name);
    return EXACT.has(n) || PREFIXES.some(p => n.startsWith(p));
}

export function passEnvProblem(name: string): string | undefined {
    if (!NAME.test(name)) return `"${name}" is not an environment variable name`;
    if (FORBIDDEN_PASS.test(name)) return `"${name}" cannot be passed to the Claude CLI (reserved for Jarvis, Claude or the Node runtime)`;
    return undefined;
}

export function buildChildEnv(source: NodeJS.ProcessEnv, passEnv: readonly string[] = [], overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {};
    const extra = new Set(passEnv.filter(n => passEnvProblem(n) === undefined).map(normal));
    for (const [k, v] of Object.entries(source)) {
        if (v === undefined) continue;
        if (isAllowedEnv(k) || extra.has(normal(k))) out[k] = v;
    }
    return { ...out, ...overrides };
}
