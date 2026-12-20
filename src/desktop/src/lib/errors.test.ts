import { describe, expect, it } from "vitest";
import { status } from "@/test/fakeBridge";
import { describeBridgeError, describeClose, describeStatus } from "./errors";

describe("describeClose", () => {
  it("explains a missing key and asks for credentials", () => {
    const failure = describeClose(4001, "Missing API key");
    expect(failure?.category).toBe("missing-key");
    expect(failure?.needsCredentials).toBe(true);
    expect(failure?.retryable).toBe(false);
  });

  it("tells the user to update when the server calls the app outdated", () => {
    const failure = describeClose(4001, "Outdated client: ?key= is no longer accepted.");
    expect(failure?.message).toMatch(/update the app/i);
  });

  it("treats 4003 with an origin reason as an origin problem", () => {
    const failure = describeClose(4003, "Origin not allowed");
    expect(failure?.category).toBe("origin");
    expect(failure?.message).toMatch(/CORS_ORIGINS/);
  });

  it("treats any other 4003 as a rejected key", () => {
    const failure = describeClose(4003, "Invalid API key");
    expect(failure?.category).toBe("invalid-key");
    expect(failure?.needsCredentials).toBe(true);
  });

  it("describes lockout as temporary", () => {
    const failure = describeClose(4002, "Too many failed attempts, slow down");
    expect(failure?.category).toBe("lockout");
    expect(failure?.retryable).toBe(true);
    expect(failure?.needsCredentials).toBe(false);
    expect(failure?.message).toMatch(/minute/);
  });

  it("describes a flood close as retryable", () => {
    const failure = describeClose(4008, "Rate limit exceeded");
    expect(failure?.category).toBe("rate-limit");
    expect(failure?.retryable).toBe(true);
  });

  it("returns null for codes it does not own", () => {
    expect(describeClose(1006, "")).toBeNull();
    expect(describeClose(null, null)).toBeNull();
  });
});

describe("describeStatus", () => {
  it("prefers the close code over the transport failure", () => {
    const failure = describeStatus(
      status({ state: "closed", code: 4003, reason: "Invalid API key" }),
    );
    expect(failure.category).toBe("invalid-key");
  });

  it.each([
    ["refused", "unreachable"],
    ["dns", "dns"],
    ["timeout", "timeout"],
    ["tls", "tls"],
    ["http", "not-jarvis"],
    ["protocol", "not-jarvis"],
    ["dropped", "dropped"],
  ] as const)("maps %s to %s", (kind, category) => {
    const failure = describeStatus(status({ state: "closed", failure: kind, httpStatus: 404 }));
    expect(failure.category).toBe(category);
  });

  it("mentions the HTTP status for a server that is not Jarvis", () => {
    const failure = describeStatus(status({ failure: "http", httpStatus: 404 }));
    expect(failure.message).toContain("404");
  });

  it("marks unreachable servers as retryable", () => {
    expect(describeStatus(status({ failure: "refused" })).retryable).toBe(true);
  });

  it("falls back to the technical detail for unknown failures", () => {
    const failure = describeStatus(status({ failure: "other", detail: "boom" }));
    expect(failure.category).toBe("unknown");
    expect(failure.message).toBe("boom");
  });
});

describe("describeBridgeError", () => {
  it("sends address problems back to the form", () => {
    const failure = describeBridgeError("invalid_url", "that does not look like a server address");
    expect(failure.category).toBe("invalid-address");
    expect(failure.needsCredentials).toBe(true);
  });

  it("flags keychain problems", () => {
    const failure = describeBridgeError("keychain_unavailable", "no secure keychain is available");
    expect(failure.category).toBe("keychain");
    expect(failure.message).toMatch(/keychain/);
  });
});
