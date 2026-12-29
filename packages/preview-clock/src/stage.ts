import type { App, ClipId, ProjectState } from "../../../apps/desktop/src/real-app.ts";

/** The part of the app that the preview uses. */
export type PreviewSource = Pick<
  App,
  | "prepareGraphic"
  | "mediaView"
  | "soundUrl"
  | "onGraphicRendered"
  | "onGraphicFailed"
  | "onMediaViewChanged"
>;

/** What each event tells its listeners. */
export interface StageEvents {
  /** The frame that the playhead is at now. */
  frame: number;
  playing: boolean;
  /**
   * A clip cannot be shown or heard; the rest still plays. `message` is written for the user. It is
   * `null` once that is over.
   */
  problem: { clipId: ClipId; message: string | null };
}

/** The picture and sound of the open project. Frames are those of the timeline. */
export interface Stage {
  /** Shows this state from now on. The playhead stays where it is. */
  setProject(state: ProjectState): void;
  /** Plays up to where the last clip ends. From there it starts again at the beginning. */
  play(): void;
  pause(): void;
  /** Goes to a frame, and goes on playing if it was. */
  seek(frame: number): void;
  readonly frame: number;
  readonly playing: boolean;
  /** Answers with a function that stops the listening. */
  on<Name extends keyof StageEvents>(
    event: Name,
    listener: (payload: StageEvents[Name]) => void,
  ): () => void;
  /** Stops everything and empties the element. */
  close(): void;
}

/** A stand-in that keeps time with a timer, and draws and plays nothing. */
export function createStage(_element: HTMLElement, _app: PreviewSource): Stage {
  let framesPerSecond = 30;
  /** Where the last clip ends. */
  let end = 0;
  let frame = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** The moment at which frame 0 would have been showing. */
  let zero = 0;
  const listeners = new Map<keyof StageEvents, Set<(payload: never) => void>>();

  const tell = <Name extends keyof StageEvents>(event: Name, payload: StageEvents[Name]) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload as never);
  };
  const goTo = (next: number) => {
    if (next === frame) return;
    frame = next;
    tell("frame", frame);
  };
  const countFrom = (from: number) => {
    zero = performance.now() - (from / framesPerSecond) * 1000;
  };
  const pause = () => {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
    tell("playing", false);
  };

  return {
    setProject({ project }) {
      const clips = project.tracks.flatMap((track) => track.clips);
      end = Math.max(0, ...clips.map(({ start, length }) => start + length));
      framesPerSecond = project.frameRate.num / project.frameRate.den;
      countFrom(frame);
    },
    play() {
      if (timer !== undefined || end === 0) return;
      if (frame >= end - 1) goTo(0);
      countFrom(frame);
      timer = setInterval(() => {
        const now = Math.floor(((performance.now() - zero) / 1000) * framesPerSecond);
        // A deleted clip can leave the playhead past the end.
        if (now < end) goTo(Math.max(now, frame));
        else {
          goTo(end - 1);
          pause();
        }
      }, 1000 / 60);
      tell("playing", true);
    },
    pause,
    seek(to) {
      const next = Math.max(0, Math.floor(to));
      countFrom(next);
      goTo(next);
    },
    get frame() {
      return frame;
    },
    get playing() {
      return timer !== undefined;
    },
    on(event, listener) {
      const all = listeners.get(event) ?? new Set();
      listeners.set(event, all.add(listener));
      return () => void all.delete(listener);
    },
    close() {
      listeners.clear();
      pause();
    },
  };
}
