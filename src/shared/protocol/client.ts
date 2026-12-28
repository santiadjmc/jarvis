import { encodeBearerSubprotocol } from "./bearer";
import { CLOSE_CODES, WS_PATH, WS_SUBPROTOCOL } from "./constants";
import { validateServerMessage } from "./validate";
import { decodeAudioFrame, encodeAudioFrame, type AudioFrame } from "./audio";
import type {
    ClientMessage,
    ConfigResponseMessage,
    ConnectedMessage,
    ErrorMessage,
    ModelSelectResponseMessage,
    ModelsListResponseMessage,
    ModelsProvidersResponseMessage,
    ModelsRolesResponseMessage,
    ModelsSetRoleResponseMessage,
    PongMessage,
    ServerMessage,
    ServerMessageOf,
    SessionDeleteResultMessage,
    SessionRenameResultMessage,
    SessionsListResultMessage,
    HistoryResultMessage,
    DataStatsResponseMessage,
    MemoriesListResponseMessage,
    MemoryDeleteResponseMessage,
    AgendaResponseMessage,
    WeatherResponseMessage,
    ServerMessageType,
    StreamEndMessage,
    SubagentListResponseMessage,
    VoiceCapabilitiesResponseMessage,
    VoiceResponseMessage,
} from "./types";

export interface SocketLike {
    readyState: number;
    binaryType?: string;
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
    addEventListener(type: "open" | "message" | "close" | "error", listener: (event: any) => void): void;
}

export interface SocketInit {
    headers: Record<string, string>;
    protocols: string[];
}

export type SocketFactory = (url: string, init: SocketInit) => SocketLike | Promise<SocketLike>;

export type AuthMode = "header" | "subprotocol";

function hasHeaderCapability(): boolean {
    return typeof process !== "undefined" && !!process.versions?.node;
}

export interface ReconnectOptions {
    initialDelayMs?: number;
    maxDelayMs?: number;
    factor?: number;
    jitter?: number;
    maxAttempts?: number;
}

export interface JarvisClientOptions {
    url: string;
    apiKey?: string;
    authMode?: AuthMode;
    headers?: Record<string, string>;
    socketFactory?: SocketFactory;
    reconnect?: false | ReconnectOptions;
    requestTimeoutMs?: number;
    random?: () => number;
}

export interface CloseInfo {
    code: number;
    reason: string;
    willReconnect: boolean;
}

export interface ReconnectInfo {
    attempt: number;
    delayMs: number;
}

export interface InvalidMessageInfo {
    raw: string;
    error: string;
}

interface LifecycleEvents {
    open: ConnectedMessage;
    close: CloseInfo;
    failure: Error;
    reconnecting: ReconnectInfo;
    invalid: InvalidMessageInfo;
    message: ServerMessage;
    audio: AudioFrame;
}

export type ClientState = "idle" | "connecting" | "open" | "reconnecting" | "closed";

type DistributiveInput<M> = M extends { id: string }
    ? M extends { timestamp: number }
        ? Omit<M, "id" | "timestamp"> & { id?: string; timestamp?: number }
        : Omit<M, "id"> & { id?: string }
    : never;

export type ClientMessageInput = DistributiveInput<ClientMessage>;

interface ResponseMap {
    chat: StreamEndMessage;
    ping: PongMessage;
    config: ConfigResponseMessage;
    speak: VoiceResponseMessage;
    voice_capabilities: VoiceCapabilitiesResponseMessage;
    subagent_list: SubagentListResponseMessage;
    models_providers: ModelsProvidersResponseMessage;
    models_list: ModelsListResponseMessage;
    models_roles: ModelsRolesResponseMessage;
    model_select: ModelSelectResponseMessage;
    models_set_role: ModelsSetRoleResponseMessage;
    sessions_list: SessionsListResultMessage;
    history_get: HistoryResultMessage;
    session_rename: SessionRenameResultMessage;
    session_delete: SessionDeleteResultMessage;
    data_stats: DataStatsResponseMessage;
    memories_list: MemoriesListResponseMessage;
    memory_delete: MemoryDeleteResponseMessage;
    agenda_get: AgendaResponseMessage;
    weather_get: WeatherResponseMessage;
}

export type RequestType = keyof ResponseMap;
export type RequestInput<T extends RequestType> = Extract<ClientMessageInput, { type: T }>;

const RESPONSE_TYPES: Record<RequestType, ServerMessageType> = {
    chat: "stream_end",
    ping: "pong",
    config: "config_response",
    speak: "voice",
    voice_capabilities: "voice_capabilities_response",
    subagent_list: "subagent_list_response",
    models_providers: "models_providers_response",
    models_list: "models_list_response",
    models_roles: "models_roles_response",
    model_select: "model_select_response",
    models_set_role: "models_set_role_response",
    sessions_list: "sessions_list_result",
    history_get: "history_result",
    session_rename: "session_rename_result",
    session_delete: "session_delete_result",
    data_stats: "data_stats_response",
    memories_list: "memories_list_response",
    memory_delete: "memory_delete_response",
    agenda_get: "agenda_response",
    weather_get: "weather_response",
};

