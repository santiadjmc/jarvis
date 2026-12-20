import { spawn } from "child_process";
import { createWriteStream } from "fs";
import { mkdir, readdir, rename, rm, stat } from "fs/promises";
import { join } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { modelDir, voiceModelsRoot, type ModelSpec } from "./models";
import type { FetchFn } from "./types";

export interface DownloadOptions {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: FetchFn;
    extract?: (archive: string, into: string) => Promise<void>;
    onProgress?: (receivedBytes: number, totalBytes: number) => void;
}

export function extractTarBz2(archive: string, into: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn("tar", ["-xjf", archive, "-C", into], { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
        child.on("error", (err) => reject(new Error(`could not run tar: ${err.message}`)));
        child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`tar exited with code ${code}: ${stderr.slice(0, 300)}`)));
    });
}

export async function isInstalled(spec: ModelSpec, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    try {
        const entries = await readdir(modelDir(spec.kind, spec.name, env));
        return entries.length > 0;
    } catch {
        return false;
    }
}

export async function downloadModel(spec: ModelSpec, options: DownloadOptions = {}): Promise<{ path: string; alreadyInstalled: boolean }> {
    const env = options.env ?? process.env;
    const target = modelDir(spec.kind, spec.name, env);
    if (await isInstalled(spec, env)) return { path: target, alreadyInstalled: true };

    const root = voiceModelsRoot(env);
    const parts = join(root, ".downloads");
    const typeDir = join(root, spec.kind);
    await mkdir(parts, { recursive: true });
    await mkdir(typeDir, { recursive: true });
    const archive = join(parts, `${spec.archive}.tar.bz2`);
    const partial = `${archive}.part`;
    const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));

    try {
        const res = await fetchImpl(spec.url, { redirect: "follow" });
        if (!res.ok || !res.body) throw new Error(`download failed: ${spec.url} answered ${res.status}`);
        const total = Number(res.headers.get("content-length") ?? 0);
        let received = 0;
        const source = Readable.fromWeb(res.body as any);
        source.on("data", (chunk: Buffer) => {
            received += chunk.length;
            options.onProgress?.(received, total);
        });
        await pipeline(source, createWriteStream(partial));
        await rename(partial, archive);
        await (options.extract ?? extractTarBz2)(archive, typeDir);
        const extracted = await stat(join(typeDir, spec.archive)).catch(() => null);
        if (!extracted?.isDirectory()) throw new Error(`the archive did not contain the expected folder ${spec.archive}`);
        return { path: target, alreadyInstalled: false };
    } finally {
        await rm(partial, { force: true });
        await rm(archive, { force: true });
    }
}
