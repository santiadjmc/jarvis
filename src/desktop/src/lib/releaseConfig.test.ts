import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const parentEnv = (
  globalThis as unknown as { process: { env: Record<string, string | undefined> } }
).process.env;
const script = join(resolve(""), "scripts", "release-config.mjs");
let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jarvis-release-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function run(env: Record<string, string>) {
  const out = join(dir, "override.json");
  const output = join(dir, "output.txt");
  try {
    const stdout = execFileSync("node", [script, "--out", out], {
      encoding: "utf8",
      env: { PATH: parentEnv.PATH, GITHUB_OUTPUT: output, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      code: 0,
      out: stdout,
      config: JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>,
      outputs: readFileSync(output, "utf8"),
    };
  } catch (error) {
    const failure = error as { status: number; stderr: string };
    return { code: failure.status, out: failure.stderr, config: null, outputs: "" };
  }
}

describe("release config", () => {
  it("builds unsigned installers with no updater when no secrets are set", () => {
    const result = run({});
    expect(result.code).toBe(0);
    expect(result.config).toEqual({});
    expect(result.outputs).toContain("updater=false");
    expect(result.outputs).toContain("windows-signing=false");
    expect(result.outputs).toContain("mac-signing=false");
    expect(result.out).toMatch(/Auto-update: off/);
  });

  it("treats blank secrets as missing", () => {
    const result = run({
      TAURI_SIGNING_PRIVATE_KEY: "  ",
      TAURI_UPDATER_PUBKEY: "",
      WINDOWS_CERTIFICATE_THUMBPRINT: "",
      APPLE_CERTIFICATE: "",
    });
    expect(result.config).toEqual({});
  });

  it("turns on the updater against the repository releases when a signing key is present", () => {
    const result = run({
      TAURI_SIGNING_PRIVATE_KEY: "private",
      TAURI_UPDATER_PUBKEY: "public",
      GITHUB_REPOSITORY: "owner/app",
    });
    expect(result.config).toEqual({
      bundle: { createUpdaterArtifacts: true },
      plugins: {
        updater: {
          pubkey: "public",
          endpoints: ["https://github.com/owner/app/releases/latest/download/latest.json"],
        },
      },
    });
    expect(result.outputs).toContain("updater=true");
  });

  it("refuses a signing key without its public key", () => {
    const result = run({ TAURI_SIGNING_PRIVATE_KEY: "private" });
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/TAURI_UPDATER_PUBKEY/);
  });

  it("adds the Windows certificate thumbprint next to the updater settings", () => {
    const result = run({
      WINDOWS_CERTIFICATE_THUMBPRINT: "ABC123",
      TAURI_SIGNING_PRIVATE_KEY: "private",
      TAURI_UPDATER_PUBKEY: "public",
    });
    expect(result.config?.bundle).toEqual({
      createUpdaterArtifacts: true,
      windows: { certificateThumbprint: "ABC123" },
    });
    expect(result.outputs).toContain("windows-signing=true");
  });

  it("reports macOS signing and notarization from the secrets that are present", () => {
    const signed = run({ APPLE_CERTIFICATE: "p12", APPLE_SIGNING_IDENTITY: "Developer ID" });
    expect(signed.outputs).toContain("mac-signing=true");
    expect(signed.outputs).toContain("notarizing=false");
    const notarized = run({
      APPLE_CERTIFICATE: "p12",
      APPLE_SIGNING_IDENTITY: "Developer ID",
      APPLE_ID: "me@example.com",
      APPLE_PASSWORD: "app-password",
      APPLE_TEAM_ID: "TEAM",
    });
    expect(notarized.outputs).toContain("notarizing=true");
    expect(run({ APPLE_ID: "me@example.com" }).outputs).toContain("mac-signing=false");
  });
});
