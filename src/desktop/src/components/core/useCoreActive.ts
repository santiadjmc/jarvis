import { useEffect, useState } from "react";

export const BLUR_GRACE_MS = 30_000;

function visible(): boolean {
  return document.visibilityState !== "hidden";
}

export function useCoreActive(graceMs: number = BLUR_GRACE_MS): boolean {
  const [active, setActive] = useState(visible);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clear = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
    const onFocus = () => {
      clear();
      setActive(visible());
    };
    const onBlur = () => {
      clear();
      timer = setTimeout(() => setActive(false), graceMs);
    };
    const onVisibility = () => {
      if (!visible()) {
        clear();
        setActive(false);
      } else if (document.hasFocus()) {
        onFocus();
      } else {
        setActive(true);
        onBlur();
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    if (visible() && !document.hasFocus()) onBlur();
    return () => {
      clear();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [graceMs]);
  return active;
}
