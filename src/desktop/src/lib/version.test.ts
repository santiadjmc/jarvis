import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const desktop = resolve("");
const script = join(desktop, "scripts", "version.mjs");
const files = [
  "package.json",
  "package-lock.json",
  "src-tauri/tauri.conf.json",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
];

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jarvis-version-"));
  mkdirSync(join(root, "src-tauri"));
  for (const file of files) cpSync(join(desktop, file), join(root, file));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function run(...args: string[]) {
  try {
    const stdout = execFileSync("node", [script, "--root", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, out: stdout };
  } catch (error) {
    const failure = error as { status: number; stderr: string };
    return { code: failure.status, out: failure.stderr };
  }
}

const read = (file: string) => readFileSync(join(root, file), "utf8");

describe("version script", () => {
  it("starts in sync", () => {
    const result = run("--check");
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/is in sync/);
  });

  it("sets the version everywhere", () => {
    const result = run("2.3.4");
    expect(result.code).toBe(0);
    expect(JSON.parse(read("package.json")).version).toBe("2.3.4");
    const lock = JSON.parse(read("package-lock.json"));
    expect(lock.version).toBe("2.3.4");
    expect(lock.packages[""].version).toBe("2.3.4");
    expect(JSON.parse(read("src-tauri/tauri.conf.json")).version).toBe("2.3.4");
    expect(read("src-tauri/Cargo.toml")).toMatch(/^version = "2\.3\.4"$/m);
    expect(read("src-tauri/Cargo.lock")).toMatch(/name = "jarvis-desktop"\nversion = "2\.3\.4"/);
    expect(run("--check", "2.3.4").code).toBe(0);
  });

  it("changes only the version lines", () => {
    const before = read("src-tauri/Cargo.toml");
    run("9.9.9");
    const after = read("src-tauri/Cargo.toml");
    expect(after.replace("9.9.9", "0.1.0")).toBe(before);
    const lock = read("src-tauri/Cargo.lock");
    expect(lock.match(/version = "9\.9\.9"/g)).toHaveLength(1);
  });

  it("reads and writes files with Windows line endings", () => {
    for (const file of ["src-tauri/Cargo.toml", "src-tauri/Cargo.lock"]) {
      writeFileSync(join(root, file), read(file).replace(/\n/g, "\r\n"));
    }
    expect(run("--check").code).toBe(0);
    expect(run("3.1.4").code).toBe(0);
    expect(read("src-tauri/Cargo.lock")).toMatch(/name = "jarvis-desktop"\r\nversion = "3\.1\.4"/);
    expect(read("src-tauri/Cargo.toml")).toMatch(/^version = "3\.1\.4"\r$/m);
    expect(run("--check", "3.1.4").code).toBe(0);
  });

  it("accepts a leading v and prerelease versions", () => {
    expect(run("v1.0.0-rc.1").code).toBe(0);
    expect(JSON.parse(read("package.json")).version).toBe("1.0.0-rc.1");
  });

  it("rejects anything that is not a version and changes nothing", () => {
    const before = read("package.json");
    for (const bad of ["1.2", "latest", "1.2.3.4", "one"]) {
      const result = run(bad);
      expect(result.code).toBe(1);
      expect(result.out).toMatch(/not a version/);
    }
    expect(read("package.json")).toBe(before);
  });

  it("notices files that drifted apart", () => {
    run("1.5.0");
    const toml = read("src-tauri/Cargo.toml").replace('version = "1.5.0"', 'version = "1.4.0"');
    writeFileSync(join(root, "src-tauri/Cargo.toml"), toml);
    const result = run("--check");
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/out of sync/);
  });

  it("checks the version against an expected tag", () => {
    expect(run("--check", "v0.1.0").code).toBe(0);
    const mismatch = run("--check", "v0.2.0");
    expect(mismatch.code).toBe(1);
    expect(mismatch.out).toMatch(/expected 0\.2\.0/);
  });

  it("prints the current version with no arguments", () => {
    expect(run().out.trim()).toBe("0.1.0");
  });
});
