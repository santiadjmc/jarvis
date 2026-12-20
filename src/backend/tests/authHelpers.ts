import crypto from "node:crypto";
import authService from "../auth/AuthService";
import type { ApiKey, ClientRole, Permission } from "../types/auth";

const ROLE_PERMISSIONS: Record<ClientRole, Permission[]> = {
    admin: ["admin:*", "chat:send", "chat:history", "voice:send", "voice:receive", "tools:execute", "config:read", "config:write", "sessions:manage", "models:switch"],
    user: ["chat:send", "chat:history", "voice:send", "voice:receive"],
    service: ["chat:send", "tools:execute"],
};

export function testKey(name: string, role: ClientRole = "user", permissions: Permission[] = []): ApiKey & { key: string } {
    const key = `jvs_test_${crypto.randomBytes(24).toString("base64url")}`;
    const record = (authService as unknown as { registerKey(input: { name: string; key: string; role: ClientRole; permissions: Permission[] }): ApiKey }).registerKey({
        name, key, role, permissions: permissions.length ? permissions : ROLE_PERMISSIONS[role],
    });
    return { ...record, key };
}
