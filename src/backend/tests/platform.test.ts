import "./isolateDataDir";
import assert from "node:assert/strict";
import test from "node:test";
import { homedir } from "node:os";
import shellTools from "../tools/implementations/shell";
import systemTools from "../tools/implementations/system";
import networkTools from "../tools/implementations/network";
import { deniedReason, allowedRoots } from "../utils/fsguard";
import {
    checkSignal, launchDetached, notSupported, openerFor, osLabel, parsePing, parsePs, parseTasklist, pingArgs, processListCommand, protectedPid, rootPath, shellFor,
} from "../utils/platform";

const ctx = { clientId: "c", requestId: "r" } as any;
const tool = (name: string) => [...shellTools, ...systemTools, ...networkTools].find(t => t.name === name)!;

async function onPlatform<T>(platform: string, fn: () => Promise<T> | T): Promise<T> {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform });
    try { return await fn(); } finally { Object.defineProperty(process, "platform", original); }
}

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
    const saved: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test("shell selection: bash or sh on unix, PowerShell by default and ComSpec on request for Windows", () => {
    assert.deepEqual(shellFor("echo hi", "linux", {}, () => true), { file: "/bin/bash", args: ["-lc", "echo hi"], label: "bash" });
    assert.deepEqual(shellFor("echo hi", "darwin", {}, () => true), { file: "/bin/bash", args: ["-lc", "echo hi"], label: "bash" });
    assert.deepEqual(shellFor("echo hi", "linux", {}, () => false), { file: "/bin/sh", args: ["-c", "echo hi"], label: "sh" });
    const ps = shellFor("Get-Date", "win32", {}, () => false);
    assert.equal(ps.file, "powershell.exe");
    assert.ok(ps.args.includes("-NoProfile") && ps.args.at(-1) === "Get-Date");
    const cmd = shellFor("dir", "win32", { JARVIS_SHELL: "cmd", ComSpec: "C:\\Windows\\system32\\cmd.exe" }, () => false);
    assert.equal(cmd.file, "C:\\Windows\\system32\\cmd.exe");
    assert.deepEqual(cmd.args, ["/d", "/s", "/c", "dir"]);
    assert.equal(shellFor("dir", "win32", { JARVIS_SHELL: "cmd" }, () => false).file, "cmd.exe");
});

test("run_command runs through the selected shell and reports failures", async () => {
    const ok = await tool("run_command").execute({ command: "echo hello-platform" }, ctx);
    assert.equal(ok.success, true);
    assert.match((ok.data as any).stdout, /hello-platform/);
    const bad = await tool("run_command").execute({ command: "exit 3" }, ctx);
    assert.equal(bad.success, false);
    assert.equal((bad.data as any).exitCode, 3);
    assert.equal((await tool("run_command").execute({ command: "  " }, ctx)).success, false);
});

test("opener per platform and unsupported platforms", async () => {
    assert.deepEqual(openerFor("https://x.test", [], "linux"), { file: "xdg-open", args: ["https://x.test"], via: "xdg-open" });
    assert.equal(openerFor("/tmp/a.txt", [], "darwin")!.file, "open");
    assert.deepEqual(openerFor("C:\\a\\b.txt", [], "win32"), { file: "explorer.exe", args: ["C:\\a\\b.txt"], via: "explorer" });
    assert.equal(openerFor("x", [], "sunos"), null);
    const r = await onPlatform("sunos", () => tool("launch_app").execute({ target: "https://x.test" }, ctx));
    assert.equal(r.success, false);
    assert.equal(r.error, "launch_app is not supported on sunos");
});

test("launch_app reports a missing command instead of a fake success", async () => {
    await assert.rejects(launchDetached("definitely-not-a-real-binary-xyz", []), /ENOENT/);
    const missing = await tool("launch_app").execute({ target: "definitely-not-a-real-binary-xyz" }, ctx);
    assert.equal(missing.success, false);
    assert.match(missing.error!, /command not found/);
    const ok = await tool("launch_app").execute({ target: process.execPath, args: ["-e", "0"] }, ctx);
    assert.equal(ok.success, true);
    assert.equal(typeof (ok.data as any).pid, "number");
});