const TIMESTAMPED = new Set<string>(["chat", "ping"]);
const FATAL_CLOSE_CODES = new Set<number>([CLOSE_CODES.MISSING_KEY, CLOSE_CODES.FORBIDDEN]);
const OPEN_STATE = 1;

export interface RequestOptions<T extends RequestType = RequestType> {
    timeoutMs?: number;
    signal?: AbortSignal;
    onEvent?: (message: ServerMessage, request: RequestInput<T>) => void;
}

export class ServerError extends Error {
    readonly code: string;
    readonly requestId?: string;

    constructor(readonly frame: ErrorMessage) {
        super(frame.message);
        this.name = "ServerError";
        this.code = frame.code;
        this.requestId = frame.requestId;
    }
}

export class ConnectionClosedError extends Error {
    constructor(readonly code: number, readonly reason: string) {
        super(reason ? `connection closed (${code}): ${reason}` : `connection closed (${code})`);
        this.name = "ConnectionClosedError";
    }
}

export class RequestTimeoutError extends Error {
    constructor(readonly requestId: string, readonly timeoutMs: number) {
        super(`no response to request ${requestId} within ${timeoutMs} ms`);
        this.name = "RequestTimeoutError";
    }
}

export function buildWsUrl(base: string): string {
    const url = new URL(base);
    if (url.protocol === "http:") url.protocol = "ws:";
    else if (url.protocol === "https:") url.protocol = "wss:";
    if (url.pathname === "" || url.pathname === "/") url.pathname = WS_PATH;
    return url.toString();
}

export function backoffDelay(attempt: number, options: ReconnectOptions = {}, random: () => number = Math.random): number {
    const initial = options.initialDelayMs ?? 500;
    const max = options.maxDelayMs ?? 15000;
    const factor = options.factor ?? 2;
    const jitter = options.jitter ?? 0.2;
    const base = Math.min(max, initial * Math.pow(factor, Math.max(0, attempt - 1)));
    const spread = base * jitter;
    return Math.max(0, Math.round(base - spread + random() * spread * 2));
}

export function correlationId(message: ServerMessage): string | undefined {
    switch (message.type) {
        case "pong":
        case "config_response":
        case "digest":
            return message.id;
        case "connected":
        case "google_account_status":
        case "subagent_event":
        case "session_updated":
        case "session_deleted":
        case "proactive_pending":
        case "alert":
        case "alert_update":
        case "alert_pending":
            return undefined;
        default:
            return message.requestId;
    }
}

export const defaultSocketFactory: SocketFactory = async (url, init) => {
    if (typeof process !== "undefined" && process.versions?.node) {
        const mod: any = await import("ws");
        const Impl = mod.WebSocket ?? mod.default?.WebSocket ?? mod.default;
        return new Impl(url, init.protocols, { headers: init.headers }) as SocketLike;
    }
    const Native = (globalThis as any).WebSocket;
    if (!Native) throw new Error("No WebSocket implementation available; pass a socketFactory");
    if (init.headers.Authorization) throw new Error("Browsers cannot set the Authorization header on a WebSocket; use authMode \"subprotocol\" or pass a socketFactory");
    return (init.protocols.length ? new Native(url, init.protocols) : new Native(url)) as SocketLike;
};

interface Pending {
    type: RequestType;
    message: ClientMessage;
    resolve: (message: ServerMessage) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout> | null;
    onEvent?: (message: ServerMessage, request: any) => void;
    cleanup: () => void;
}

type Listener = (payload: any) => void;

export class JarvisClient {
    private readonly options: JarvisClientOptions;
    private readonly random: () => number;
    private readonly listeners = new Map<string, Set<Listener>>();
    private readonly pending = new Map<string, Pending>();
    private socket: SocketLike | null = null;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private attempt = 0;
    private everOpened = false;
    private closedByUser = false;
    private currentState: ClientState = "idle";
    private connectedInfo: ConnectedMessage | null = null;

    constructor(options: JarvisClientOptions) {
        this.options = options;
        this.random = options.random ?? Math.random;
    }

    get state(): ClientState {
        return this.currentState;
    }

    get connected(): ConnectedMessage | null {
        return this.connectedInfo;
    }

