export interface Playback {
  stop(): void;
  done: Promise<void>;
}

export interface AudioPlayer {
  play(base64: string, mime: string): Playback;
}

export function createAudioPlayer(): AudioPlayer {
  return {
    play(base64, mime) {
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1)
        bytes[index] = binary.charCodeAt(index);
      const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
      const audio = new Audio(url);
      let finish: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        finish = () => {
          URL.revokeObjectURL(url);
          resolve();
        };
      });
      audio.addEventListener("ended", finish, { once: true });
      audio.addEventListener("error", finish, { once: true });
      audio.play().catch(finish);
      return {
        done,
        stop() {
          audio.pause();
          finish();
        },
      };
    },
  };
}