test("process listing: ps parsing, tasklist parsing and per-platform commands", async () => {
    assert.deepEqual(processListCommand("linux")!.args, ["-axo", "pid=,pcpu=,pmem=,comm=,args="]);
    assert.equal(processListCommand("darwin")!.file, "ps");
    assert.equal(processListCommand("win32")!.file, "tasklist");
    assert.equal(processListCommand("freebsd"), null);
    assert.deepEqual(parsePs("  12  1.5  0.3 node node server.js\n  7  0.0  0.1 bash -bash\nnoise\n"), [
        { pid: 12, cpu: 1.5, mem: 0.3, name: "node", cmd: "node node server.js" },
        { pid: 7, cpu: 0, mem: 0.1, name: "bash", cmd: "bash -bash" },
    ]);
    const csv = '"Image Name","PID","Session Name","Session#","Mem Usage"\r\n"node.exe","4120","Console","1","102,400 K"\r\n"System","4","Services","0","1,024 K"\r\n';
    const rows = parseTasklist(csv, 1024 * 1024 * 1024);
    assert.equal(rows.length, 2);
    assert.deepEqual({ pid: rows[0].pid, cpu: rows[0].cpu, name: rows[0].name }, { pid: 4120, cpu: null, name: "node.exe" });
    assert.ok(rows[0].mem > 9 && rows[0].mem < 10);
    const live = await tool("list_processes").execute({ query: "node", limit: 5 }, ctx);
    assert.equal(live.success, true);
    assert.ok((live.data as any[]).length > 0);
    const none = await onPlatform("aix", () => tool("list_processes").execute({}, ctx));
    assert.equal(none.error, "list_processes is not supported on aix");
});

test("kill_process never targets the server, its parent or PID 1, and validates signals per OS", async () => {
    assert.match(protectedPid(process.pid)!, /itself/);
    assert.match(protectedPid(process.ppid)!, /started/);
    assert.match(protectedPid(1, 99, 98, "linux")!, /PID 1/);
    assert.equal(protectedPid(1, 99, 98, "win32"), null);
    assert.match(protectedPid(4, 99, 98, "win32")!, /system process/);
    assert.equal(protectedPid(5000, 99, 98, "linux"), null);
    assert.equal(checkSignal("SIGTERM", "win32"), null);
    assert.match(checkSignal("SIGHUP", "win32")!, /not supported on Windows/);
    assert.equal(checkSignal("SIGHUP", "linux"), null);
    assert.match(checkSignal("SIGNOPE", "linux")!, /Unknown signal/);
    const self = await tool("kill_process").execute({ pid: process.pid }, ctx);
    assert.equal(self.success, false);
    assert.match(self.error!, /itself/);
    assert.equal((await tool("kill_process").execute({ pid: 1 }, ctx)).success, false);
    assert.equal((await tool("kill_process").execute({ pid: 4242424, signal: "NOPE" }, ctx)).success, false);
});

test("get_system_info works on every platform branch", async () => {
    const linux = await tool("get_system_info").execute({}, ctx);
    assert.equal(linux.success, true);
    assert.equal(Array.isArray((linux.data as any).loadavg), true);
    const win = await onPlatform("win32", () => tool("get_system_info").execute({}, ctx));
    assert.equal(win.success, true);
    assert.equal((win.data as any).loadavg, null);
    assert.equal(rootPath("win32", { SystemDrive: "D:" }), "D:\\");
    assert.equal(rootPath("linux"), "/");
    assert.equal(rootPath("darwin"), "/");
});

