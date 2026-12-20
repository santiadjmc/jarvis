import conversationManager from "../ai/ConversationManager";
import { repos } from "../db/repositories";
import Log from "../Log";
import { pruneAttachments } from "./store";

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export function attachmentInUse(ref: string): boolean {
    if (conversationManager.usesImageRef(ref)) return true;
    try {
        return repos().conversations.imageRefInUse(ref);
    } catch {
        return true;
    }
}

export async function runAttachmentPrune(now = Date.now()): Promise<number> {
    const removed = await pruneAttachments(attachmentInUse, now);
    if (removed > 0) Log.info("Pruned unreferenced attachments", { removed });
    return removed;
}

export function startAttachmentRetention(): () => void {
    const run = () => { runAttachmentPrune().catch(err => Log.warn("Attachment prune failed", { error: err?.message })); };
    run();
    const timer = setInterval(run, PRUNE_INTERVAL_MS);
    timer.unref();
    return () => clearInterval(timer);
}
