import { MASTER_KEY } from "./claudeCliEnv";
import assert from "node:assert/strict";
import { JarvisClient, type ServerMessage, type ServerMessageType } from "../../shared/protocol";
import Server from "../server";
import { registerMessageHandlers } from "../server/ws/registerHandlers";

export { MASTER_KEY };

export interface Rig {
    server: Server;
    url: string;
    stop(): Promise<void>;
}

export async function startRig(): Promise<Rig> {
    registerMessageHandlers();
    const server = new Server(0, "127.0.0.1");
    await server.start();
    const address = server.getHttpServer()!.address();
    assert.ok(address && typeof address === "object");
    return { server, url: `ws://127.0.0.1:${address.port}/ws`, stop: () => server.stop() };
}

export async function openClient(url: string, opts: { key?: string; type?: string; features?: string[]; hello?: boolean } = {}) {
    const client = new JarvisClient({ url, apiKey: opts.key ?? MASTER_KEY, reconnect: false, requestTimeoutMs: 20000 });
    const frames: ServerMessage[] = [];
    const invalid: string[] = [];
    client.on("message", m => { frames.push(m); });
    client.on("invalid", i => { invalid.push(`${i.error}: ${i.raw}`); });
    const connected = await client.connect();
    const deviceId = `dev-${crypto.randomUUID()}`;
    if (opts.hello !== false) {
        client.send({ type: "device_hello", deviceId, deviceName: opts.type ?? "desktop", deviceType: opts.type ?? "desktop", capabilities: [], ...(opts.features ? { features: opts.features } : {}) });
        await client.request({ type: "ping" });
    }
    const waitFor = <T extends ServerMessageType>(type: T, predicate?: (m: Extract<ServerMessage, { type: T }>) => boolean, timeoutMs = 8000) =>
        new Promise<Extract<ServerMessage, { type: T }>>((resolve, reject) => {
            const existing = frames.find(f => f.type === type && (!predicate || predicate(f as any)));
            if (existing) return resolve(existing as any);
            const timer = setTimeout(() => { off(); reject(new Error(`timed out waiting for ${type}`)); }, timeoutMs);
            const off = client.on("message", m => {
                if (m.type === type && (!predicate || predicate(m as any))) {
                    clearTimeout(timer);
                    off();
                    resolve(m as any);
                }
            });
        });
    return { client, frames, invalid, connected, deviceId, waitFor };
}


export type Peer = Awaited<ReturnType<typeof openClient>>;

export async function chatTool(s: Peer, tool: string, args: Record<string, unknown>) {
    return s.client.request({ type: "chat", sessionId: `aw-${crypto.randomUUID()}`, content: `@@tool ${JSON.stringify({ tool, args })}@@` });
}