test("ping arguments and output parsing for Linux, macOS and Windows", () => {
    assert.deepEqual(pingArgs(3, "1.1.1.1", "linux"), ["-c", "3", "-W", "3", "1.1.1.1"]);
    assert.deepEqual(pingArgs(3, "1.1.1.1", "darwin"), ["-c", "3", "-W", "3000", "1.1.1.1"]);
    assert.deepEqual(pingArgs(3, "1.1.1.1", "win32"), ["-n", "3", "-w", "3000", "1.1.1.1"]);
    assert.deepEqual(parsePing("3 packets transmitted, 3 received, 0% packet loss\nrtt min/avg/max/mdev = 1.1/2.2/3.3/0.4 ms"), { packetLossPercent: 0, rttMinMs: 1.1, rttAvgMs: 2.2, rttMaxMs: 3.3 });
    assert.deepEqual(parsePing("3 packets transmitted, 3 packets received, 0.0% packet loss\nround-trip min/avg/max/stddev = 4.0/5.0/6.0/0.1 ms"), { packetLossPercent: 0, rttMinMs: 4, rttAvgMs: 5, rttMaxMs: 6 });
    assert.deepEqual(parsePing("Packets: Sent = 4, Received = 4, Lost = 0 (0% loss),\r\n    Minimum = 1ms, Maximum = 3ms, Average = 2ms"), { packetLossPercent: 0, rttMinMs: 1, rttAvgMs: 2, rttMaxMs: 3 });
});

test("labels and the generic unsupported result", () => {
    assert.equal(osLabel("darwin"), "macOS");
    assert.equal(osLabel("win32"), "Windows");
    assert.deepEqual(notSupported("thing", "darwin"), { success: false, data: null, error: "thing is not supported on macOS" });
});

test("file guard on Windows: case-insensitive roots, credential stores and system hives are refused", async () => {
    await onPlatform("win32", () => withEnv({ JARVIS_FS_ROOTS: "C:\\Users\\me", HOME: "C:\\Users\\me", SystemRoot: "C:\\Windows", ProgramData: "C:\\ProgramData", JARVIS_DATA_DIR: "C:\\Users\\me\\jarvis-data" }, () => {
        assert.equal(deniedReason("C:\\Users\\me\\notes\\todo.txt"), null);
        assert.equal(deniedReason("c:\\users\\ME\\Notes\\todo.txt"), null);
        assert.match(deniedReason("C:\\Users\\me\\.ssh\\id_rsa")!, /not allowed/);
        assert.match(deniedReason("C:\\Users\\me\\.SSH\\config")!, /not allowed/);
        assert.match(deniedReason("C:\\Windows\\System32\\config\\SAM")!, /not allowed/);
        assert.match(deniedReason("c:\\windows\\system32\\CONFIG\\SYSTEM")!, /not allowed/);
        assert.match(deniedReason("C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Credentials\\x")!, /not allowed/);
        assert.match(deniedReason("C:\\Users\\me\\jarvis-data\\jarvis.db")!, /not allowed/);
        assert.match(deniedReason("C:\\Users\\me\\.env")!, /secrets/);
        assert.match(deniedReason("D:\\other\\file.txt")!, /outside the allowed roots/);
        assert.deepEqual(allowedRoots(), ["C:\\Users\\me"]);
    }));
    await onPlatform("win32", () => withEnv({ JARVIS_FS_ROOTS: undefined, HOME: "C:\\Users\\me" }, () => {
        assert.ok(!allowedRoots().some(r => r.includes("etc") && r.includes("/")));
    }));
});

test("file guard on macOS: /private mirrors and Keychains are covered", async () => {
    await onPlatform("darwin", () => withEnv({ JARVIS_FS_ROOTS: undefined, HOME: "/Users/me" }, () => {
        assert.ok(allowedRoots().includes("/private/etc"));
        assert.equal(deniedReason("/private/etc/hosts"), null);
        assert.match(deniedReason("/private/etc/ssh/ssh_host_rsa_key")!, /not allowed/);
        assert.match(deniedReason("/private/etc/sudoers")!, /not allowed/);
        assert.match(deniedReason("/Users/me/Library/Keychains/login.keychain-db")!, /not allowed/);
        assert.match(deniedReason("/Library/Keychains/System.keychain")!, /not allowed/);
        assert.equal(deniedReason("/Users/me/Documents/a.txt"), null);
    }));
});

test("file guard on Linux is unchanged", () => {
    assert.ok(allowedRoots().includes(homedir()));
    assert.match(deniedReason("/etc/shadow")!, /not allowed/);
    assert.match(deniedReason("/proc/1/environ")!, /not allowed/);
});
