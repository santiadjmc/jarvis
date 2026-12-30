import "./silenceLogs";
import { UsageError, parseCli } from "./args";
import { makeCtx, type Ctx } from "./context";
import { CancelError, createClackPrompter, type Prompter } from "./ui";
import { defaultEnvPath } from "../backend/config/envFile";
import { providersCommand } from "./commands/providers";
import { modelsCommand } from "./commands/models";
import { configCommand } from "./commands/config";
import { dataCommand } from "./commands/data";
import { doctorCommand } from "./commands/doctor";
import { agentsCommand } from "./commands/agents";
import { voiceCommand } from "./commands/voice";
import { mcpCommand } from "./commands/mcp";
import { auditCommand, autonomyCommand } from "./commands/autonomy";
import { statusCommand } from "./commands/status";
import { watchCommand } from "./commands/watch";
import { alertCommand } from "./commands/alert";
import { controlCommand } from "./commands/control";
import { setupCommand } from "./commands/setup";
import { mainMenu } from "./commands/menu";

export const HELP = `jarvis: configure and inspect your Jarvis server

Usage: jarvis [command] [options]      (no command in a terminal opens the interactive menu)

Commands:
  setup                      first-run wizard (data dir, server, key, provider, models, roles, features)
  providers [list|add|edit|remove|test]
  models    [list|discover|add|alias|remove|roles]
  config    [list|get|set|unset|edit|path]   any .env setting, validated; secrets masked
  data      [stats|memories|conversations|reembed|export|clear]
  doctor                     validate config, env, database and providers
  status                     is the server running? (health check and process manager state)
  voice     [status|models list|models download <name>]   speech engines and local models
  agents    [list|show|create|edit|duplicate|delete|validate|runs|settings]   subagents ("subagents" is an alias)
  mcp       [list|add|edit|remove|test]   local MCP servers whose tools Jarvis re-exposes (stdio or 127.0.0.1 only)
  autonomy  [status|ask|on|full|off]   how freely Jarvis may act (off = ask); takes effect on a running server within seconds
  control   [status|on|off|start|stop]   device control sessions and the kill switch; off stops every device at once
  audit     [--limit N] [--tool NAME] [--auto]   recent tool calls recorded in the audit log
  audit verify [--device ID] [--file PATH]   check the tamper-evident chain of device audit entries
  watch     [list|add|edit|remove|enable|disable|test|events]   background watchers that raise alerts (server health, disk, mail, calendar, CI)
  alert     [test|list|show|ack|snooze|critical]   test the escalation ladder, inspect and acknowledge alerts, edit the critical classes

Global options:
  --json            machine-readable output
  --yes, -y         skip confirmations / run non-interactively
  --env <path>      .env file (default: repo .env or $JARVIS_ENV_PATH)
  --config <path>   jarvis.config.json (default: $JARVIS_CONFIG_PATH or <data dir>/jarvis.config.json)
  --no-backup       don't back up .env/config before writing (data clears always back up)
  --offline         skip network checks

Secrets are read from a masked prompt, --api-key-stdin or --api-key-from-env NAME.
Examples:
  npm run jarvis -- providers add --type anthropic --id claude --api-key-stdin <<< "$KEY"
  npm run jarvis -- config set PORT 4000
  npm run jarvis -- data clear memories --yes
`;

const COMMANDS: Record<string, (ctx: Ctx) => Promise<number>> = {
    setup: setupCommand, providers: providersCommand, models: modelsCommand, config: configCommand, data: dataCommand, doctor: doctorCommand, status: statusCommand, voice: voiceCommand, agents: agentsCommand, subagents: agentsCommand, mcp: mcpCommand, autonomy: autonomyCommand, audit: auditCommand, watch: watchCommand, alert: alertCommand, control: controlCommand,
};

export interface MainOptions { ui?: Prompter | null; base?: Partial<Ctx>; stdout?: (s: string) => void; stderr?: (s: string) => void }

export async function main(argv: string[], opts: MainOptions = {}): Promise<number> {
    const out = opts.stdout ?? ((s: string) => process.stdout.write(s));
    const err = opts.stderr ?? ((s: string) => process.stderr.write(s));
    let json = argv.includes("--json");
    try {
        const args = parseCli(argv);
        json = args.flags.json === true;
        const cmd = args.positionals[0];
        if (args.flags.help || cmd === "help") { out(HELP); return 0; }

        const envPath = (args.flags.env as string | undefined) ?? (process.env.JARVIS_ENV_PATH?.trim() || defaultEnvPath());
        if (!opts.base?.env) require("dotenv").config({ path: envPath, quiet: true });

        const interactive = opts.ui !== undefined ? opts.ui !== null : !!(process.stdin.isTTY && process.stdout.isTTY) && !json;
        const ui = opts.ui === undefined ? (interactive ? await createClackPrompter() : undefined) : (opts.ui ?? undefined);
        const ctx = makeCtx(args, { ...opts.base, envPath, ui, stdout: out, stderr: err });

        if (!cmd) {
            if (!ctx.ui) { out(HELP); return 0; }
            return await mainMenu(ctx);
        }
        const run = COMMANDS[cmd];
        if (!run) throw new UsageError(`unknown command "${cmd}". Run \`jarvis --help\`.`);
        return await run(ctx);
    } catch (e: any) {
        if (e instanceof CancelError) { err("Cancelled.\n"); return 130; }
        const msg = e?.message ?? String(e);
        if (json) out(JSON.stringify({ error: msg, ...(e instanceof UsageError ? { usage: true } : {}) }) + "\n");
        else err(`${e instanceof UsageError ? "Usage error: " : "Error: "}${msg}\n`);
        return e instanceof UsageError ? 2 : 1;
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(e); process.exit(1); });
}
