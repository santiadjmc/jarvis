import { v4 as uuid } from "uuid";
import type { SpeechOptions as WireSpeechOptions, TtsCancelMessage, TtsRequestMessage, VoiceCapabilitiesMessage } from "../../shared/protocol";
import Log from "../Log";
import authService from "../auth/AuthService";
import connectionManager from "../server/ws/ConnectionManager";
import type { AuthenticatedClient } from "../types/ws";
import speechManager, { type SpeechSession } from "./SpeechStreamer";
import voiceRegistry from "./registry";
import { normalizeLanguage } from "./language";
import type { TtsEngine } from "./types";

function reply(client: AuthenticatedClient, payload: Record<string, unknown>): void {
    connectionManager.send(client.id, JSON.stringify(payload));
}

function replyError(client: AuthenticatedClient, code: string, message: string, requestId?: string): void {
    reply(client, { type: "error", id: uuid(), code, message, ...(requestId ? { requestId } : {}) });
}

type Prepared = { engine: TtsEngine; format: NonNullable<WireSpeechOptions["format"]> } | { code: string; message: string };

async function prepareSpeech(client: AuthenticatedClient, speech: WireSpeechOptions | undefined, defaultFormat: "pcm_s16le"): Promise<Prepared> {
    if (!authService.hasPermission(client.apiKeyId, "voice:receive")) {
        Log.warn("Speech output rejected: missing voice:receive permission", { clientId: client.id, role: client.role });
        return { code: "PERMISSION_DENIED", message: "This API key is not allowed to receive speech." };
    }
    const resolved = await voiceRegistry.resolveTts(speech?.engine);
    if (!("engine" in resolved)) return { code: resolved.code, message: resolved.message };
    const format = speech?.format ?? defaultFormat;
    if (!resolved.engine.formats.includes(format)) {
        return { code: "AUDIO_FORMAT_UNSUPPORTED", message: `Engine ${resolved.engine.id} can produce ${resolved.engine.formats.join(", ")}, not ${format}.` };
    }
    return { engine: resolved.engine, format };
}

export async function checkChatSpeech(client: AuthenticatedClient, speech: WireSpeechOptions | undefined): Promise<{ code: string; message: string } | null> {
    const prepared = await prepareSpeech(client, speech, "pcm_s16le");
    return "engine" in prepared ? null : prepared;
}

export function beginChatSpeech(client: AuthenticatedClient, requestId: string, speech: WireSpeechOptions | undefined): SpeechSession | null {
    if (!authService.hasPermission(client.apiKeyId, "voice:receive")) return null;
    const engine = voiceRegistry.getTtsEngine(speech?.engine);
    if (!engine) return null;
    const format = speech?.format ?? "pcm_s16le";
    if (!engine.formats.includes(format)) return null;
    const session = speechManager.start(client.id, requestId, engine, { voice: speech?.voice, language: normalizeLanguage(speech?.language), format, sampleRate: speech?.sampleRate }, "end");
    return typeof session === "string" ? null : session;
}

export async function handleTtsRequest(client: AuthenticatedClient, message: TtsRequestMessage): Promise<void> {
    const requestId = message.requestId;
    const prepared = await prepareSpeech(client, { engine: message.engine, format: message.format, language: message.language }, "pcm_s16le");
    if (!("engine" in prepared)) {
        replyError(client, prepared.code, prepared.message, requestId);
        return;
    }
    const session = speechManager.start(client.id, requestId, prepared.engine, { voice: message.voice, language: normalizeLanguage(message.language), format: prepared.format, sampleRate: message.sampleRate }, "frame");
    if (session === "duplicate") {
        replyError(client, "DUPLICATE_REQUEST", "A speech request with this id is already active.", requestId);
        return;
    }
    if (session === "busy") {
        replyError(client, "RATE_LIMITED", "Too many speech requests are active on this connection.", requestId);
        return;
    }
    session.enqueueText(message.text);
    session.finish();
}

export function handleTtsCancel(client: AuthenticatedClient, message: TtsCancelMessage): void {
    if (!authService.hasPermission(client.apiKeyId, "voice:receive")) {
        replyError(client, "PERMISSION_DENIED", "This API key is not allowed to control speech.", message.requestId);
        return;
    }
    speechManager.cancel(message.requestId, client.id, message.playedMs);
}

export async function handleVoiceCapabilities(client: AuthenticatedClient, message: VoiceCapabilitiesMessage): Promise<void> {
    const stt = authService.hasPermission(client.apiKeyId, "voice:send");
    const tts = authService.hasPermission(client.apiKeyId, "voice:receive");
    if (!stt && !tts) {
        replyError(client, "PERMISSION_DENIED", "This API key is not allowed to use voice.", message.id);
        return;
    }
    const capabilities = await voiceRegistry.capabilities({ stt, tts });
    reply(client, { type: "voice_capabilities_response", id: uuid(), requestId: message.id, ...capabilities });
}
