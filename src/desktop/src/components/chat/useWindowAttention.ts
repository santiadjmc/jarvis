import { useEffect, useState } from "react";

function read(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

export function useWindowAttention(): boolean {
  const [attentive, setAttentive] = useState(read);
  useEffect(() => {
    const sync = () => setAttentive(read());
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return attentive;
}
