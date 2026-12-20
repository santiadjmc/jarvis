import { ClientMessageSchema } from "./client.schemas";
import { ServerMessageSchema } from "./server.schemas";
import type { ServerMessage, ValidatedClientMessage } from "./types";

export type ValidationResult<T> = { success: true; data: T } | { success: false; error: string };

function formatIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string {
    return issues.map(i => `${i.path.map(String).join(".")}: ${i.message}`).join("; ");
}

export function validateMessage(raw: unknown): ValidationResult<ValidatedClientMessage> {
    const result = ClientMessageSchema.safeParse(raw);
    if (result.success) return { success: true, data: result.data };
    return { success: false, error: formatIssues(result.error.issues) };
}

export function validateServerMessage(raw: unknown): ValidationResult<ServerMessage> {
    const result = ServerMessageSchema.safeParse(raw);
    if (result.success) return { success: true, data: result.data };
    return { success: false, error: formatIssues(result.error.issues) };
}
