import { WS_BEARER_SUBPROTOCOL_PREFIX } from "./constants";

const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function encodeBearerSubprotocol(key: string): string {
    const bytes = new TextEncoder().encode(key);
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `${WS_BEARER_SUBPROTOCOL_PREFIX}${encoded}`;
}

export function decodeBearerSubprotocol(token: string): string | null {
    if (!token.startsWith(WS_BEARER_SUBPROTOCOL_PREFIX)) return null;
    const encoded = token.slice(WS_BEARER_SUBPROTOCOL_PREFIX.length);
    if (!encoded || !BASE64URL.test(encoded) || encoded.length % 4 === 1) return null;
    try {
        const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
        const key = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return key || null;
    } catch {
        return null;
    }
}
