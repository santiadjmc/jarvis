import { saveAttachment } from "../../attachments/store";
import { openPage, getPage, closePage, listPageIds } from "../../agent/Browser/browserSession";
import type { ToolContext, ToolResult, ToolSpec } from "../types";

const ACTION_TIMEOUT_MS = 15000;
const SCREENSHOT_QUALITIES = [80, 60, 40];
const SCREENSHOT_MAX_BYTES = 4 * 1024 * 1024;
const SCREENSHOT_MAX_SIDE = 7500;

async function pageClip(page: { evaluate: (fn: () => unknown) => Promise<unknown> }): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
    const size = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })) as { width?: unknown; height?: unknown } | null;
    if (!size || typeof size.width !== "number" || typeof size.height !== "number") return undefined;
    return { x: 0, y: 0, width: Math.max(1, Math.min(size.width, SCREENSHOT_MAX_SIDE)), height: Math.max(1, Math.min(size.height, SCREENSHOT_MAX_SIDE)) };
}

function describeLaunchError(err: any): string {
    const message = String(err?.message || err);
    if (/Failed to launch|spawn.*ENOENT|libnss3|shared libraries/i.test(message)) {
        return "Could not launch the headless browser on this server (missing Chrome dependencies). See https://pptr.dev/troubleshooting for the required system libraries.";
    }
    return message;
}

