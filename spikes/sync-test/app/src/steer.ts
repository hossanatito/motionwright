// Keeps a playing video with the clock, by the frames that really came on the screen.
// A video's own `currentTime` does not say what is shown: Chrome can show a frame most of a
// frame earlier or later than it, and go on doing so.

import { FRAME_RATE, nextRate } from "./clock.ts";

const FRAME_MS = 1000 / FRAME_RATE;
/** One frame says little, because it can only come with a refresh. These are averaged. */
const FRAMES_NEEDED = 3;
const FRAMES_AVERAGED = 6;
/** Without a new frame for this long, the video stands still and what it showed before says nothing. */
const STALLED_AFTER_MS = 3 * FRAME_MS;
/** Further off than this is a matter for a seek. The same as in `nextRate`. */
const FAR_OFF_FRAMES = 3;

/** How a video was kept on time during a run. Frames ahead of the clock are positive. */
export interface SteeringNumbers {
  averageOffsetFrames: number;
  largestOffsetFrames: number;
  seeks: number;
  rateChanges: number;
}

export interface Moment {
  now: number;
  /** Where the clock and the video say they are, in seconds. */
  position: number;
  currentTime: number;
  rate: number;
}

const nothingCounted = () => ({ frames: 0, sum: 0, largest: 0, seeks: 0, rateChanges: 0 });

export class Steering {
  /** A frame that is due can come on the screen only with the next refresh: on average half of one later. */
  readonly #usualDelay: number;
  /** Announced, but not on the screen yet. */
  #coming: { frame: number; at: number }[] = [];
  /** The frames shown last, since the last seek or change of rate. */
  #recent: { frame: number; at: number }[] = [];
  /** The frame on the screen, since the last seek. */
  #newest: { frame: number; at: number } | null = null;
  #since = 0;
  #counted = nothingCounted();

  constructor(refreshHz: number) {
    this.#usualDelay = FRAME_RATE / refreshHz / 2;
  }

  /** Forgets every frame up to `now`: the video starts, or has sought. */
  restart(now: number): void {
    this.#since = now;
    this.#recent = [];
    this.#newest = null;
  }

  /** The browser says that this frame comes on the screen at that time, often a little before it does. */
  announce(frame: number, at: number): void {
    this.#coming.push({ frame, at });
  }

  /** How fast the video should play from now on, or "seek". Call it on every refresh. */
  decide({ now, position, currentTime, rate }: Moment): number | "seek" {
    /** How far ahead a frame was that came on the screen at that time. */
    const aheadOf = ({ frame, at }: { frame: number; at: number }) =>
      frame - (position - (now - at) / 1000) * FRAME_RATE + this.#usualDelay;

    while (this.#coming.length > 0 && this.#coming[0]!.at <= now) {
      const shown = this.#coming.shift()!;
      if (shown.at <= this.#since) continue;
      this.#recent.push(shown);
      this.#newest = shown;
      this.#noteOffset(aheadOf(shown));
      this.#counted.frames++;
      this.#counted.sum += aheadOf(shown);
    }
    this.#recent = this.#recent.slice(-FRAMES_AVERAGED);

    const next = this.#next(now, (currentTime - position) * FRAME_RATE, rate, position, aheadOf);
    if (next === "seek") {
      this.#counted.seeks++;
      this.restart(now);
    } else if (next !== rate) {
      this.#counted.rateChanges++;
      this.#since = now;
      this.#recent = [];
    }
    return next;
  }

  #next(now: number, claimed: number, rate: number, position: number, aheadOf: (shown: { frame: number; at: number }) => number): number | "seek" {
    if (this.#newest !== null && now - this.#newest.at > STALLED_AFTER_MS) {
      // It still shows its newest frame, so that is how far behind it really is.
      const ahead = this.#newest.frame - position * FRAME_RATE + this.#usualDelay;
      this.#noteOffset(ahead);
      return nextRate(ahead, rate);
    }
    if (this.#recent.length < FRAMES_NEEDED) {
      // Until there are enough, `currentTime` is good only for noticing that a video is far off.
      return Math.abs(claimed) > FAR_OFF_FRAMES ? "seek" : rate;
    }
    return nextRate(this.#recent.reduce((sum, shown) => sum + aheadOf(shown), 0) / this.#recent.length, rate);
  }

  #noteOffset(ahead: number): void {
    this.#counted.largest = Math.max(this.#counted.largest, Math.abs(ahead));
  }

  /** The numbers below cover what happens from now on. */
  startCounting(): void {
    this.#counted = nothingCounted();
  }

  result(): SteeringNumbers {
    const { frames, sum, largest, seeks, rateChanges } = this.#counted;
    const rounded = (value: number) => Math.round(value * 100) / 100;
    return { averageOffsetFrames: rounded(frames > 0 ? sum / frames : 0), largestOffsetFrames: rounded(largest), seeks, rateChanges };
  }
}
