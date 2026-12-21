import { describe, expect, it } from "vitest";
import { checkServerAddress, isLoopbackHost, serverHttpUrl } from "./address";

describe("checkServerAddress", () => {
  it("rejects empty, spaced and unsupported addresses", () => {
    expect(checkServerAddress("  ", false).error).toMatch(/Enter the address/);
    expect(checkServerAddress("my host", false).error).toMatch(/spaces/);
    expect(checkServerAddress("ftp://nas", true).error).toMatch(/Unsupported scheme/);
    expect(checkServerAddress("https://", true).error).toBeTruthy();
  });

  it("blocks plain addresses unless insecure LAN is on", () => {
    expect(checkServerAddress("http://192.168.1.20:3000", false).error).toMatch(/blocked/);
    expect(checkServerAddress("ws://nas:3000/ws", false).error).toMatch(/blocked/);
    const allowed = checkServerAddress("http://192.168.1.20:3000", true);
    expect(allowed.error).toBeNull();
    expect(allowed.warning).toMatch(/not encrypted/);
    expect(allowed.url).toBe("http://192.168.1.20:3000");
  });

  it("defaults a bare host to https, or http when insecure LAN is on", () => {
    expect(checkServerAddress("jarvis.example.com", false).url).toBe("https://jarvis.example.com");
    expect(checkServerAddress("nas:3000", true).url).toBe("http://nas:3000");
  });

  it("always allows loopback without a warning", () => {
    for (const host of ["http://localhost:3000", "ws://127.0.0.1:4000/ws", "http://[::1]:3000"]) {
      const result = checkServerAddress(host, false);
      expect(result.error).toBeNull();
      expect(result.warning).toBeNull();
    }
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("192.168.0.1")).toBe(false);
  });

  it("accepts encrypted addresses without a warning", () => {
    const result = checkServerAddress("wss://jarvis.example.com/ws", false);
    expect(result).toEqual({ url: "wss://jarvis.example.com/ws", error: null, warning: null });
  });
});

describe("serverHttpUrl", () => {
  it("maps the socket address to its http origin and keeps the query", () => {
    expect(serverHttpUrl("ws://nas:3000/ws", "/oauth/google/start?token=abc")).toBe(
      "http://nas:3000/oauth/google/start?token=abc",
    );
    expect(serverHttpUrl("wss://jarvis.example.com/ws", "/oauth/x")).toBe(
      "https://jarvis.example.com/oauth/x",
    );
  });

  it("keeps a reverse proxy sub-path and handles bare hosts", () => {
    expect(serverHttpUrl("wss://example.com/jarvis/ws", "/oauth/x")).toBe(
      "https://example.com/jarvis/oauth/x",
    );
    expect(serverHttpUrl("nas:3000", "/oauth/x")).toBe("http://nas:3000/oauth/x");
  });

  it("returns null without a server", () => {
    expect(serverHttpUrl(null, "/x")).toBeNull();
  });
});
