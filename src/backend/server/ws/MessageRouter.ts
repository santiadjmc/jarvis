import { v4 as uuid } from "uuid";
import type { WebSocket } from "ws";
import type { AuthenticatedClient } from "../../types/ws";
import type { ServerMessage, ValidatedClientMessage } from "../../../shared/protocol";
import connectionManager from "./ConnectionManager";
import streamManager from "./StreamManager";
import authService from "../../auth/AuthService";
import Log from "../../Log";
import { checkChatSpeech } from "../../voice/voiceHandlers";

type MessageHandler = (client: AuthenticatedClient, message: ValidatedClientMessage) => Promise<void> | void;
type BinaryHandler = (client: AuthenticatedClient, data: Buffer) => Promise<void> | void;

class MessageRouter {
    private handlers = new Map<string, MessageHandler>();
    private binaryHandler: BinaryHandler | null = null;
    private aiHandler: ((client: AuthenticatedClient, message: any) => Promise<void>) | null = null;

    register(type: string, handler: MessageHandler): void {
        this.handlers.set(type, handler);
    }

    setBinaryHandler(handler: BinaryHandler): void {
        this.binaryHandler = handler;
    }

    setAIHandler(handler: (client: AuthenticatedClient, message: any) => Promise<void>): void {
        this.aiHandler = handler;
    }

    async route(client: AuthenticatedClient, message: ValidatedClientMessage): Promise<void> {
        const handler = this.handlers.get(message.type);
        if (handler) {
            try {
                await handler(client, message);
            } catch (err: any) {
                Log.error("Message handler error", err);
                this.sendError(client.ws, "HANDLER_ERROR", "Internal error processing message", (message as any).id);
            }
            return;
        }

        if (message.type === "chat" && this.aiHandler) {
            if (!authService.hasPermission(client.apiKeyId, "chat:send")) {
                Log.warn("Chat rejected: missing chat:send permission", { clientId: client.id, role: client.role });
                this.sendError(client.ws, "PERMISSION_DENIED", "This API key is not allowed to send chat messages.", message.id);
                return;
            }
            if (message.speak === true) {
                const refusal = await checkChatSpeech(client, message.speech);
                if (refusal) {
                    this.sendError(client.ws, refusal.code, refusal.message, message.id);
                    return;
                }
            }
            try {
                await this.aiHandler(client, message);
            } catch (err: any) {
                Log.error("AI handler error", err);
                this.sendError(client.ws, "AI_ERROR", "Error processing chat message", message.id);
            }
            return;
        }

        Log.warn("Unhandled message type", { type: message.type, clientId: client.id });
        this.sendError(client.ws, "UNKNOWN_TYPE", `No handler for message type: ${message.type}`, (message as any).id);
    }

    async routeBinary(client: AuthenticatedClient, data: Buffer): Promise<void> {
        if (!this.binaryHandler) {
            this.sendError(client.ws, "INVALID_BINARY", "This server does not accept binary messages.");
            return;
        }
        try {
            await this.binaryHandler(client, data);
        } catch (err: any) {
            Log.error("Binary handler error", err);
            this.sendError(client.ws, "VOICE_ERROR", "Error processing audio data");
        }
    }

    sendToClient(clientId: string, message: ServerMessage): void {
        const client = connectionManager.get(clientId);
        if (client && client.ws.readyState === 1) {
            client.ws.send(JSON.stringify(message));
        }
    }

    private sendError(ws: WebSocket, code: string, message: string, requestId?: string): void {
        if (ws.readyState === 1) {
            ws.send(JSON.stringify({
                type: "error",
                id: uuid(),
                code,
                message,
                requestId,
            }));
        }
    }
}

const messageRouter = new MessageRouter();
export default messageRouter;
