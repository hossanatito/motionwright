// Keeps a playing video with the clock, by the frames that really came on the screen.
// A video's own `currentTime` does not say what is shown: Chrome can show a frame most of a
// frame earlier or later than it, and go on doing so.

import { CORRECT_FROM_FRAMES, FRAME_RATE, JUMP_FROM_FRAMES, nextRate, nudge } from "./clock.ts";

const FRAME_MS = 1000 / FRAME_RATE;
/** One frame says little, because it can only come with a refresh. These are averaged. */
const FRAMES_NEEDED = 3;
const FRAMES_AVERAGED = 6;
/** Without a new frame for this long, the video stands still and what it showed before says nothing. */
const STALLED_AFTER_MS = 3 * FRAME_MS;
/** Without enough frames for this long after a seek, they will not come by themselves. */
const FLOWING_AFTER_MS = 3000;

/** A jump goes no further ahead of the clock than this. One that takes longer lands behind, and near enough to try again from. */
const FURTHEST_AIM_SECONDS = 3;
/** After this many jumps in a row that all missed, the video first has to play evenly for a while. Each jump empties the decoder, so they may be what keeps it behind. */
const MISSES_IN_A_ROW = 3;
const EVEN_FOR_MS = 1000;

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
  /** How far ahead the frames shown last were on average. Null when that is not known, or is being changed. */
  #average: number | null = null;
  /** Since a seek: not enough frames have come yet to tell where it led. */
  #judging = false;
  /** A seek was asked for and has not ended. */
  #seeking = false;
  /** How many seeks in a row led too far off, or to no frames. */
  #missed = 0;
  /** Since when new frames have come without a stop. */
  #evenSince = 0;
  /** How far ahead of the clock the next seek should go, because the clock moves on until frames flow again. */
  #aimSeconds = 0.1;
  /** Why the last seek was asked for, for the report. */
  jumpedBecause: "no new frames" | "no frames after the last jump" | "too far off" = "too far off";
  #others: Steering[] = [];
  #counted = nothingCounted();

  constructor(refreshHz: number) {
    this.#usualDelay = FRAME_RATE / refreshHz / 2;
  }

  /** Videos that play at once are also kept close to each other. Each on its own may be off on either side of the clock. */
  static together(steerings: Steering[]): void {
    for (const steering of steerings) steering.#others = steerings.filter((other) => other !== steering);
  }

  /** Playing at the usual speed, known to be close enough, and not about to give way to another video. */
  get settled(): boolean {
    return this.#average !== null && !this.#mustJoinAnother(this.#average);
  }

  /** The video starts to follow the clock. */
  begin(now: number): void {
    this.#forget(now);
    this.#judging = false;
    this.#seeking = false;
    this.#missed = 0;
  }

  /** The seek that `decide` asked for has ended. */
  sought(now: number): void {
    this.#forget(now);
    this.#seeking = false;
  }

  /** Where the seek that `decide` asked for should go, in a clip of `length`, all in seconds. Never to the very end, where a video stops. */
  target(position: number, length: number): number {
    return Math.min(position + this.#aimSeconds, length - 0.5 / FRAME_RATE);
  }

  #forget(now: number): void {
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
      if (this.#newest === null || shown.at - this.#newest.at > STALLED_AFTER_MS) {
        this.#evenSince = shown.at;
        // The first frame after a seek can stand alone for long, and then does not tell where the others are.
        if (this.#judging) this.#recent = [];
      }
      this.#recent.push(shown);
      this.#newest = shown;
      this.#noteOffset(aheadOf(shown));
      this.#counted.frames++;
      this.#counted.sum += aheadOf(shown);
    }
    this.#recent = this.#recent.slice(-FRAMES_AVERAGED);

    const wanted = this.#next(now, (currentTime - position) * FRAME_RATE, rate, position, aheadOf);
    const next = wanted === "seek" && this.#missed >= MISSES_IN_A_ROW && !this.#playsEvenly(now) ? rate : wanted;
    if (next === "seek") {
      this.#counted.seeks++;
      this.#forget(now);
      this.#judging = true;
      this.#seeking = true;
    } else if (next !== rate) {
      this.#counted.rateChanges++;
      this.#since = now;
      this.#recent = [];
    }
    return next;
  }

  #playsEvenly(now: number): boolean {
    return this.#newest !== null && now - this.#newest.at <= STALLED_AFTER_MS && now - this.#evenSince >= EVEN_FOR_MS;
  }

  #next(now: number, claimed: number, rate: number, position: number, aheadOf: (shown: { frame: number; at: number }) => number): number | "seek" {
    this.#average = null;
    if (this.#seeking) return rate;
    if (this.#judging) {
      // A seek empties the decoder, so its first frame can stand alone for a while. Another seek now
      // would only do the same again, and could go on for ever.
      this.jumpedBecause = "no frames after the last jump";
      if (this.#recent.length < FRAMES_NEEDED) {
        if (now - this.#since <= FLOWING_AFTER_MS) return rate;
        this.#missed++;
        return "seek";
      }
      this.#judging = false;
      const missedBy = this.#mean(aheadOf);
      this.#missed = Math.abs(missedBy) > JUMP_FROM_FRAMES ? this.#missed + 1 : 0;
      // As far as it missed by, the next one has to go further, or less far.
      this.#aimSeconds = Math.min(FURTHEST_AIM_SECONDS, Math.max(0, this.#aimSeconds - missedBy / FRAME_RATE));
    }
    // After a pause of the page the newest frame is old too, but then the next one is waiting to be shown.
    if (this.#newest !== null && now - this.#newest.at > STALLED_AFTER_MS && this.#coming.length === 0) {
      // It still shows its newest frame, so that is how far behind it really is.
      const ahead = this.#newest.frame - position * FRAME_RATE + this.#usualDelay;
      this.#noteOffset(ahead);
      this.jumpedBecause = "no new frames";
      return nextRate(ahead, rate);
    }
    this.jumpedBecause = "too far off";
    if (this.#recent.length < FRAMES_NEEDED) {
      // Until there are enough, `currentTime` is good only for noticing that a video is far off.
      return Math.abs(claimed) > JUMP_FROM_FRAMES ? "seek" : rate;
    }
    const average = this.#mean(aheadOf);
    const next = nextRate(average, rate);
    if (rate !== 1 || next !== 1) return next;
    if (this.#mustJoinAnother(average)) return nudge(average);
    this.#average = average;
    return 1;
  }

  #mean(aheadOf: (shown: { frame: number; at: number }) => number): number {
    return this.#recent.reduce((sum, shown) => sum + aheadOf(shown), 0) / this.#recent.length;
  }

  /**
   * Whether this video is too far from another one and has to give way, because it is the one further
   * from the clock. When both are as far, the first to be asked goes: its average is then unknown to the other.
   */
  #mustJoinAnother(average: number): boolean {
    return this.#others.some((video) => {
      const other = video.#average;
      return other !== null && Math.abs(average - other) >= CORRECT_FROM_FRAMES && Math.abs(average) >= Math.abs(other);
    });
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

