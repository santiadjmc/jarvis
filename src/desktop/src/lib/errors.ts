import type { StatusEvent } from "./bridge";

export type FailureCategory =
  | "missing-key"
  | "invalid-key"
  | "origin"
  | "lockout"
  | "rate-limit"
  | "unreachable"
  | "dns"
  | "timeout"
  | "tls"
  | "not-jarvis"
  | "dropped"
  | "invalid-address"
  | "keychain"
  | "unknown";

export interface ConnectionFailure {
  category: FailureCategory;
  title: string;
  message: string;
  code: number | null;
  needsCredentials: boolean;
  retryable: boolean;
}

export const CLOSE_CODE = {
  missingKey: 4001,
  tooManyAttempts: 4002,
  forbidden: 4003,
  rateLimited: 4008,
} as const;

function make(
  category: FailureCategory,
  title: string,
  message: string,
  code: number | null,
  flags: { needsCredentials?: boolean; retryable?: boolean } = {},
): ConnectionFailure {
  return {
    category,
    title,
    message,
    code,
    needsCredentials: flags.needsCredentials ?? false,
    retryable: flags.retryable ?? false,
  };
}

export function describeClose(
  code: number | null,
  reason: string | null,
): ConnectionFailure | null {
  const text = reason ?? "";
  switch (code) {
    case CLOSE_CODE.missingKey:
      return make(
        "missing-key",
        "No key was sent",
        /outdated client/i.test(text)
          ? "This version of the app is too old for the server. Update the app and try again."
          : "The server did not receive an API key. Paste your key and try again.",
        code,
        { needsCredentials: true },
      );
    case CLOSE_CODE.forbidden:
      if (/origin/i.test(text)) {
        return make(
          "origin",
          "The server refused this app",
          "The server does not accept connections from this app's origin. Ask whoever runs the server to allow it in CORS_ORIGINS, then try again.",
          code,
          { needsCredentials: true },
        );
      }
      return make(
        "invalid-key",
        "That key was not accepted",
        "The server rejected the API key. Check that you copied the whole key and that it has not been revoked.",
        code,
        { needsCredentials: true },
      );
    case CLOSE_CODE.tooManyAttempts:
      return make(
        "lockout",
        "Too many failed attempts",
        "The server has temporarily blocked this device after repeated wrong keys. Wait about a minute before trying again.",
        code,
        { retryable: true },
      );
    case CLOSE_CODE.rateLimited:
      return make(
        "rate-limit",
        "The server asked us to slow down",
        "Too many messages were sent too quickly. Jarvis will try again shortly.",
        code,
        { retryable: true },
      );
    default:
      return null;
  }
}

export function describeStatus(event: StatusEvent): ConnectionFailure {
  const byCode = describeClose(event.code, event.reason);
  if (byCode) return byCode;
  switch (event.failure) {
    case "refused":
      return make(
        "unreachable",
        "Can't reach the server",
        "Nothing is answering at that address. Check that the server is running and that the host and port are right.",
        event.code,
        { retryable: true },
      );
    case "dns":
      return make(
        "dns",
        "Server address not found",
        "That host name could not be resolved. Check the spelling and your network connection.",
        event.code,
        { retryable: true },
      );
    case "timeout":
      return make(
        "timeout",
        "The server took too long",
        "The server did not answer in time. It may be offline, or a firewall may be blocking the connection.",
        event.code,
        { retryable: true },
      );
    case "tls":
      return make(
        "tls",
        "Secure connection failed",
        "The server's certificate could not be verified. Check the address, or install the certificate on this computer.",
        event.code,
      );
    case "http":
      return make(
        "not-jarvis",
        "That is not a Jarvis server",
        `The address answered with HTTP ${event.httpStatus ?? "an error"} instead of opening a socket. Check the address and port.`,
        event.code,
      );
    case "protocol":
      return make(
        "not-jarvis",
        "Unexpected reply",
        "The address did not speak the Jarvis protocol. Check that it points at your Jarvis server.",
        event.code,
      );
    case "dropped":
      return make(
        "dropped",
        "Connection lost",
        "The connection to the server was interrupted.",
        event.code,
        { retryable: true },
      );
    default:
      return make(
        "unknown",
        "Connection problem",
        event.detail || "Something went wrong while connecting.",
        event.code,
        { retryable: true },
      );
  }
}

export function describeBridgeError(code: string, message: string): ConnectionFailure {
  switch (code) {
    case "invalid_url":
      return make("invalid-address", "Check the server address", message, null, {
        needsCredentials: true,
      });
    case "missing_key":
      return make("missing-key", "Enter your API key", message, null, { needsCredentials: true });
    case "keychain_unavailable":
    case "keychain_failed":
      return make("keychain", "Can't use the system keychain", message, null);
    default:
      return make("unknown", "Connection problem", message, null, { retryable: true });
  }
}
