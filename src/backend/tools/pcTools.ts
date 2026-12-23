import type { ToolResult, ToolSpec } from "./types";

const deviceParam = {
    type: "string",
    description: "Target device id or name from list_devices. Omit to run on the device that sent the request.",
};

const unsupported = (name: string): ToolResult => {
    return { success: false, data: null, error: `${name} cannot be executed on the server; it runs on the user's computer.` };
};

const pcMedia: ToolSpec = {
    name: "pc_media",
    description: "Control media playback on the user's computer (Linux, any MPRIS player such as Spotify, VLC, Firefox or Chrome). Actions: list (running players), status (what is playing now: title, artist, album, position, length), play, pause, play_pause, stop, next, previous, seek. For seek pass offsetSeconds to skip relative to now (negative goes back) or positionSeconds to jump to an absolute point. If several players are running and none is named, the one that is playing is used.",
    category: "utility",
    requiresApproval: false,
    timeoutMs: 20000,
    runtime: "device",
    capability: "pc:media",
    parameters: {
        type: "object",
        properties: {
            device: deviceParam,
            action: {
                type: "string",
                enum: ["list", "status", "play", "pause", "play_pause", "stop", "next", "previous", "seek"],
                description: "What to do",
            },
            player: { type: "string", description: "Player name or part of it, as shown by list (e.g. spotify, vlc, firefox). Optional." },
            offsetSeconds: { type: "number", description: "For seek: seconds to move relative to the current position" },
            positionSeconds: { type: "number", description: "For seek: absolute position in seconds" },
        },
        required: ["action"],
    },
    async execute() {
        return unsupported("pc_media");
    },
};

const pcVolume: ToolSpec = {
    name: "pc_volume",
    description: "Read or change the main speaker volume on the user's computer (Linux, PipeWire or PulseAudio). Actions: get (level and mute state), set (level 0-100), change (add a signed delta in percentage points, e.g. -10), mute, unmute, toggle_mute. Always returns the resulting level and mute state.",
    category: "utility",
    requiresApproval: false,
    timeoutMs: 20000,
    runtime: "device",
    capability: "pc:volume",
    parameters: {
        type: "object",
        properties: {
            device: deviceParam,
            action: {
                type: "string",
                enum: ["get", "set", "change", "mute", "unmute", "toggle_mute"],
                description: "What to do",
            },
            level: { type: "number", description: "For set: target volume from 0 to 100" },
            delta: { type: "number", description: "For change: percentage points to add (negative lowers the volume)" },
        },
        required: ["action"],
    },
    async execute() {
        return unsupported("pc_volume");
    },
};

const pcLockScreen: ToolSpec = {
    name: "pc_lock_screen",
    description: "Lock the screen of the user's computer (Linux). The user has to enter their password to get back in. Requires user approval.",
    category: "system",
    requiresApproval: true,
    timeoutMs: 20000,
    runtime: "device",
    capability: "pc:lock_screen",
    parameters: {
        type: "object",
        properties: { device: deviceParam },
    },
    async execute() {
        return unsupported("pc_lock_screen");
    },
};

const pcWindows: ToolSpec = {
    name: "pc_windows",
    description: "List and manage the open windows on the user's computer (Linux, KDE Plasma only). Actions: list (id, title, app class and state of every window), focus, minimize, maximize, restore (back to normal size and un-minimized), close. For everything except list pass the window id from list, or title as text to match against the window title or app class (case-insensitive, must match exactly one window; the error lists the candidates when it matches several). Requires user approval.",
    category: "system",
    requiresApproval: true,
    timeoutMs: 30000,
    runtime: "device",
    capability: "pc:windows",
    parameters: {
        type: "object",
        properties: {
            device: deviceParam,
            action: {
                type: "string",
                enum: ["list", "focus", "minimize", "maximize", "restore", "close"],
                description: "What to do",
            },
            id: { type: "string", description: "Window id from list" },
            title: { type: "string", description: "Part of the window title or app class, instead of id" },
        },
        required: ["action"],
    },
    async execute() {
        return unsupported("pc_windows");
    },
};

const pcLaunch: ToolSpec = {
    name: "pc_launch",
    description: "Open something on the user's computer (Linux): an installed app by name or desktop entry id (e.g. 'firefox', 'org.kde.dolphin', 'Visual Studio Code'), a web or mailto URL in the default handler, or a file or folder in its default app. Pass exactly one of app, url or path. Requires user approval.",
    category: "utility",
    requiresApproval: true,
    timeoutMs: 30000,
    runtime: "device",
    capability: "pc:launch",
    parameters: {
        type: "object",
        properties: {
            device: deviceParam,
            app: { type: "string", description: "App name or desktop entry id" },
            url: { type: "string", description: "http://, https:// or mailto: URL to open" },
            path: { type: "string", description: "Absolute path of a file or folder to open" },
        },
    },
    async execute() {
        return unsupported("pc_launch");
    },
};

const pcNotify: ToolSpec = {
    name: "pc_notify",
    description: "Post a desktop notification on the user's computer (Linux). Reading existing notifications is not possible. Requires user approval.",
    category: "utility",
    requiresApproval: true,
    timeoutMs: 20000,
    runtime: "device",
    capability: "pc:notify",
    parameters: {
        type: "object",
        properties: {
            device: deviceParam,
            title: { type: "string", description: "Notification title" },
            body: { type: "string", description: "Notification text" },
            urgency: { type: "string", enum: ["low", "normal", "critical"], description: "Defaults to normal" },
            timeoutSeconds: { type: "number", description: "How long it stays up; 0 keeps it until dismissed. Defaults to the desktop's choice." },
        },
        required: ["title"],
    },
    async execute() {
        return unsupported("pc_notify");
    },
};

export const pcToolCapabilities = [
    "pc:media",
    "pc:volume",
    "pc:lock_screen",
    "pc:windows",
    "pc:launch",
    "pc:notify",
];

const pcTools: ToolSpec[] = [pcMedia, pcVolume, pcLockScreen, pcWindows, pcLaunch, pcNotify];

export default pcTools;
