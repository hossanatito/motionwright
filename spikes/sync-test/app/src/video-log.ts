// What a video went through while it was played, for finding out why one stood still.

const FIRST_KEPT = 40;
const LAST_KEPT = 20;
/** A video that shows no new frame is noted after this long, and again after each further second. */
const STILL_FROM_MS = 500;
const STILL_AGAIN_MS = 1000;

/** What `getVideoPlaybackQuality` counts, from when the video was made or from when playing began. */
export interface FrameCounts {
  /** `totalVideoFrames`. While a video stands still, this says whether frames are still being decoded. */
  decoded: number;
  dropped: number;
}

/** How a video is at a moment. */
export interface VideoState extends FrameCounts {
  /** In seconds. */
  currentTime: number;
  /** The frame on the screen. */
  shown: number;
  /** The element's `readyState`: 4 is enough to go on playing, 2 only the frame it stands on. */
  ready: number;
  /** The loaded part around `currentTime`, in seconds. Null when that place is not loaded. */
  buffered: [from: number, to: number] | null;
}

/** Its counts are since playing began. */
export interface VideoEvent extends VideoState {
  /** Since playing began. */
  ms: number;
  /** The clock's frame, when the video follows a clock. */
  clock: number | null;
  /** The browser's name for it, or what the app asked for. */
  what: string;
}

export interface VideoAccount {
  events: VideoEvent[];
  /** How many more there were, between the first and the last ones. */
  leftOut: number;
  /** Since playing began: frames handed on for showing, and those of them that never were. */
  framesDecoded: number;
  framesDropped: number;
}

const rounded = (value: number, digits: number) => Number(value.toFixed(digits));

export class VideoLog {
  #startedAt: number | null = null;
  #before: FrameCounts = { decoded: 0, dropped: 0 };
  #events: VideoEvent[] = [];
  #leftOut = 0;
  #shown: number | null = null;
  #noteAt = 0;

  /** Notes what happens from now on. */
  begin(now: number, counts: FrameCounts): void {
    this.#startedAt = now;
    this.#before = counts;
    this.#events = [];
    this.#leftOut = 0;
    this.#shown = null;
  }

  /** Whether to add an entry because the video stands still. Call it on every refresh with the frame on the screen. */
  standsStill(now: number, shown: number): boolean {
    if (this.#startedAt === null) return false;
    if (shown !== this.#shown) {
      this.#shown = shown;
      this.#noteAt = now + STILL_FROM_MS;
      return false;
    }
    if (now < this.#noteAt) return false;
    this.#noteAt += STILL_AGAIN_MS;
    return true;
  }

  add(now: number, clock: number | null, what: string, { currentTime, shown, ready, buffered, decoded, dropped }: VideoState): void {
    if (this.#startedAt === null) return;
    this.#events.push({
      ms: Math.round(now - this.#startedAt),
      clock,
      what,
      currentTime: rounded(currentTime, 3),
      shown,
      ready,
      buffered: buffered && [rounded(buffered[0], 2), rounded(buffered[1], 2)],
      decoded: decoded - this.#before.decoded,
      dropped: dropped - this.#before.dropped,
    });
    if (this.#events.length > FIRST_KEPT + LAST_KEPT) {
      this.#events.splice(FIRST_KEPT, 1);
      this.#leftOut++;
    }
  }

  result({ decoded, dropped }: FrameCounts): VideoAccount {
    return {
      events: [...this.#events],
      leftOut: this.#leftOut,
      framesDecoded: decoded - this.#before.decoded,
      framesDropped: dropped - this.#before.dropped,
    };
  }
}

const FLOWING_FRAMES = 6;
const LARGEST_GAP_MS = 100;

/** From when frames came one after the other, given the times at which they came. Null when they have not yet. */
export function flowingFrom(times: number[]): number | null {
  let from = 0;
  for (let index = 0; index < times.length; index++) {
    if (index > 0 && times[index]! - times[index - 1]! > LARGEST_GAP_MS) from = index;
    if (index - from + 1 === FLOWING_FRAMES) return times[from]!;
  }
  return null;
}
