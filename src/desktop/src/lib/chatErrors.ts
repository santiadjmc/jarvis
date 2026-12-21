export interface ChatErrorView {
  code: string;
  title: string;
  message: string;
  requestId?: string;
  retryable: boolean;
}

interface Known {
  title: string;
  retryable: boolean;
  message?: string;
}

const KNOWN: Record<string, Known> = {
  MODEL_NO_VISION: {
    title: "This model cannot read images",
    retryable: false,
    message: "Choose a model that supports images, or remove the images and send again.",
  },
  ATTACHMENT_TOO_LARGE: { title: "Attachment too large", retryable: false },
  ATTACHMENT_UNSUPPORTED: { title: "Attachment not supported", retryable: false },
  ATTACHMENT_NOT_FOUND: {
    title: "Attachment expired",
    retryable: false,
    message: "The upload is no longer on the server. Attach the file again.",
  },
  UNKNOWN_MODEL: {
    title: "Model not available",
    retryable: false,
    message: "The chosen model is not configured on the server. Pick another one.",
  },
  RATE_LIMITED: { title: "Slow down a moment", retryable: true },
  TOO_MANY_TURNS: {
    title: "Too many replies in progress",
    retryable: true,
    message: "Wait for a running reply to finish or stop one, then try again.",
  },
  CONVERSATION_BUSY: {
    title: "This chat has too many queued messages",
    retryable: true,
  },
  DUPLICATE_REQUEST: { title: "Already sent", retryable: false },
  CONVERSATION_NOT_FOUND: {
    title: "This chat no longer exists",
    retryable: false,
    message: "It was deleted. Start a new chat to continue.",
  },
  PERMISSION_DENIED: {
    title: "This key is not allowed to do that",
    retryable: false,
  },
  STREAM_ERROR: { title: "The reply was interrupted", retryable: true },
  STREAM_TIMEOUT: { title: "The model stopped responding", retryable: true },
  AI_ERROR: { title: "Could not start the reply", retryable: true },
  MAX_TOOL_TURNS: {
    title: "Too many tool steps",
    retryable: true,
    message: "The reply hit the tool step limit.",
  },
  CONNECTION_LOST: {
    title: "Connection lost",
    retryable: true,
    message: "The reply was interrupted when the connection dropped.",
  },
  SEND_FAILED: {
    title: "Could not send",
    retryable: true,
    message: "The message did not leave the app. Check the connection and retry.",
  },
};

export function describeChatError(
  code: string,
  message: string,
  requestId?: string,
): ChatErrorView {
  const known = KNOWN[code];
  if (!known) {
    return { code, title: "Something went wrong", message, requestId, retryable: true };
  }
  return {
    code,
    title: known.title,
    message: known.message ?? message,
    requestId,
    retryable: known.retryable,
  };
}
