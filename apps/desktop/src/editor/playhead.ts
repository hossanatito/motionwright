import type { Stage } from "@motionwright/preview-clock";
import { useSyncExternalStore } from "react";
import { useEditor } from "../state.ts";

/**
 * Where the video is, and whether it plays. It changes up to 60 times a second, so it is kept out
 * of the rest of the state. It follows the stage, and remembers the frame while there is none.
 */
export class Playhead {
  #stage: Stage | undefined;
  #frame = 0;
  readonly #listeners = new Set<() => void>();

  get frame(): number {
    return this.#stage?.frame ?? this.#frame;
  }

  get isPlaying(): boolean {
    return this.#stage?.playing ?? false;
  }

  /** Tells when the frame changes, or playing starts or stops. */
  onChange = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  };

  seek(frame: number) {
    this.#frame = Math.max(0, Math.round(frame));
    this.#stage?.seek(this.#frame);
    this.#tell();
  }

  toggle() {
    if (this.isPlaying) this.pause();
    else this.#stage?.play();
  }

  pause() {
    this.#stage?.pause();
  }

  /** Follows a stage from now on. Answers with what ends that. */
  follow(stage: Stage): () => void {
    this.#stage = stage;
    const stops = [stage.on("frame", this.#tell), stage.on("playing", this.#tell)];
    return () => {
      for (const stop of stops) stop();
      if (this.#stage !== stage) return;
      this.#stage = undefined;
      this.#frame = 0;
      this.#tell();
    };
  }

  #tell = () => {
    for (const listener of [...this.#listeners]) listener();
  };
}

export function useIsPlaying(): boolean {
  const { playhead } = useEditor();
  return useSyncExternalStore(playhead.onChange, () => playhead.isPlaying);
}

export function useFrame(): number {
  const { playhead } = useEditor();
  return useSyncExternalStore(playhead.onChange, () => playhead.frame);
}
