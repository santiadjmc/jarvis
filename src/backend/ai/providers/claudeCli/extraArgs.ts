const ALLOWED_FLAGS: Record<string, string> = {
    "--effort": "value",
    "--fallback-model": "value",
    "--max-budget-usd": "value",
    "--autocompact": "value",
    "--name": "value",
    "-n": "value",
};

export const ALLOWED_EXTRA_FLAGS = Object.keys(ALLOWED_FLAGS);

export function checkExtraArgs(args: readonly string[]): string[] {
    const problems: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const token = args[i];
        if (!token.startsWith("-")) {
            problems.push(`"${token}" is not a flag; extraArgs only takes flags with their value`);
            continue;
        }
        const eq = token.indexOf("=");
        const flag = eq > 0 ? token.slice(0, eq) : token;
        if (!(flag in ALLOWED_FLAGS)) {
            problems.push(`"${flag}" is not allowed in extraArgs; permission, tool, MCP, settings, prompt, session and model flags are managed by Jarvis (allowed: ${ALLOWED_EXTRA_FLAGS.join(", ")})`);
            if (eq < 0 && args[i + 1] !== undefined && !args[i + 1].startsWith("-")) i++;
            continue;
        }
        if (eq > 0) {
            if (token.length === eq + 1) problems.push(`"${flag}" needs a value`);
            continue;
        }
        const value = args[i + 1];
        if (value === undefined || value.startsWith("-")) problems.push(`"${flag}" needs a value`);
        else i++;
    }
    return problems;
}

export function assertExtraArgs(args: readonly string[]): void {
    const problems = checkExtraArgs(args);
    if (problems.length) throw new Error(`Invalid extraArgs: ${problems.join("; ")}`);
}
