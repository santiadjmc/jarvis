import { useEffect, useRef } from "react";
import { useBridge, useChatStore, useVoice, useVoiceStore } from "./context";

export function useSpokenTurns(overlayOwnsTurns: boolean, onFailed: () => void) {
  const bridge = useBridge();
  const chat = useChatStore();
  const voice = useVoiceStore();
  const turn = useVoice((state) => state.lastFinal);
  const failed = useRef(onFailed);
  useEffect(() => {
    failed.current = onFailed;
  }, [onFailed]);
  useEffect(() => {
    if (!turn) return;
    const claimed = voice.getState().claimFinal();
    if (!claimed || claimed.source === "test") return;
    void bridge.desktop
      .overlayVisible()
      .catch(() => overlayOwnsTurns)
      .then((visible) => {
        if (visible !== overlayOwnsTurns) return;
        if (!chat.getState().sendSpoken(claimed.text, claimed.language)) failed.current();
      });
  }, [turn, voice, chat, bridge, overlayOwnsTurns]);
}
