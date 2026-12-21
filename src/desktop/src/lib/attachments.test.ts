import { describe, expect, it } from "vitest";
import {
  MAX_FILES,
  MAX_TEXT_BYTES,
  MAX_UPLOAD_BYTES,
  classifyFile,
  inspectBytes,
  lacksVision,
  precheckFile,
  sniffImage,
} from "./attachments";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]);

describe("classification", () => {
  it.each([
    ["image/png", "a.png", "image"],
    ["image/svg+xml", "a.svg", null],
    ["text/plain", "a.txt", "text"],
    ["application/json", "a.json", "text"],
    ["", "main.rs", "text"],
    ["application/octet-stream", "Dockerfile", "text"],
    ["application/octet-stream", "a.exe", null],
    ["application/pdf", "a.pdf", null],
  ])("%s %s is %s", (mime, name, kind) => {
    expect(classifyFile(mime, name)).toBe(kind);
  });
});

describe("limits", () => {
  it("accepts a normal image", () => {
    expect(precheckFile({ name: "a.png", type: "image/png", size: 1000 }, 0)).toEqual({
      ok: true,
      kind: "image",
    });
  });

  it("rejects files over the upload cap with the server code", () => {
    const result = precheckFile(
      { name: "big.png", type: "image/png", size: MAX_UPLOAD_BYTES + 1 },
      0,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issue.code).toBe("ATTACHMENT_TOO_LARGE");
      expect(result.issue.message).toContain("20.0 MB");
    }
  });

  it("applies the smaller cap to text files", () => {
    const result = precheckFile(
      { name: "log.txt", type: "text/plain", size: MAX_TEXT_BYTES + 1 },
      0,
    );
    expect(result.ok).toBe(false);
    expect(precheckFile({ name: "log.txt", type: "text/plain", size: MAX_TEXT_BYTES }, 0).ok).toBe(
      true,
    );
  });

  it("rejects unsupported types, empty files and a ninth attachment", () => {
    const pdf = precheckFile({ name: "a.pdf", type: "application/pdf", size: 10 }, 0);
    expect(!pdf.ok && pdf.issue.code).toBe("ATTACHMENT_UNSUPPORTED");
    const empty = precheckFile({ name: "a.png", type: "image/png", size: 0 }, 0);
    expect(!empty.ok && empty.issue.code).toBe("ATTACHMENT_UNSUPPORTED");
    const many = precheckFile({ name: "a.png", type: "image/png", size: 1 }, MAX_FILES);
    expect(!many.ok && many.issue.code).toBe("TOO_MANY_ATTACHMENTS");
  });
});

describe("content checks", () => {
  it("sniffs images by signature, not by declared type", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(new TextEncoder().encode("GIF89a.."))).toBe("image/gif");
    expect(sniffImage(new TextEncoder().encode("hello world!"))).toBeNull();
    const webp = new TextEncoder().encode("RIFF\0\0\0\0WEBP");
    expect(sniffImage(webp)).toBe("image/webp");
  });

  it("rejects a fake image and a binary text file", () => {
    const fake = inspectBytes("image", "x.png", new TextEncoder().encode("not an image"));
    expect(fake.ok).toBe(false);
    const binary = inspectBytes("text", "x.txt", Uint8Array.from([65, 0, 66]));
    expect(binary.ok).toBe(false);
    expect(inspectBytes("image", "x.png", PNG)).toEqual({ ok: true, mime: "image/png" });
    expect(inspectBytes("text", "x.txt", new TextEncoder().encode("plain")).ok).toBe(true);
  });

  it("knows when a model lacks vision", () => {
    expect(lacksVision(["chat"])).toBe(true);
    expect(lacksVision(["chat", "vision"])).toBe(false);
    expect(lacksVision(undefined)).toBe(false);
    expect(lacksVision([])).toBe(false);
  });
});
