import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_REPOSITORY = "santiadjmc/jarvis";

const filled = (value) => typeof value === "string" && value.trim() !== "";

export function buildConfig(env) {
  const config = {};
  const summary = { updater: false, windowsSigning: false, macSigning: false, notarizing: false };
  const repository = filled(env.GITHUB_REPOSITORY) ? env.GITHUB_REPOSITORY : DEFAULT_REPOSITORY;

  if (filled(env.TAURI_SIGNING_PRIVATE_KEY)) {
    if (!filled(env.TAURI_UPDATER_PUBKEY)) {
      throw new Error(
        "TAURI_SIGNING_PRIVATE_KEY is set but TAURI_UPDATER_PUBKEY is not. Add the public key from `tauri signer generate`, or remove the private key to build without updates.",
      );
    }
    config.bundle = { createUpdaterArtifacts: true };
    config.plugins = {
      updater: {
        pubkey: env.TAURI_UPDATER_PUBKEY.trim(),
        endpoints: [`https://github.com/${repository}/releases/latest/download/latest.json`],
      },
    };
    summary.updater = true;
  }

  if (filled(env.WINDOWS_CERTIFICATE_THUMBPRINT)) {
    config.bundle = {
      ...config.bundle,
      windows: { certificateThumbprint: env.WINDOWS_CERTIFICATE_THUMBPRINT.trim() },
    };
    summary.windowsSigning = true;
  }

  summary.macSigning = filled(env.APPLE_CERTIFICATE) && filled(env.APPLE_SIGNING_IDENTITY);
  summary.notarizing =
    summary.macSigning &&
    filled(env.APPLE_ID) &&
    filled(env.APPLE_PASSWORD) &&
    filled(env.APPLE_TEAM_ID);

  return { config, summary };
}

export function run(argv, env, log = console.log) {
  const outIndex = argv.indexOf("--out");
  if (outIndex === -1 || !argv[outIndex + 1]) throw new Error("Pass --out <file>");
  const out = resolve(argv[outIndex + 1]);
  const { config, summary } = buildConfig(env);
  writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`);
  const lines = [
    `config=${out.replaceAll("\\", "/")}`,
    `updater=${summary.updater}`,
    `windows-signing=${summary.windowsSigning}`,
    `mac-signing=${summary.macSigning}`,
    `notarizing=${summary.notarizing}`,
  ];
  if (filled(env.GITHUB_OUTPUT)) appendFileSync(env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  log(`Auto-update: ${summary.updater ? "on" : "off (no signing key)"}`);
  log(`Windows code signing: ${summary.windowsSigning ? "on" : "off (unsigned installer)"}`);
  log(`macOS signing: ${summary.macSigning ? "on" : "off (unsigned app)"}`);
  log(`macOS notarization: ${summary.notarizing ? "on" : "off"}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run(process.argv.slice(2), process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