const browserOpen: ToolSpec = {
    name: "browser_open",
    description: "Open a URL in a real headless browser (renders JavaScript, unlike fetch_url) and return the page title and visible text. Returns a pageId to reuse for browser_click, browser_type, browser_extract_text, and browser_screenshot on the same page.",
    category: "web",
    requiresApproval: false,
    timeoutMs: 35000,
    parameters: {
        type: "object",
        properties: {
            url: { type: "string", description: "Absolute http(s) URL to open" },
            pageId: { type: "string", description: "Reuse an existing open page instead of opening a new one (navigates it to this URL)" },
        },
        required: ["url"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const url = typeof params.url === "string" ? params.url : "";
        if (!/^https?:\/\//i.test(url)) return { success: false, data: null, error: "Only http(s) URLs are supported" };
        try {
            const result = await openPage(url, typeof params.pageId === "string" ? params.pageId : undefined);
            return { success: true, data: result };
        } catch (err: any) {
            return { success: false, data: null, error: describeLaunchError(err) };
        }
    },
};

const browserClick: ToolSpec = {
    name: "browser_click",
    description: "Click an element on an open browser page by CSS selector. Requires user approval since it can trigger side effects (submitting forms, navigating, purchases).",
    category: "web",
    requiresApproval: true,
    timeoutMs: ACTION_TIMEOUT_MS + 5000,
    parameters: {
        type: "object",
        properties: {
            pageId: { type: "string", description: "Page id from browser_open" },
            selector: { type: "string", description: "CSS selector of the element to click, e.g. 'button#submit' or 'a.nav-link'" },
        },
        required: ["pageId", "selector"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        const selector = typeof params.selector === "string" ? params.selector : "";
        if (!pageId || !selector) return { success: false, data: null, error: "pageId and selector are required" };
        try {
            const page = getPage(pageId);
            await page.locator(selector).setTimeout(ACTION_TIMEOUT_MS).click();
            await new Promise(r => setTimeout(r, 300));
            const title = await page.title();
            return { success: true, data: { pageId, clicked: selector, title } };
        } catch (err: any) {
            return { success: false, data: null, error: err.message };
        }
    },
};

const browserType: ToolSpec = {
    name: "browser_type",
    description: "Type text into an input field on an open browser page. Requires user approval since it can be used to fill and submit forms.",
    category: "web",
    requiresApproval: true,
    timeoutMs: ACTION_TIMEOUT_MS + 5000,
    parameters: {
        type: "object",
        properties: {
            pageId: { type: "string", description: "Page id from browser_open" },
            selector: { type: "string", description: "CSS selector of the input element, e.g. 'input[name=q]'" },
            text: { type: "string", description: "Text to type into the field" },
            pressEnter: { type: "boolean", description: "Press Enter after typing (default false)", default: false },
        },
        required: ["pageId", "selector", "text"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        const selector = typeof params.selector === "string" ? params.selector : "";
        const text = typeof params.text === "string" ? params.text : "";
        if (!pageId || !selector) return { success: false, data: null, error: "pageId and selector are required" };
        try {
            const page = getPage(pageId);
            await page.locator(selector).setTimeout(ACTION_TIMEOUT_MS).fill(text);
            if (params.pressEnter === true) {
                await page.keyboard.press("Enter");
                await new Promise(r => setTimeout(r, 300));
            }
            return { success: true, data: { pageId, filled: selector } };
        } catch (err: any) {
            return { success: false, data: null, error: err.message };
        }
    },
};

const browserExtractText: ToolSpec = {
    name: "browser_extract_text",
    description: "Get the visible text of an open browser page, or of a specific element by CSS selector.",
    category: "web",
    requiresApproval: false,
    timeoutMs: ACTION_TIMEOUT_MS,
    parameters: {
        type: "object",
        properties: {
            pageId: { type: "string", description: "Page id from browser_open" },
            selector: { type: "string", description: "CSS selector to extract text from (defaults to the whole page body)" },
        },
        required: ["pageId"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        if (!pageId) return { success: false, data: null, error: "pageId is required" };
        const selector = typeof params.selector === "string" && params.selector ? params.selector : null;
        try {
            const page = getPage(pageId);
            const text = await page.evaluate((sel: string | null) => {
                const el = sel ? document.querySelector(sel) : document.body;
                return (el as HTMLElement | null)?.innerText?.slice(0, 8000) ?? "";
            }, selector);
            return { success: true, data: { pageId, selector, text } };
        } catch (err: any) {
            return { success: false, data: null, error: err.message };
        }
    },
};

const browserScreenshot: ToolSpec = {
    name: "browser_screenshot",
    description: "Take a screenshot of an open browser page. The image is stored by the server as a size-limited JPEG and shown to the user; returns its ref, and a vision-capable model also receives the image on the next step.",
    category: "web",
    requiresApproval: false,
    timeoutMs: ACTION_TIMEOUT_MS + 5000,
    parameters: {
        type: "object",
        properties: {
            pageId: { type: "string", description: "Page id from browser_open" },
            fullPage: { type: "boolean", description: "Capture the full scrollable page instead of just the viewport (default false)", default: false },
        },
        required: ["pageId"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        if (!pageId) return { success: false, data: null, error: "pageId is required" };
        try {
            const page = getPage(pageId);
            const fullPage = params.fullPage === true;
            const clip = fullPage ? await pageClip(page) : undefined;
            let buffer: Uint8Array = new Uint8Array();
            for (const quality of SCREENSHOT_QUALITIES) {
                buffer = await page.screenshot(clip
                    ? { type: "jpeg", quality, clip, captureBeyondViewport: true }
                    : { type: "jpeg", quality, fullPage });
                if (buffer.length <= SCREENSHOT_MAX_BYTES) break;
            }
            if (buffer.length > SCREENSHOT_MAX_BYTES) {
                return { success: false, data: null, error: "The screenshot is too large to send to a model even at low quality; try without fullPage." };
            }
            const stored = await saveAttachment(Buffer.from(buffer), { name: `screenshot-${pageId}.jpg`, mime: "image/jpeg" });
            return { success: true, data: { pageId, ref: stored.ref, name: stored.name, mime: stored.mime, bytes: stored.size } };
        } catch (err: any) {
            return { success: false, data: null, error: err.message };
        }
    },
};

const browserClose: ToolSpec = {
    name: "browser_close",
    description: "Close an open browser page to free resources.",
    category: "web",
    requiresApproval: false,
    timeoutMs: 10000,
    parameters: {
        type: "object",
        properties: {
            pageId: { type: "string", description: "Page id from browser_open" },
        },
        required: ["pageId"],
    },
    async execute(params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        const pageId = typeof params.pageId === "string" ? params.pageId : "";
        if (!pageId) return { success: false, data: null, error: "pageId is required" };
        const closed = await closePage(pageId);
        return closed
            ? { success: true, data: { pageId, closed: true } }
            : { success: false, data: null, error: `No open page with id ${pageId}` };
    },
};

const browserListPages: ToolSpec = {
    name: "browser_list_pages",
    description: "List currently open browser page ids.",
    category: "web",
    requiresApproval: false,
    timeoutMs: 5000,
    parameters: { type: "object", properties: {} },
    async execute(_params: Record<string, unknown>, _ctx: ToolContext): Promise<ToolResult> {
        return { success: true, data: { pageIds: listPageIds() } };
    },
};

const browserTools: ToolSpec[] = [
    browserOpen,
    browserClick,
    browserType,
    browserExtractText,
    browserScreenshot,
    browserClose,
    browserListPages,
];
export default browserTools;
