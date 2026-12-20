import express, { type Request, type Response } from "express";
import { createReadStream } from "fs";
import authService from "../auth/AuthService";
import wsServer from "./ws/WebSocketServer";
import Log from "../Log";
import { attachmentLimits, formatBytes } from "../attachments/limits";
import { classifyAttachment, looksBinary, normalizeMime, safeName, sniffImage } from "../attachments/mime";
import { attachmentFilePath, getAttachmentMeta, isValidRef, saveAttachment } from "../attachments/store";
import type { Permission } from "../types/auth";

function fail(res: Response, status: number, code: string, message: string): void {
    res.status(status).json({ error: { code, message } });
}

function bearer(req: Request): string | null {
    const header = req.headers.authorization;
    return typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7) : null;
}

function authenticate(req: Request, res: Response, permissions: Permission[]): boolean {
    const ip = req.socket.remoteAddress || "unknown";
    if (wsServer.isLockedOut(ip)) {
        fail(res, 429, "TOO_MANY_ATTEMPTS", "Too many failed attempts, slow down");
        return false;
    }
    const key = bearer(req);
    if (!key) {
        fail(res, 401, "MISSING_KEY", "Send the API key as an Authorization: Bearer header");
        return false;
    }
    const result = authService.validateApiKey(key);
    if (!result.success) {
        if (!wsServer.registerAuthFailure(ip)) fail(res, 429, "TOO_MANY_ATTEMPTS", "Too many failed attempts, slow down");
        else fail(res, 403, "INVALID_KEY", result.error || "Invalid API key");
        return false;
    }
    wsServer.clearAuthFailures(ip);
    if (!permissions.some(p => authService.hasPermission(result.apiKeyId!, p))) {
        fail(res, 403, "PERMISSION_DENIED", `This API key is missing the ${permissions.join(" or ")} permission.`);
        return false;
    }
    return true;
}

function uploadName(req: Request): string {
    const header = req.headers["x-file-name"];
    const raw = typeof header === "string" ? header : typeof req.query.name === "string" ? req.query.name : "";
    try {
        return safeName(decodeURIComponent(raw));
    } catch {
        return safeName(raw);
    }
}

export function attachmentsRouter(): express.Router {
    const router = express.Router();

    router.post("/api/attachments", (req, res, next) => {
        if (!authenticate(req, res, ["chat:send"])) return;
        express.raw({ type: () => true, limit: attachmentLimits().maxUploadBytes })(req, res, next);
    }, async (req: Request, res: Response) => {
        const limits = attachmentLimits();
        const body = req.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
            fail(res, 400, "EMPTY_UPLOAD", "Send the file as the raw request body.");
            return;
        }
        const name = uploadName(req);
        const declared = normalizeMime(String(req.headers["content-type"] || ""));
        const kind = classifyAttachment(declared, name);
        if (!kind) {
            fail(res, 415, "ATTACHMENT_UNSUPPORTED", `"${name}" (${declared || "unknown type"}) cannot be attached. Supported: PNG, JPEG, WebP and GIF images, and text files.`);
            return;
        }
        let mime = declared;
        if (kind === "image") {
            const sniffed = sniffImage(body);
            if (!sniffed) {
                fail(res, 415, "ATTACHMENT_UNSUPPORTED", `"${name}" is not a valid PNG, JPEG, WebP or GIF image.`);
                return;
            }
            mime = sniffed;
        } else {
            if (looksBinary(body)) {
                fail(res, 415, "ATTACHMENT_UNSUPPORTED", `"${name}" looks like a binary file.`);
                return;
            }
            if (body.length > limits.maxTextBytes) {
                fail(res, 413, "ATTACHMENT_TOO_LARGE", `"${name}" is ${formatBytes(body.length)}, over the ${formatBytes(limits.maxTextBytes)} limit for text files.`);
                return;
            }
            mime = mime && mime !== "application/octet-stream" ? mime : "text/plain";
        }
        try {
            const stored = await saveAttachment(body, { name, mime });
            res.status(201).json({ ref: stored.ref, name: stored.name, mime: stored.mime, size: stored.size });
        } catch (err: any) {
            Log.error("Attachment upload failed", err);
            fail(res, 500, "HANDLER_ERROR", "Could not store the upload.");
        }
    });

    router.get("/api/attachments/:ref", async (req: Request, res: Response) => {
        if (!authenticate(req, res, ["chat:history", "chat:send"])) return;
        const ref = String(req.params.ref);
        const meta = isValidRef(ref) ? await getAttachmentMeta(ref) : null;
        const path = meta ? attachmentFilePath(ref) : null;
        if (!meta || !path) {
            fail(res, 404, "ATTACHMENT_NOT_FOUND", "No such attachment.");
            return;
        }
        res.setHeader("Content-Type", meta.mime);
        res.setHeader("Content-Length", String(meta.size));
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, max-age=3600");
        const disposition = meta.mime.startsWith("image/") ? "inline" : "attachment";
        res.setHeader("Content-Disposition", `${disposition}; filename*=UTF-8''${encodeURIComponent(meta.name)}`);
        const stream = createReadStream(path);
        stream.on("error", () => {
            if (!res.headersSent) fail(res, 404, "ATTACHMENT_NOT_FOUND", "No such attachment.");
            else res.destroy();
        });
        stream.pipe(res);
    });

    router.use("/api/attachments", (err: any, _req: Request, res: Response, next: express.NextFunction) => {
        if (err?.type === "entity.too.large") {
            fail(res, 413, "ATTACHMENT_TOO_LARGE", `The upload is over the ${formatBytes(attachmentLimits().maxUploadBytes)} limit.`);
            return;
        }
        next(err);
    });

    return router;
}
