import { existsSync } from "fs";
import { spawn } from "child_process";
import { constants as osConstants } from "os";
import type { ToolResult } from "../tools/types";

export type Os = "linux" | "darwin" | "win32" | "other";

export function osOf(platform: string = process.platform): Os {
    return platform === "linux" || platform === "darwin" || platform === "win32" ? platform : "other";
}

export function osLabel(platform: string = process.platform): string {
    const os = osOf(platform);
    return os === "darwin" ? "macOS" : os === "win32" ? "Windows" : os === "linux" ? "Linux" : platform;
}

export function notSupported(what: string, platform: string = process.platform): ToolResult {
    return { success: false, data: null, error: `${what} is not supported on ${osLabel(platform)}` };
}

export interface ShellInvocation {
    file: string;
    args: string[];
    label: string;
    windowsVerbatimArguments?: boolean;
}

export function shellFor(command: string, platform: string = process.platform, env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): ShellInvocation {
    if (osOf(platform) === "win32") {
        if ((env.JARVIS_SHELL || "").toLowerCase() === "cmd") {
            return { file: env.ComSpec || env.COMSPEC || "cmd.exe", args: ["/d", "/s", "/c", command], label: "cmd.exe", windowsVerbatimArguments: true };
        }
        return { file: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], label: "PowerShell" };
    }
    if (exists("/bin/bash")) return { file: "/bin/bash", args: ["-lc", command], label: "bash" };
    return { file: "/bin/sh", args: ["-c", command], label: "sh" };
}

export interface OpenerInvocation {
    file: string;
    args: string[];
    via: string;
}

export function openerFor(target: string, extra: string[], platform: string = process.platform): OpenerInvocation | null {
    switch (osOf(platform)) {
        case "linux": return { file: "xdg-open", args: [target, ...extra], via: "xdg-open" };
        case "darwin": return { file: "open", args: [target, ...extra], via: "open" };
        case "win32": return { file: "explorer.exe", args: [target], via: "explorer" };
        default: return null;
    }
}

export function isPathLike(value: string, platform: string = process.platform): boolean {
    if (/\s/.test(value) && osOf(platform) !== "win32") return false;
    if (osOf(platform) === "win32") return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("\\\\") || /[\\/]/.test(value);
    return value.includes("/");
}

export function launchDetached(file: string, args: string[]): Promise<number | undefined> {
    return new Promise((resolve, reject) => {
        const child = spawn(file, args, { detached: true, stdio: "ignore", windowsHide: true });
        child.once("error", err => reject(err));
        child.once("spawn", () => {
            child.unref();
            resolve(child.pid);
        });
    });
}

export interface ProcessRow {
    pid: number;
    cpu: number | null;
    mem: number;
    name: string;
    cmd: string;
}

export interface ProcessListCommand {
    file: string;
    args: string[];
    parse: (stdout: string, totalMemBytes: number) => ProcessRow[];
}

export function parsePs(stdout: string): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of stdout.split("\n")) {
        const m = line.match(/^\s*(\d+)\s+([\d.]+)\s+([\d.]+)\s+(.+)$/);
        if (!m) continue;
        rows.push({ pid: Number(m[1]), cpu: Number(m[2]), mem: Number(m[3]), name: m[4].split(" ")[0], cmd: m[4].trim() });
    }
    return rows;
}

function csvFields(line: string): string[] {
    const out: string[] = [];
    const re = /"((?:[^"]|"")*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line))) out.push(m[1].replace(/""/g, '"'));
    return out;
}

export function parseTasklist(stdout: string, totalMemBytes: number): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of stdout.split(/\r?\n/)) {
        const f = csvFields(line);
        if (f.length < 5) continue;
        const pid = Number(f[1]);
        const kb = Number(f[4].replace(/[^\d]/g, ""));
        if (!Number.isInteger(pid)) continue;
        const mem = totalMemBytes > 0 && Number.isFinite(kb) ? Math.round(((kb * 1024) / totalMemBytes) * 1000) / 10 : 0;
        rows.push({ pid, cpu: null, mem, name: f[0], cmd: f[0] });
    }
    return rows;
}

export function processListCommand(platform: string = process.platform): ProcessListCommand | null {
    switch (osOf(platform)) {
        case "linux":
        case "darwin":
            return { file: "ps", args: ["-axo", "pid=,pcpu=,pmem=,comm=,args="], parse: stdout => parsePs(stdout) };
        case "win32":
            return { file: "tasklist", args: ["/fo", "csv", "/nh"], parse: parseTasklist };
        default:
            return null;
    }
}

export function pingArgs(count: number, address: string, platform: string = process.platform): string[] {
    switch (osOf(platform)) {
        case "win32": return ["-n", String(count), "-w", "3000", address];
        case "darwin": return ["-c", String(count), "-W", "3000", address];
        default: return ["-c", String(count), "-W", "3", address];
    }
}

export interface PingStats {
    packetLossPercent: number | null;
    rttMinMs: number | null;
    rttAvgMs: number | null;
    rttMaxMs: number | null;
}

export function parsePing(stdout: string): PingStats {
    const loss = stdout.match(/([\d.]+)% (?:packet )?loss/);
    const unix = stdout.match(/= ([\d.]+)\/([\d.]+)\/([\d.]+)(?:\/[\d.]+)? ms/);
    const win = stdout.match(/Minimum = (\d+)ms, Maximum = (\d+)ms, Average = (\d+)ms/);
    return {
        packetLossPercent: loss ? Number(loss[1]) : null,
        rttMinMs: unix ? Number(unix[1]) : win ? Number(win[1]) : null,
        rttAvgMs: unix ? Number(unix[2]) : win ? Number(win[3]) : null,
        rttMaxMs: unix ? Number(unix[3]) : win ? Number(win[2]) : null,
    };
}

const WINDOWS_SIGNALS = new Set(["SIGTERM", "SIGKILL", "SIGINT"]);

export function checkSignal(signal: string, platform: string = process.platform): string | null {
    if (!(signal in osConstants.signals)) return `Unknown signal ${signal}`;
    if (osOf(platform) === "win32" && !WINDOWS_SIGNALS.has(signal)) return `Signal ${signal} is not supported on Windows; use SIGTERM or SIGKILL`;
    return null;
}

export function protectedPid(pid: number, self: number = process.pid, parent: number = process.ppid, platform: string = process.platform): string | null {
    if (pid === self) return "Refusing to terminate the Jarvis server itself";
    if (pid === parent) return "Refusing to terminate the process that started the Jarvis server";
    if (pid === 1 && osOf(platform) !== "win32") return "Refusing to terminate PID 1";
    if (osOf(platform) === "win32" && (pid === 4 || pid === 0)) return `Refusing to terminate system process ${pid}`;
    return null;
}

export function rootPath(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env): string {
    return osOf(platform) === "win32" ? `${env.SystemDrive || "C:"}\\` : "/";
}
