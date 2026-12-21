export interface BridgeError {
  code: string;
  message: string;
}

export function toBridgeError(error: unknown): BridgeError {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    const { code, message } = error as { code: unknown; message: unknown };
    return { code: String(code), message: String(message) };
  }
  return { code: "unknown", message: error instanceof Error ? error.message : String(error) };
}
