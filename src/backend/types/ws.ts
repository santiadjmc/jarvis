import type { WebSocket } from "ws";

export type ClientRole = "user" | "admin" | "service";

export interface AuthenticatedClient {
    id: string;
    ws: WebSocket;
    apiKeyId: string;
    role: ClientRole;
    connectedAt: number;
    lastActivityAt: number;
    isAlive: boolean;
    metadata: Record<string, unknown>;
}

export interface ActiveStream {
    requestId: string;
    clientId: string;
    sessionId: string;
    model: string;
    startedAt: number;
    lastActivityAt: number;
    abortController: AbortController;
    fullResponse: string;
}
