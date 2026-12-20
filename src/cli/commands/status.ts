import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runDir } from "../../backend/config/jarvisConfig";
import { readEnvFile } from "../../backend/config/envFile";
import { emit, type Ctx } from "../context";

interface SupervisorState {
    pid: number | null;
    state: string;
    alive: boolean;
    restartCount: number | null;
}

function readSupervisor(ctx: Ctx): SupervisorState | null {
    const file = join(runDir(ctx.env), "pm.status.json");
    if (!existsSync(file)) return null;
    try {
        const raw = JSON.parse(readFileSync(file, "utf-8"));
        const pid = typeof raw.pid === "number" ? raw.pid : null;
        let alive = false;
        if (pid) {
            try { process.kill(pid, 0); alive = true; } catch (err: any) { alive = err?.code === "EPERM"; }
        }
        return { pid, state: String(raw.state ?? "unknown"), alive, restartCount: typeof raw.restartCount === "number" ? raw.restartCount : null };
    } catch {
        return null;
    }
}

export async function statusCommand(ctx: Ctx): Promise<number> {
    const file = readEnvFile(ctx.envPath);
    const get = (key: string): string | undefined => {
        const v = file[key] ?? ctx.env[key];
        return v === undefined || v === "" ? undefined : v;
    };
    const port = parseInt(get("PORT") ?? "3000", 10) || 3000;
    const host = get("HOST");
    const target = !host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
    const url = `http://${target.includes(":") ? `[${target}]` : target}:${port}`;

    let running = false;
    let health: { uptime?: number; connections?: number } | undefined;
    let error: string | undefined;
    try {
        const f: any = ctx.fetchImpl ?? fetch;
        const res = await f(`${url}/health`, { method: "GET", headers: {}, signal: AbortSignal.timeout(2500) });
        if (res.ok) {
            running = true;
            health = await res.json();
        } else {
            error = `HTTP ${res.status}`;
        }
    } catch (e: any) {
        error = e?.cause?.code ?? e?.message ?? "unreachable";
    }
    const supervisor = readSupervisor(ctx);
    const data = {
        running, url, ...(health ? { uptimeSeconds: Math.round(health.uptime ?? 0), connections: health.connections ?? 0 } : {}),
        ...(error ? { error } : {}), supervisor,
    };
    emit(ctx, data, () => [
        running ? `Jarvis is running at ${url} (up ${Math.round(health?.uptime ?? 0)} s, ${health?.connections ?? 0} connection(s)).` : `Jarvis is not reachable at ${url} (${error}).`,
        supervisor ? `Process manager: ${supervisor.state}${supervisor.pid ? `, pid ${supervisor.pid}${supervisor.alive ? "" : " (not alive)"}` : ""}${supervisor.restartCount !== null ? `, restarts ${supervisor.restartCount}` : ""}.` : "Process manager: not running (start it with `npm run start:managed`).",
        ...(running ? [] : ["Start the server with `npm start`."]),
    ].join("\n"));
    return running ? 0 : 1;
}