    connect(): Promise<ConnectedMessage> {
        if (this.currentState === "open" && this.connectedInfo) return Promise.resolve(this.connectedInfo);
        if (this.currentState === "connecting" || this.currentState === "reconnecting") {
            return new Promise((resolve, reject) => {
                const offOpen = this.on("open", (msg) => { offOpen(); offClose(); resolve(msg); });
                const offClose = this.on("close", (info) => { offOpen(); offClose(); reject(new ConnectionClosedError(info.code, info.reason)); });
            });
        }
        this.closedByUser = false;
        this.everOpened = false;
        this.attempt = 0;
        return this.openSocket();
    }

    close(code = 1000, reason = ""): void {
        this.closedByUser = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.failPending(new Error("client closed"));
        const socket = this.socket;
        if (socket) {
            try { socket.close(code, reason); } catch { this.socket = null; }
        }
        if (!socket) this.currentState = "closed";
    }

    on<T extends ServerMessageType>(type: T, listener: (message: ServerMessageOf<T>) => void): () => void;
    on<E extends keyof LifecycleEvents>(type: E, listener: (payload: LifecycleEvents[E]) => void): () => void;
    on(type: string, listener: Listener): () => void {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener);
        return () => { set!.delete(listener); };
    }

    once<T extends ServerMessageType>(type: T, listener: (message: ServerMessageOf<T>) => void): () => void {
        const off = this.on(type, (message) => {
            off();
            listener(message);
        });
        return off;
    }

    send(input: ClientMessageInput): ClientMessage {
        const socket = this.socket;
        if (!socket || socket.readyState !== OPEN_STATE || this.currentState !== "open") {
            throw new Error("WebSocket is not open");
        }
        const message = this.finalize(input);
        socket.send(JSON.stringify(message));
        return message;
    }

    sendAudio(requestId: string, seq: number, payload: Uint8Array): void {
        const socket = this.socket;
        if (!socket || socket.readyState !== OPEN_STATE || this.currentState !== "open") {
            throw new Error("WebSocket is not open");
        }
        socket.send(encodeAudioFrame({ requestId, seq, payload }));
    }

    request<T extends RequestType>(input: RequestInput<T>, options: RequestOptions<T> = {}): Promise<ResponseMap[T]> {
        const message = this.finalize(input as ClientMessageInput);
        const type = message.type as T;
        const expected = RESPONSE_TYPES[type];
        const timeoutMs = options.timeoutMs ?? this.options.requestTimeoutMs ?? 60000;

        return new Promise<ResponseMap[T]>((resolve, reject) => {
            const socket = this.socket;
            if (!socket || socket.readyState !== OPEN_STATE || this.currentState !== "open") {
                reject(new Error("WebSocket is not open"));
                return;
            }
            const id = message.id;
            let abortListener: (() => void) | null = null;
            const entry: Pending = {
                type,
                message,
                timer: null,
                onEvent: options.onEvent,
                resolve: (frame) => {
                    if (frame.type === "error") {
                        entry.cleanup();
                        reject(new ServerError(frame));
                        return;
                    }
                    if (frame.type !== expected) {
                        options.onEvent?.(frame, input);
                        return;
                    }
                    if (frame.type === "voice" && !frame.final) {
                        options.onEvent?.(frame, input);
                        return;
                    }
                    entry.cleanup();
                    resolve(frame as ResponseMap[T]);
                },
                reject: (error) => {
                    entry.cleanup();
                    reject(error);
                },
                cleanup: () => {
                    if (entry.timer) clearTimeout(entry.timer);
                    entry.timer = null;
                    this.pending.delete(id);
                    if (abortListener && options.signal) options.signal.removeEventListener("abort", abortListener);
                },
            };
            this.pending.set(id, entry);
            if (timeoutMs > 0) {
                entry.timer = setTimeout(() => entry.reject(new RequestTimeoutError(id, timeoutMs)), timeoutMs);
            }
            if (options.signal) {
                if (options.signal.aborted) {
                    entry.reject(new Error("request aborted"));
                    return;
                }
                abortListener = () => {
                    try { this.send({ type: "cancel", requestId: id }); } catch { }
                    entry.reject(new Error("request aborted"));
                };
                options.signal.addEventListener("abort", abortListener, { once: true });
            }
            try {
                socket.send(JSON.stringify(message));
            } catch (err) {
                entry.reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    }

    private finalize(input: ClientMessageInput): ClientMessage {
        const withId = { ...input, id: input.id ?? crypto.randomUUID() } as Record<string, unknown>;
        if (TIMESTAMPED.has(input.type) && withId.timestamp === undefined) withId.timestamp = Date.now();
        return withId as unknown as ClientMessage;
    }

    private emit<E extends keyof LifecycleEvents | ServerMessageType>(type: E, payload: unknown): void {
        const set = this.listeners.get(type);
        if (!set) return;
        for (const listener of Array.from(set)) {
            try {
                listener(payload);
            } catch (err) {
                queueMicrotask(() => { throw err; });
            }
        }
    }

    private authMode(): AuthMode {
        if (this.options.authMode) return this.options.authMode;
        if (this.options.socketFactory) return "header";
        return hasHeaderCapability() ? "header" : "subprotocol";
    }

    private socketInit(): SocketInit {
        const headers: Record<string, string> = { ...(this.options.headers ?? {}) };
        const protocols: string[] = [];
        const key = this.options.apiKey;
        if (key) {
            if (this.authMode() === "subprotocol") {
                protocols.push(WS_SUBPROTOCOL, encodeBearerSubprotocol(key));
            } else {
                headers.Authorization = `Bearer ${key}`;
            }
        }
        return { headers, protocols };
    }

    private async openSocket(): Promise<ConnectedMessage> {
        this.currentState = this.everOpened ? "reconnecting" : "connecting";
        const factory = this.options.socketFactory ?? defaultSocketFactory;
        let socket: SocketLike;
        try {
            socket = await factory(this.options.url, this.socketInit());
        } catch (err) {
            const error = err instanceof Error ? err : new Error(String(err));
            this.handleClose(1006, error.message);
            throw error;
        }
        this.socket = socket;
        if ("binaryType" in socket) socket.binaryType = "arraybuffer";

        return new Promise<ConnectedMessage>((resolve, reject) => {
            let settled = false;

            socket.addEventListener("message", (event) => {
                if (socket !== this.socket) return;
                if (typeof event.data !== "string") {
                    this.handleBinary(event.data);
                    return;
                }
                const frame = this.parse(event.data);
                if (!frame) return;
                if (frame.type === "connected" && !settled) {
                    settled = true;
                    this.attempt = 0;
                    this.everOpened = true;
                    this.connectedInfo = frame;
                    this.currentState = "open";
                    resolve(frame);
                    this.emit("open", frame);
                }
                this.dispatch(frame);
            });

            socket.addEventListener("error", (event) => {
                if (socket !== this.socket) return;
                const cause = event?.error ?? event;
                const error = cause instanceof Error ? cause : new Error(String(event?.message ?? "WebSocket error"));
                this.emit("failure", error);
            });

            socket.addEventListener("close", (event) => {
                if (socket !== this.socket) return;
                this.socket = null;
                const code = typeof event.code === "number" ? event.code : 1006;
                const reason = typeof event.reason === "string" ? event.reason : "";
                if (!settled) {
                    settled = true;
                    reject(new ConnectionClosedError(code, reason));
                }
                this.handleClose(code, reason);
            });
        });
    }

    private handleBinary(data: unknown): void {
        let bytes: Uint8Array | null = null;
        if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
        else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (!bytes) return;
        const decoded = decodeAudioFrame(bytes);
        if (!decoded.ok) {
            this.emit("invalid", { raw: "<binary>", error: decoded.error } satisfies InvalidMessageInfo);
            return;
        }
        this.emit("audio", decoded.frame);
    }

    private parse(raw: string): ServerMessage | null {
        let json: unknown;
        try {
            json = JSON.parse(raw);
        } catch {
            this.emit("invalid", { raw, error: "not valid JSON" } satisfies InvalidMessageInfo);
            return null;
        }
        const result = validateServerMessage(json);
        if (!result.success) {
            this.emit("invalid", { raw, error: result.error } satisfies InvalidMessageInfo);
            return null;
        }
        return result.data;
    }

    private dispatch(frame: ServerMessage): void {
        const id = correlationId(frame);
        if (id) {
            const entry = this.pending.get(id);
            if (entry) entry.resolve(frame);
        }
        this.emit(frame.type, frame);
        this.emit("message", frame);
    }

    private failPending(error: Error): void {
        for (const entry of Array.from(this.pending.values())) entry.reject(error);
    }

    private handleClose(code: number, reason: string): void {
        this.connectedInfo = null;
        this.failPending(new ConnectionClosedError(code, reason));
        const reconnect = this.options.reconnect === false ? null : this.options.reconnect ?? {};
        const maxAttempts = reconnect?.maxAttempts ?? Infinity;
        const willReconnect = !this.closedByUser
            && this.everOpened
            && reconnect !== null
            && !FATAL_CLOSE_CODES.has(code)
            && this.attempt < maxAttempts;
        this.currentState = willReconnect ? "reconnecting" : "closed";
        this.emit("close", { code, reason, willReconnect } satisfies CloseInfo);
        if (willReconnect) this.scheduleReconnect();
    }

    private scheduleReconnect(): void {
        this.attempt += 1;
        const reconnect = this.options.reconnect || {};
        const delayMs = backoffDelay(this.attempt, reconnect, this.random);
        this.emit("reconnecting", { attempt: this.attempt, delayMs } satisfies ReconnectInfo);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.closedByUser) return;
            this.openSocket().catch(() => undefined);
        }, delayMs);
    }
}
