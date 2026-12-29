// How quickly the footage jumps while it plays, beside the live graphics. This runs after the
// test proper and never changes its verdict: it is there to tell a slow jump from a slow test.

import { FRAME_RATE, frameAt } from "./clock.ts";
import type { FileAnswer } from "./host.ts";
import type { Layer, VideoLayer } from "./layers.ts";
import type { ThreadWaited } from "./report.ts";
import { type VideoAccount, flowingFrom } from "./video-log.ts";

/** How far to jump each time, in seconds. Short ones as the test makes them, and far ones to places that may not be loaded. */
const JUMPS = [0.2, 0.5, 0.2, 20, 0.5, -15, 0.2, 25];
/** The first comes early on: that is when the footage once stood still. */
const FIRST_JUMP_AT_FRAME = 12;
const BETWEEN_JUMPS_MS = 700;
const JUMP_LIMIT_MS = 10_000;
/** No new jump after this. */
const LAST_JUMP_MS = 30_000;

export interface Jump {
  /** Where it was asked for and where to, in seconds of the clip. */
  from: number;
  to: number;
  /** Whether that place was loaded already. */
  loaded: boolean;
  /** From asking: until the browser said it was there, until its first frame, and until frames flowed again. Null: not in 10 seconds. */
  seekedMs: number | null;
  firstFrameMs: number | null;
  flowingMs: number | null;
}

export interface JumpTest {
  jumps: Jump[];
  /** What the footage went through meanwhile. */
  footage: VideoAccount | null;
  files: FileAnswer[] | null;
  windowThread: ThreadWaited | null;
  /** Why it could not be done, or not to the end. */
  problem: string | null;
}

const refresh = () =>
  new Promise<void>((resolve) => {
    const giveUp = setTimeout(resolve, 100); // A window that is not drawn gets no refresh.
    requestAnimationFrame(() => {
      clearTimeout(giveUp);
      resolve();
    });
  });

const tooLong = (ms: number, words: string) => new Promise<never>((_, reject) => setTimeout(() => reject(new Error(words)), ms));

/** Fills in `result`, so that jumps made before something goes wrong are kept. `layers` are prepared, so at frame 0, and on the stage, and `frames` is the length of the clip. */
export async function tryJumps(result: JumpTest, footage: VideoLayer, layers: Layer[], frames: number, progress: (share: number) => void): Promise<void> {
  const video = footage.element;
  const pages = layers.filter((layer) => layer !== footage);
  let shown: { at: number; place: number }[] = [];
  const onFrame = (_now: number, { expectedDisplayTime, mediaTime }: VideoFrameCallbackMetadata) => {
    shown.push({ at: expectedDisplayTime, place: mediaTime });
    waiting = video.requestVideoFrameCallback(onFrame);
  };
  let waiting = video.requestVideoFrameCallback(onFrame);
  footage.beginLog();
  const startedAt = performance.now();
  /** Keeps the live graphics as busy as in the test, with the footage or, while it stands, by the timer. */
  const until = async (done: () => boolean, limitMs: number) => {
    const giveUpAt = performance.now() + limitMs;
    while (!done() && performance.now() < giveUpAt) {
      await refresh();
      footage.noteIfStill();
      const due = frameAt((performance.now() - startedAt) / 1000, FRAME_RATE, frames);
      for (const page of pages) page.follow(due / FRAME_RATE, due);
    }
  };

  try {
    await Promise.race([video.play(), tooLong(JUMP_LIMIT_MS, "The footage did not start to play within 10 seconds.")]);
    await until(() => footage.shown >= FIRST_JUMP_AT_FRAME, JUMP_LIMIT_MS);
    for (const [index, by] of JUMPS.entries()) {
      if (performance.now() - startedAt > LAST_JUMP_MS) {
        result.problem = `Only ${index} of ${JUMPS.length} jumps were made, because they took so long.`;
        break;
      }
      const from = video.currentTime;
      const to = Math.max(0, Math.min(from + by, frames / FRAME_RATE - 2));
      const loaded = [...Array(video.buffered.length).keys()].some((part) => video.buffered.start(part) <= to && to < video.buffered.end(part));
      let seekedAt: number | null = null;
      const onSeeked = () => (seekedAt = performance.now());
      video.addEventListener("seeked", onSeeked, { once: true });
      shown = [];
      const askedAt = performance.now();
      footage.note(`jump asked, to ${to.toFixed(2)}`);
      video.currentTime = to;
      // Frames from before the jump can still come on the screen after it was asked for.
      const framesAfter = () => shown.filter(({ place }) => Math.abs(place - to) < Math.abs(place - from)).map(({ at }) => at);
      await until(() => seekedAt !== null && flowingFrom(framesAfter()) !== null, JUMP_LIMIT_MS);
      video.removeEventListener("seeked", onSeeked);
      const since = (at: number | null | undefined) => (at == null ? null : Math.round(at - askedAt));
      const times = framesAfter();
      result.jumps.push({
        from: Number(from.toFixed(2)),
        to: Number(to.toFixed(2)),
        loaded,
        seekedMs: since(seekedAt),
        firstFrameMs: since(times[0]),
        flowingMs: since(flowingFrom(times)),
      });
      progress((index + 1) / JUMPS.length);
      await until(() => false, BETWEEN_JUMPS_MS);
    }
  } finally {
    video.cancelVideoFrameCallback(waiting);
    video.pause();
    result.footage = footage.endLog();
  }
}
