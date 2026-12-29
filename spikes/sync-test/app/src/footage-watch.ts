// Whether the footage stands still beside the clock, for finding the cause of a freeze. Nothing
// corrects the footage after its first stop, so it stays behind by all the time it has stood still.

import { FRAME_RATE } from "./clock.ts";

const FROZEN_AFTER_MS = 3000;
/** Standing or crawling, footage that loses this much, three seconds, within ten is frozen. Short stops here and there are not. */
const FROZEN_BEHIND_FRAMES = 3 * FRAME_RATE;
const FROZEN_WITHIN_MS = 10_000;
const STOPPED_AFTER_MS = 100;
/** A stop this long is seen by anyone, even when the footage goes on by itself. */
export const LONG_STOP_MS = 500;
/** Without a refresh for longer than this, the computer slept or the window was not drawn, and nothing is known of the footage. */
export const LONGEST_GAP_MS = 1000;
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
  /** The first of all stops, and how many there were. */
  stops: Stop[];
  stopCount: number;
  /** Those of half a second or longer. */
  longStops: number;
  longestStopMs: number;
  watchedSeconds: number;
  /** How often the window was drawn meanwhile. */
  refreshesPerSecond: number;
  longestGapMs: number;
  /** Over the whole run. */
  decodedPerSecond: number;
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
  #longestGapMs = 0;
  /** How far behind the clock it was, in frames, at every refresh of the last ten seconds. */
  #behind: { now: number; frames: number }[] = [];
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
    this.#longestGapMs = 0;
    this.#behind = [];
    this.#decodes = this.#decodes.filter((decode) => decode.now >= now);
  }

  /** The window was not drawn for so long that the run says nothing. */
  get interrupted(): boolean {
    return this.#longestGapMs > LONGEST_GAP_MS;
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
    this.#longestGapMs = Math.max(this.#longestGapMs, look.now - last.now);
    const behind = look.clock - look.shown;
    this.#behind.push({ now: look.now, frames: behind });
    while (look.now - this.#behind[0]!.now > FROZEN_WITHIN_MS) this.#behind.shift();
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
    if (this.stalled && behind - Math.min(...this.#behind.map(({ frames }) => frames)) >= FROZEN_BEHIND_FRAMES) this.frozen = true;
  }

  result(): FootageAccount {
    const [first, last] = [this.#first, this.#last];
    const second = ({ clock }: Look) => Math.round((clock / FRAME_RATE) * 10) / 10;
    let trouble: Pause | null = null;
    if (this.frozen) {
      let index = this.#pauses.length - 1;
      let lostMs = lengthOf(this.#pauses[index]!);
      while (index > 0) {
        const [earlier, later] = [this.#pauses[index - 1]!, this.#pauses[index]!];
        // One further back belongs to it only if the freeze is made of stops. A mere hiccup before it does not.
        const isPart = lostMs < FROZEN_AFTER_MS - LONG_STOP_MS && last!.now - earlier.from.now <= FROZEN_WITHIN_MS;
        if (later.from.now - earlier.to.now >= APART_MS && !isPart) break;
        lostMs += lengthOf(earlier);
        index--;
      }
      trouble = { from: this.#pauses[index]!.from, to: last! };
    } else if (this.#pauses.length > 0) {
      trouble = this.#pauses.reduce((longest, pause) => (lengthOf(pause) > lengthOf(longest) ? pause : longest));
    }
    return {
      frozen: this.frozen,
      frozeAtSecond: this.frozen ? second(trouble!.from) : null,
      stops: this.#pauses.slice(0, STOPS_LISTED).map((pause) => ({ second: second(pause.from), ms: Math.round(lengthOf(pause)) })),
      stopCount: this.#pauses.length,
      longStops: this.#pauses.filter((pause) => lengthOf(pause) >= LONG_STOP_MS).length,
      longestStopMs: Math.round(Math.max(0, ...this.#pauses.map(lengthOf))),
      longestGapMs: Math.round(this.#longestGapMs),
      decodedPerSecond: this.#numbers(first, last).decodedPerSecond,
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
