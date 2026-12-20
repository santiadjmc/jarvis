import { v4 as uuid } from "uuid";
import crypto from "crypto";
import type { ApiKey, AuthResult, ClientRole, Permission } from "../types/auth";
import Log from "../Log";

class AuthService {
    private apiKeys = new Map<string, ApiKey>();

    constructor() {
        this.loadFromEnv();
    }

    private loadFromEnv(): void {
        const masterKey = process.env.JARVIS_MASTER_KEY;
        if (!masterKey) return;
        if (masterKey === "jvs_change_me_this_is_the_admin_key") {
            Log.error("Refusing to load JARVIS_MASTER_KEY: it still has the placeholder value from .env.example. Set a unique secret or remove the variable.");
            return;
        }
        if (masterKey.length < 32) {
            Log.warn("JARVIS_MASTER_KEY is shorter than 32 characters; use a long random secret (e.g. openssl rand -hex 32)");
        }
        this.registerKey({
            name: "master",
            key: masterKey,
            role: "admin",
            permissions: ["admin:*", "chat:send", "chat:history", "voice:send", "voice:receive", "tools:execute", "config:read", "config:write", "sessions:manage", "models:switch"],
        });
        Log.info("Master API key loaded from environment");
    }

    private registerKey(input: { name: string; key: string; role: ClientRole; permissions: Permission[] }): ApiKey | null {
        const id = uuid();
        const keyHash = this.hashKey(input.key);
        if (this.hasHash(keyHash)) return null;
        const apiKey: ApiKey = {
            id,
            keyHash,
            name: input.name,
            role: input.role,
            permissions: input.permissions,
            createdAt: Date.now(),
        };
        this.apiKeys.set(id, apiKey);
        return apiKey;
    }

    private hasHash(hash: string): boolean {
        for (const apiKey of this.apiKeys.values()) {
            if (this.hashesEqual(apiKey.keyHash, hash)) return true;
        }
        return false;
    }

    validateApiKey(key: string): AuthResult {
        const keyHash = this.hashKey(key);
        let matched: ApiKey | null = null;

        for (const apiKey of this.apiKeys.values()) {
            if (this.hashesEqual(apiKey.keyHash, keyHash)) matched = apiKey;
        }

        if (!matched) return { success: false, error: "Invalid API key" };
        return {
            success: true,
            apiKeyId: matched.id,
            role: matched.role,
            permissions: matched.permissions,
        };
    }

    defaultOwnerId(): string {
        for (const k of this.apiKeys.values()) {
            if (k.role === "admin") return k.id;
        }
        return "default";
    }

    hasPermission(keyId: string, permission: Permission): boolean {
        const apiKey = this.apiKeys.values();
        for (const k of apiKey) {
            if (k.id === keyId) {
                if (k.permissions.includes("admin:*")) return true;
                return k.permissions.includes(permission);
            }
        }
        return false;
    }

    private hashKey(key: string): string {
        return crypto.createHash("sha256").update(key).digest("hex");
    }

    private hashesEqual(a: string, b: string): boolean {
        const bufA = Buffer.from(a, "hex");
        const bufB = Buffer.from(b, "hex");
        if (bufA.length !== bufB.length) return false;
        return crypto.timingSafeEqual(bufA, bufB);
    }
}

const authService = new AuthService();
export default authService;
