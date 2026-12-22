import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const targets = [
  {
    file: "package.json",
    read: (text) => JSON.parse(text).version,
    write: (text, version) => text.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`),
  },
  {
    file: "package-lock.json",
    optional: true,
    read: (text) => {
      const lock = JSON.parse(text);
      const root = lock.packages?.[""]?.version;
      return root === lock.version ? lock.version : `${lock.version} / ${root}`;
    },
    write: (text, version) =>
      text
        .replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`)
        .replace(
          /("packages"\s*:\s*\{\s*""\s*:\s*\{[^}]*?"version"\s*:\s*)"[^"]*"/,
          `$1"${version}"`,
        ),
  },
  {
    file: "src-tauri/tauri.conf.json",
    read: (text) => JSON.parse(text).version,
    write: (text, version) => text.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`),
  },
  {
    file: "src-tauri/Cargo.toml",
    read: (text) => /^\[package\][^[]*?^version\s*=\s*"([^"]*)"/ms.exec(text)?.[1] ?? null,
    write: (text, version) =>
      text.replace(/(^\[package\][^[]*?^version\s*=\s*)"[^"]*"/ms, `$1"${version}"`),
  },
  {
    file: "src-tauri/Cargo.lock",
    optional: true,
    read: (text) => /^name = "jarvis-desktop"\r?\nversion = "([^"]*)"/m.exec(text)?.[1] ?? null,
    write: (text, version) =>
      text.replace(/(^name = "jarvis-desktop"\r?\nversion = )"[^"]*"/m, `$1"${version}"`),
  },
];

export function defaultRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

export function readVersions(root) {
  const versions = {};
  for (const target of targets) {
    const path = join(root, target.file);
    if (!existsSync(path)) {
      if (target.optional) continue;
      throw new Error(`Missing ${target.file}`);
    }
    versions[target.file] = target.read(readFileSync(path, "utf8"));
  }
  return versions;
}

export function applyVersion(root, version) {
  if (!SEMVER.test(version)) {
    throw new Error(`"${version}" is not a version like 1.2.3 or 1.2.3-rc.1`);
  }
  const changed = [];
  for (const target of targets) {
    const path = join(root, target.file);
    if (!existsSync(path)) {
      if (target.optional) continue;
      throw new Error(`Missing ${target.file}`);
    }
    const before = readFileSync(path, "utf8");
    const after = target.write(before, version);
    if (target.read(after) !== version) {
      throw new Error(`Could not update the version in ${target.file}`);
    }
    if (after !== before) {
      writeFileSync(path, after);
      changed.push(target.file);
    }
  }
  return changed;
}

export function checkVersions(root, expected) {
  const versions = readVersions(root);
  const distinct = new Set(Object.values(versions));
  if (distinct.size > 1) {
    const lines = Object.entries(versions).map(([file, value]) => `  ${file}: ${value}`);
    return { ok: false, message: `Versions are out of sync:\n${lines.join("\n")}` };
  }
  const [version] = distinct;
  if (expected && version !== expected) {
    return { ok: false, message: `The app is at ${version}, expected ${expected}` };
  }
  return { ok: true, message: version };
}

function parseArguments(argv) {
  const options = { root: defaultRoot(), check: false, version: null };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--root") options.root = resolve(argv[(index += 1)] ?? "");
    else if (argument === "--check") options.check = true;
    else if (options.version === null) options.version = argument.replace(/^v/, "");
    else throw new Error(`Unexpected argument ${argument}`);
  }
  return options;
}

export function run(argv, log = console.log) {
  const options = parseArguments(argv);
  if (options.check) {
    const result = checkVersions(options.root, options.version);
    if (!result.ok) throw new Error(result.message);
    log(`Version ${result.message} is in sync`);
    return;
  }
  if (!options.version) {
    const result = checkVersions(options.root);
    if (!result.ok) throw new Error(result.message);
    log(result.message);
    return;
  }
  const changed = applyVersion(options.root, options.version);
  log(`Version set to ${options.version}`);
  for (const file of changed) log(`  updated ${file}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
