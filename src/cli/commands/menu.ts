import { emit, type Ctx } from "../context";
import { needUi } from "../common";
import { CancelError } from "../ui";
import { providersCommand } from "./providers";
import { modelsCommand } from "./models";
import { configCommand } from "./config";
import { dataCommand } from "./data";
import { doctorCommand } from "./doctor";
import { agentsCommand } from "./agents";
import { setupCommand } from "./setup";

type Runner = (ctx: Ctx) => Promise<number>;

/** Runs a command as if invoked from the shell with the given positionals (keeps the global flags). */
async function invoke(ctx: Ctx, run: Runner, positionals: string[]): Promise<void> {
    const saved = ctx.args;
    ctx.args = { positionals, flags: { ...saved.flags } };
    ctx.backedUp = false;
    try { await run(ctx); } finally { ctx.args = saved; }
}

export async function mainMenu(ctx: Ctx): Promise<number> {
    const ui = needUi(ctx, "interactive mode needs a terminal");
    ui.intro("Jarvis control panel");
    try {
        for (;;) {
            const c = await ui.select<string>({ message: "What would you like to do?", options: [
                { value: "setup", label: "Setup wizard", hint: "first run or re-run" },
                { value: "providers", label: "Providers", hint: "Anthropic, OpenAI, OpenAI-compatible" },
                { value: "models", label: "Models & roles" },
                { value: "config", label: "Settings (.env)" },
                { value: "data", label: "Data", hint: "memories, history, export, clear" },
                { value: "doctor", label: "Doctor", hint: "check everything" },
                { value: "subagents", label: "Subagents", hint: "agents, runs, limits" },
                { value: "exit", label: "Exit" } ] });
            try {
                if (c === "exit") break;
                if (c === "setup") await invoke(ctx, setupCommand, ["setup"]);
                if (c === "providers") await invoke(ctx, providersCommand, ["providers"]);
                if (c === "models") await invoke(ctx, modelsCommand, ["models"]);
                if (c === "config") await invoke(ctx, configCommand, ["config", "edit"]);
                if (c === "data") await invoke(ctx, dataCommand, ["data"]);
                if (c === "subagents") await invoke(ctx, agentsCommand, ["agents"]);
                if (c === "doctor") { ctx.json = false; await invoke(ctx, doctorCommand, ["doctor"]); }
            } catch (e: any) {
                if (e instanceof CancelError) continue;
                ui.warn(e.message);
            }
        }
    } finally {
        ui.outro(ctx.restartNeeded ? "Changes saved. Restart the Jarvis server for them to take effect." : "Bye.");
    }
    return 0;
}
export { emit };
