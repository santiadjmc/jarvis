export interface ApiKey {
    id: string;
    keyHash: string;
    name: string;
    role: ClientRole;
    permissions: Permission[];
    createdAt: number;
}

export type ClientRole = "user" | "admin" | "service";

export type Permission =
    | "chat:send"
    | "chat:history"
    | "voice:send"
    | "voice:receive"
    | "tools:execute"
    | "config:read"
    | "config:write"
    | "admin:*"
    | "sessions:manage"
    | "models:switch";

export interface AuthResult {
    success: boolean;
    apiKeyId?: string;
    role?: ClientRole;
    permissions?: Permission[];
    error?: string;
}
