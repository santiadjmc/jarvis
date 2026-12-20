const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const TAURI_ORIGINS = new Set(["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"]);

export function originAllowed(origin: string): boolean {
    if (LOCALHOST_ORIGIN.test(origin) || TAURI_ORIGINS.has(origin.toLowerCase())) return true;
    const configured = (process.env.CORS_ORIGINS || "")
        .split(",")
        .map(o => o.trim())
        .filter(Boolean);
    return configured.includes("*") || configured.includes(origin);
}
