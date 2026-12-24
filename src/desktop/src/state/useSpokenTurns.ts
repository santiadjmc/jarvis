import { useEffect, useRef } from "react";
import { useBridge, useChatStore, useVoice } from "./context";

export function useSpokenTurns(overlayOwnsTurns: boolean, onFailed: () => void) {
  const bridge = useBridge();
  const chat = useChatStore();
  const turn = useVoice((state) => state.lastFinal);
  const handled = useRef<number | null>(null);
  const failed = useRef(onFailed);
  useEffect(() => {
    failed.current = onFailed;
  }, [onFailed]);
  useEffect(() => {
    if (!turn || turn.source === "test" || handled.current === turn.turn) return;
    handled.current = turn.turn;
    void bridge.desktop
      .overlayVisible()
      .catch(() => overlayOwnsTurns)
      .then((visible) => {
        if (visible !== overlayOwnsTurns) return;
        if (!chat.getState().sendSpoken(turn.text)) failed.current();
      });
  }, [turn, chat, bridge, overlayOwnsTurns]);
}
