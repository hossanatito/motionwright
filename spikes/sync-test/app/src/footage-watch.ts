// Whether the footage stands still beside the clock, for finding the cause of a freeze. Nothing
// corrects the footage after its first stop, so it stays behind by all the time it has stood still.

import { FRAME_RATE } from "./clock.ts";

const FROZEN_AFTER_MS = 3000;
/** Standing or crawling, this far behind is three seconds in all. */
const FROZEN_BEHIND_FRAMES = 3 * FRAME_RATE;
const STOPPED_AFTER_MS = 100;
/** A refresh that comes late says nothing about the footage, so no more than this of its delay counts. */
const LONGEST_STEP_MS = 50;
/** Stops with less even playing than this between them belong together. */
const APART_MS = 2000;
const STOPS_LISTED = 10;

export interface Stop {
  /** Where the clock was in the clip. */
  second: number;
  ms: number;
}

export interface DecodingNumbers {
  /** From `totalVideoFrames`. */
  decodedPerSecond: number;
  /** From `processingDuration`, which comes only with a picture that is shown. Null when none was, or when the browser does not say. */
  longestDecodeMs: number | null;
}

export interface FootageAccount {
  frozen: boolean;
  /** Where the clock was when the stops that ended the run began. */
  frozeAtSecond: number | null;
  /** The first of them, and how many there were. */
  stops: Stop[];
  stopCount: number;
  watchedSeconds: number;
  /** How often the window was drawn meanwhile. */
  refreshesPerSecond: number;
  before: DecodingNumbers;
  /** From the freeze to the end or, without one, during the longest stop. */
  during: DecodingNumbers | null;
}

interface Look {
  now: number;
  /** The clock's frame, the frame on the screen, and how many were decoded so far. */
  clock: number;
  shown: number;
  decoded: number;
}

interface Pause {
  from: Look;
  to: Look;
}

export class FootageWatch {
  readonly #frames: number;
  #first: Look | null = null;
  #last: Look | null = null;
  /** When the frame on the screen came. */
  #since: Look | null = null;
  #stillMs = 0;
  #refreshes = 0;
  #pauses: Pause[] = [];
  #decodes: { now: number; ms: number }[] = [];
  frozen = false;
  /** It has stopped at least once. */
  stalled = false;

  constructor(frames: number) {
    this.#frames = frames;
  }

  begin(now: number): void {
    this.#first = this.#last = this.#since = null;
    this.#refreshes = 0;
    this.#decodes = this.#decodes.filter((decode) => decode.now >= now);
  }

  /** A picture was decoded for the screen, and how long that took. */
  pictureDecoded(now: number, ms: number | undefined): void {
    if (ms !== undefined) this.#decodes.push({ now, ms });
  }

  /** Call it on every refresh. */
  refresh(look: Look): void {
    if (this.#first === null) this.#first = look;
    else this.#refreshes++;
    const last = this.#last ?? look;
    this.#last = look;
    if (this.#since === null || look.shown !== last.shown) {
      if (this.#stillMs > STOPPED_AFTER_MS) this.#pauses.at(-1)!.to = look;
      this.#since = look;
      this.#stillMs = 0;
    } else {
      this.#stillMs += Math.min(look.now - last.now, LONGEST_STEP_MS);
    }
    if (look.shown >= this.#frames - 1) return; // Its last frame stays, as it should.
    if (this.#stillMs > STOPPED_AFTER_MS) {
      this.stalled = true;
      if (this.#pauses.at(-1)?.from !== this.#since) this.#pauses.push({ from: this.#since, to: look });
      this.#pauses.at(-1)!.to = look;
      if (look.now - this.#since.now >= FROZEN_AFTER_MS) this.frozen = true;
    }
    if (this.stalled && look.clock - look.shown >= FROZEN_BEHIND_FRAMES) this.frozen = true;
  }

  result(): FootageAccount {
    const [first, last] = [this.#first, this.#last];
    const second = ({ clock }: Look) => Math.round((clock / FRAME_RATE) * 10) / 10;
    let trouble: Pause | null = null;
    if (this.frozen) {
      let index = this.#pauses.length - 1;
      while (index > 0 && this.#pauses[index]!.from.now - this.#pauses[index - 1]!.to.now < APART_MS) index--;
      trouble = { from: this.#pauses[index]!.from, to: last! };
    } else if (this.#pauses.length > 0) {
      trouble = this.#pauses.reduce((longest, pause) => (lengthOf(pause) > lengthOf(longest) ? pause : longest));
    }
    return {
      frozen: this.frozen,
      frozeAtSecond: this.frozen ? second(trouble!.from) : null,
      stops: this.#pauses.slice(0, STOPS_LISTED).map((pause) => ({ second: second(pause.from), ms: Math.round(lengthOf(pause)) })),
      stopCount: this.#pauses.length,
      watchedSeconds: first && last ? Math.round((last.now - first.now) / 100) / 10 : 0,
      refreshesPerSecond: first && last && last.now > first.now ? Math.round((this.#refreshes * 10_000) / (last.now - first.now)) / 10 : 0,
      before: this.#numbers(first, trouble?.from ?? last),
      during: trouble && this.#numbers(trouble.from, trouble.to),
    };
  }

  #numbers(from: Look | null, to: Look | null): DecodingNumbers {
    if (!from || !to) return { decodedPerSecond: 0, longestDecodeMs: null };
    // The picture that ends a stop is decoded during it, and comes with the refresh that ends it.
    const isLast = to === this.#last;
    const times = this.#decodes.filter(({ now }) => now >= from.now && (now < to.now || isLast)).map(({ ms }) => ms);
    const seconds = (to.now - from.now) / 1000;
    return {
      decodedPerSecond: seconds > 0 ? Math.round(((to.decoded - from.decoded) / seconds) * 10) / 10 : 0,
      longestDecodeMs: times.length > 0 ? Math.round(Math.max(...times)) : null,
    };
  }
}

const lengthOf = ({ from, to }: Pause) => to.now - from.now;
