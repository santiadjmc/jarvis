import { useEffect } from "react";
import { useUi, useUiStore } from "@/state/context";
import type { ToastItem } from "@/state/uiStore";
import { Icon, type IconName } from "./Icon";

const TONE_ICON: Record<ToastItem["tone"], IconName> = {
  info: "info",
  success: "success",
  warning: "warning",
  danger: "danger",
};

export interface ToastProps {
  toast: ToastItem;
  onDismiss(id: number): void;
}

export function Toast({ toast, onDismiss }: ToastProps) {
  useEffect(() => {
    if (toast.durationMs <= 0) return;
    const timer = setTimeout(() => onDismiss(toast.id), toast.durationMs);
    return () => clearTimeout(timer);
  }, [toast.id, toast.durationMs, onDismiss]);

  return (
    <div
      className={`toast toast--${toast.tone}`}
      role={toast.tone === "danger" ? "alert" : "status"}
    >
      <Icon name={TONE_ICON[toast.tone]} size={18} className="toast__icon" />
      <div className="toast__body">
        <p className="toast__title">{toast.title}</p>
        {toast.message ? <p className="toast__message">{toast.message}</p> : null}
        {toast.action ? (
          <button
            type="button"
            className="toast__action"
            onClick={() => {
              toast.action?.run();
              onDismiss(toast.id);
            }}
          >
            {toast.action.label}
          </button>
        ) : null}
      </div>
      <button
        type="button"
        className="toast__close"
        onClick={() => onDismiss(toast.id)}
        aria-label="Dismiss notification"
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}

export function ToastViewport() {
  const toasts = useUi((state) => state.toasts);
  const ui = useUiStore();
  const dismiss = (id: number) => ui.getState().dismissToast(id);
  return (
    <div className="toast-viewport" aria-live="polite">
      {toasts.map((toast) => (
        <Toast key={toast.id} toast={toast} onDismiss={dismiss} />
      ))}
    </div>
  );
}
