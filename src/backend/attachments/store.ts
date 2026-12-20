import { randomUUID } from "crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "fs/promises";
import { join } from "path";
import { dataDir } from "../agent/Subagent/agentRegistry";
import Log from "../Log";
import { attachmentLimits } from "./limits";
import { safeName } from "./mime";

export interface StoredAttachment {
    ref: string;
    name: string;
    mime: string;
    size: number;
    createdAt: number;
}

const REF_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isValidRef(ref: unknown): ref is string {
    return typeof ref === "string" && REF_PATTERN.test(ref);
}

export function attachmentsDir(): string {
    return join(dataDir(), "attachments");
}

function dataPath(ref: string): string {
    return join(attachmentsDir(), ref);
}

function metaPath(ref: string): string {
    return join(attachmentsDir(), `${ref}.json`);
}

export async function saveAttachment(data: Buffer, info: { name: string; mime: string }): Promise<StoredAttachment> {
    const dir = attachmentsDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const meta: StoredAttachment = { ref: randomUUID(), name: safeName(info.name), mime: info.mime, size: data.length, createdAt: Date.now() };
    await writeFile(dataPath(meta.ref), data, { mode: 0o600 });
    await writeFile(metaPath(meta.ref), JSON.stringify(meta), { mode: 0o600 });
    return meta;
}

export async function getAttachmentMeta(ref: string): Promise<StoredAttachment | null> {
    if (!isValidRef(ref)) return null;
    try {
        const parsed = JSON.parse(await readFile(metaPath(ref), "utf-8")) as StoredAttachment;
        return parsed && parsed.ref === ref ? parsed : null;
    } catch {
        return null;
    }
}

export async function readAttachment(ref: string): Promise<{ meta: StoredAttachment; data: Buffer } | null> {
    const meta = await getAttachmentMeta(ref);
    if (!meta) return null;
    try {
        return { meta, data: await readFile(dataPath(ref)) };
    } catch {
        return null;
    }
}

export function attachmentFilePath(ref: string): string | null {
    return isValidRef(ref) ? dataPath(ref) : null;
}

export async function pruneAttachments(isReferenced: (ref: string) => boolean, now = Date.now()): Promise<number> {
    const { retentionMs } = attachmentLimits();
    let names: string[];
    try {
        names = await readdir(attachmentsDir());
    } catch {
        return 0;
    }
    let removed = 0;
    const refs = new Set<string>();
    for (const file of names) {
        const ref = file.endsWith(".json") ? file.slice(0, -5) : file;
        if (isValidRef(ref)) refs.add(ref);
    }
    for (const ref of refs) {
        try {
            const info = await stat(dataPath(ref)).catch(() => null);
            const meta = await getAttachmentMeta(ref);
            const created = meta?.createdAt ?? info?.mtimeMs ?? 0;
            if (now - created < retentionMs) continue;
            if (isReferenced(ref)) continue;
            await rm(dataPath(ref), { force: true });
            await rm(metaPath(ref), { force: true });
            removed++;
        } catch (err: any) {
            Log.warn("Attachment prune failed", { ref, error: err.message });
        }
    }
    return removed;
}
