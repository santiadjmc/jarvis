export interface TelegramStatus {
  tokenSet: boolean;
  enabled: boolean;
  running: boolean;
  paired: boolean;
  ownerChatId: string | null;
  ownerFromEnv: boolean;
  botUsername: string | null;
  pairingCode: string | null;
  pairingExpiresAt: number | null;
  voiceReplies: boolean;
  alerts: boolean;
  voiceReady: boolean;
  lastError: string | null;
}

export interface TelegramPatch {
  enabled?: boolean;
  voiceReplies?: boolean;
  alerts?: boolean;
  action?: "pair" | "unpair";
}

export function parseTelegramStatus(value: unknown): TelegramStatus | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.tokenSet !== "boolean" || typeof raw.enabled !== "boolean") return null;
  return {
    tokenSet: raw.tokenSet,
    enabled: raw.enabled,
    running: raw.running === true,
    paired: raw.paired === true,
    ownerChatId: typeof raw.ownerChatId === "string" ? raw.ownerChatId : null,
    ownerFromEnv: raw.ownerFromEnv === true,
    botUsername: typeof raw.botUsername === "string" ? raw.botUsername : null,
    pairingCode: typeof raw.pairingCode === "string" ? raw.pairingCode : null,
    pairingExpiresAt: typeof raw.pairingExpiresAt === "number" ? raw.pairingExpiresAt : null,
    voiceReplies: raw.voiceReplies === true,
    alerts: raw.alerts !== false,
    voiceReady: raw.voiceReady === true,
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
  };
}

export function pairingCommand(code: string): string {
  return `/start ${code.slice(0, 4)}-${code.slice(4)}`;
}

export function telegramState(status: TelegramStatus): {
  tone: "neutral" | "success" | "warning" | "danger";
  label: string;
} {
  if (!status.tokenSet) return { tone: "neutral", label: "No bot token" };
  if (!status.enabled) return { tone: "neutral", label: "Off" };
  if (status.lastError && !status.running) return { tone: "danger", label: "Not connected" };
  if (!status.running) return { tone: "warning", label: "Starting" };
  return status.paired
    ? { tone: "success", label: "Paired" }
    : { tone: "warning", label: "Waiting to pair" };
}
