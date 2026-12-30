// Keeps a playing video with the clock, by the frames that really came on the screen. A video's
// own `currentTime` does not say what is shown: Chrome can show a frame most of a frame earlier or
// later than it, and go on doing so.
//
// Places are in frames of the timeline, with a fraction, whatever the clip's own speed is. Rates
// are relative to that speed, so 1 is the usual one.

const NUDGE = 0.05;
const HURRY = 0.5;
/** Further off than this, a nudge would take many seconds. */
const HURRY_FROM_SECONDS = 0.1;
/**
 * Up to here a video hurries to its place within two seconds. A jump empties the decoder and can
 * take longer on some computers, and one that misses asks for the next.
 */
const JUMP_FROM_SECONDS = 1;
/**
 * Chrome shows a video in a fixed rhythm of refreshes, so a correction moves what is seen by a
 * whole frame at once. Within half a frame it could only make things worse, and at just over half
 * it would soon be undone.
 */
const CORRECT_FROM_FRAMES = 0.75;

/** This much of that is left when a correction ends. */
const CORRECTED_AT_FRAMES = 0.1;
/**
 * Slower than this, one picture stays for so many frames of the timeline that only its own length
 * is a fair measure of how far off it is. Its time is then exact enough to need no average.
 */
const SLOW_BELOW = 0.25;

/** A hurry that has not brought it much nearer by then is given up for a while. */
const HURRY_FOR_MS = 2000;
const REST_FOR_MS = 10_000;

/** One frame says little, because it can only come with a refresh. These are averaged. */
const FRAMES_NEEDED = 3;
const FRAMES_AVERAGED = 6;
/** Without a new frame for this long, and for three of its frames, a video stands still. */
const STILL_AFTER_MS = 100;
/** Without enough frames for this long after a jump, they will not come by themselves. */
const FLOWING_AFTER_MS = 3000;
/** A jump goes no further ahead than this. One that takes longer lands behind, but near enough. */
const FURTHEST_AIM_SECONDS = 3;
const FIRST_AIM_SECONDS = 0.1;
/**
 * After this many jumps in a row that all missed, the video first has to play evenly for a while.
 * Each jump empties the decoder, so they may be what keeps it behind.
 */
const MISSES_IN_A_ROW = 3;
const EVEN_FOR_MS = 1000;

interface Shown {
  frame: number;
  at: number;
}

export interface Moment {
  now: number;
  /** Where the clock is, and where the video's `currentTime` says that it is. */
  position: number;
  claimed: number;
  rate: number;
  /** How much longer things take on this computer: see `RefreshRate`. */
  slowness?: number;
}

export class Steering {
  readonly #framesPerSecond: number;
  /** A frame that is due comes with the next refresh: on average half of one later. */
  readonly #usualDelay: number;
  readonly #stillAfterMs: number;
  /** For how many frames of the timeline a picture stays, in a slow video. Otherwise 1. */
  readonly #unit: number;
  /** The other videos on the screen, which this one also stays close to. */
  readonly #group: ReadonlySet<Steering>;
  /** Announced, but not on the screen yet. */
  #coming: Shown[] = [];
  /** The frames shown last, since the last jump or change of rate. */
  #recent: Shown[] = [];
  /** The frame on the screen, since the last jump. */
  #newest: Shown | undefined;
  #since = 0;
  #slowness = 1;
  /** The hurry that goes on: since when, and how far off it was then. */
  #hurry: { since: number; off: number } | undefined;
  /** Until then a hurry is of no use, because the last one brought it no nearer. */
  #noHurryUntil = -Infinity;
  /** How far ahead the last frames were on average, unless that is unknown or being changed. */
  #average: number | undefined;
  /** Since a jump: too few frames have come to tell where it led. */
  #judging = false;
  /** A jump was asked for and has not ended. */
  #jumping = false;
  /** How many jumps in a row led too far off, or to no frames. */
  #missed = 0;
  /** Since when new frames have come without a stop. */
  #evenSince = 0;
  /** How far ahead a jump should go, because the clock moves on until frames flow again. */
  #aimSeconds = FIRST_AIM_SECONDS;

  constructor(
    {
      framesPerSecond,
      refreshHz,
      speed,
    }: Record<"framesPerSecond" | "refreshHz" | "speed", number>,
    group: ReadonlySet<Steering> = new Set(),
  ) {
    this.#framesPerSecond = framesPerSecond;
    this.#usualDelay = framesPerSecond / refreshHz / 2;
    this.#stillAfterMs = Math.max(STILL_AFTER_MS, (3 * 1000) / (framesPerSecond * speed));
    this.#unit = speed < SLOW_BELOW ? 1 / speed : 1;
    this.#group = group;
  }

  /** It plays at its usual rate and is known to be close enough. */
  get settled(): boolean {
    return this.#average !== undefined && !this.#mustGiveWay(this.#average);
  }

  /** The video starts to follow the clock. */
  begin(now: number): void {
    this.#forget(now);
    this.#judging = false;
    this.#jumping = false;
    this.#missed = 0;
  }

  /** The video was sent to `target`, by the one who drives it or because `decide` said "seek". */
  jump(now: number): void {
    this.#forget(now);
    this.#judging = true;
    this.#jumping = true;
  }

  /** That jump has ended. */
  sought(now: number): void {
    this.#forget(now);
    this.#jumping = false;
  }

  /** Where a jump should go, in a video that ends at `end`: never to that itself, where it stops. */
  target(position: number, end: number): number {
    return Math.min(position + this.#aimSeconds * this.#framesPerSecond, end - 0.5);
  }

  /** The browser says that this frame comes on the screen at that time, often just before it does. */
  announce(frame: number, at: number): void {
    this.#coming.push({ frame, at });
  }

  /** The rate that the video should play at from now on, or "seek". Call it on every refresh. */
  decide({ now, position, claimed, rate, slowness = 1 }: Moment): number | "seek" {
    this.#slowness = slowness;
    /** How far ahead a frame was when it came on the screen. */
    const aheadOf = ({ frame, at }: Shown) =>
      frame - (position - ((now - at) / 1000) * this.#framesPerSecond) + this.#usualDelay;
    this.#takeShown(now);

    const wanted = this.#next(now, position, claimed - position, rate, aheadOf);
    const mustWait = this.#missed >= MISSES_IN_A_ROW && !this.#playsEvenly(now);
    const next = wanted === "seek" && mustWait ? rate : wanted;
    if (next === "seek") this.jump(now);
    else if (next !== rate) {
      this.#since = now;
      this.#recent = [];
    }
    return next;
  }

  #forget(now: number): void {
    this.#since = now;
    this.#recent = [];
    this.#newest = undefined;
    this.#average = undefined;
  }

  #takeShown(now: number): void {
    const shown = this.#coming.filter(({ at }) => at <= now);
    this.#coming = this.#coming.filter(({ at }) => at > now);
    for (const one of shown) {
      if (one.at <= this.#since) continue;
      if (
        this.#newest === undefined ||
        one.at - this.#newest.at > this.#stillAfterMs * this.#slowness
      ) {
        this.#evenSince = one.at;
        // The first frame after a jump can stand alone for long, and says nothing of the others.
        if (this.#judging) this.#recent = [];
      }
      this.#recent.push(one);
      this.#newest = one;
    }
    this.#recent = this.#recent.slice(-FRAMES_AVERAGED);
  }

  #playsEvenly(now: number): boolean {
    const isMoving =
      this.#newest !== undefined && now - this.#newest.at <= this.#stillAfterMs * this.#slowness;
    return isMoving && now - this.#evenSince >= EVEN_FOR_MS;
  }

  #next(
    now: number,
    position: number,
    claimedAhead: number,
    rate: number,
    aheadOf: (shown: Shown) => number,
  ): number | "seek" {
    this.#average = undefined;
    if (this.#jumping) return rate;
    const average = () => {
      const last = this.#unit > 1 ? this.#recent.slice(-1) : this.#recent;
      return last.reduce((sum, shown) => sum + aheadOf(shown), 0) / last.length;
    };
    const jumpFrom = this.#jumpFrom;

    if (this.#judging) {
      // The first frame after a jump can stand alone for a while. Another jump now would only do
      // the same again, and could go on for ever.
      if (this.#recent.length < FRAMES_NEEDED) {
        if (now - this.#since <= FLOWING_AFTER_MS * this.#slowness) return rate;
        this.#missed++;
        return "seek";
      }
      this.#judging = false;
      const missedBy = average();
      this.#missed = Math.abs(missedBy) > jumpFrom ? this.#missed + 1 : 0;
      // As far as it missed by, the next one has to go further, or less far.
      const aim = this.#aimSeconds - missedBy / this.#framesPerSecond;
      this.#aimSeconds = Math.min(FURTHEST_AIM_SECONDS, Math.max(0, aim));
    }
    // After a pause of the page the newest frame is old too, but then the next waits to be shown.
    const newest = this.#newest;
    if (
      newest &&
      now - newest.at > this.#stillAfterMs * this.#slowness &&
      this.#coming.length === 0
    ) {
      // It still shows its newest frame, so that is how far behind it really is. To hurry is of use
      // only when it plays again, so it is judged from then on.
      this.#hurry = undefined;
      return this.#rateFor(newest.frame - position + this.#usualDelay, rate, now);
    }
    if (this.#recent.length < (this.#unit > 1 ? 1 : FRAMES_NEEDED)) {
      // Until there are enough, `currentTime` is good only for noticing that a video is far off.
      return Math.abs(claimedAhead) > jumpFrom ? "seek" : rate;
    }
    const ahead = average();
    const next = this.#rateFor(ahead, rate, now);
    if (rate !== 1 || next !== 1) return next;
    if (this.#mustGiveWay(ahead)) return nudge(ahead);
    this.#average = ahead;
    return 1;
  }

  get #jumpFrom(): number {
    const seconds = JUMP_FROM_SECONDS * Math.min(3, this.#slowness);
    return Math.max(seconds * this.#framesPerSecond, 3 * this.#unit);
  }

  #rateFor(ahead: number, rate: number, now: number): number | "seek" {
    const off = Math.abs(ahead);
    if (off > this.#jumpFrom) return "seek";
    const hurryFrom = HURRY_FROM_SECONDS * this.#framesPerSecond;
    if (off > (this.#unit > 1 ? Math.max(hurryFrom, 2 * this.#unit) : hurryFrom)) {
      if (ahead > 0) return 1 - HURRY;
      return this.#canHurry(off, now) ? 1 + HURRY : 1;
    }
    this.#hurry = undefined;
    const enough = CORRECTED_AT_FRAMES * this.#unit;
    const isStillOff = (rate > 1 && ahead < -enough) || (rate < 1 && ahead > enough);
    return off >= CORRECT_FROM_FRAMES * this.#unit || isStillOff ? nudge(ahead) : 1;
  }

  /** To play faster takes more work, and a computer that is too slow only falls further behind. */
  #canHurry(off: number, now: number): boolean {
    if (now < this.#noHurryUntil) return false;
    this.#hurry ??= { since: now, off };
    if (now - this.#hurry.since < HURRY_FOR_MS) return true;
    const helps = off < this.#hurry.off / 2;
    this.#hurry = undefined;
    if (!helps) this.#noHurryUntil = now + REST_FOR_MS;
    return helps;
  }

  /**
   * Two videos can be off on either side of the clock. Then the one further from it moves. When
   * both are as far, the first to be asked does: its average is then unknown to the other.
   */
  #mustGiveWay(ahead: number): boolean {
    for (const other of this.#group) {
      if (other === this || other.#average === undefined) continue;
      const apart = Math.abs(ahead - other.#average);
      if (apart >= CORRECT_FROM_FRAMES * this.#unit && Math.abs(ahead) >= Math.abs(other.#average))
        return true;
    }
    return false;
  }
}

const nudge = (ahead: number): number => (ahead > 0 ? 1 - NUDGE : 1 + NUDGE);

const RENEW_AFTER_MS = 5000;
const RENEW_AGAIN_MS = 10_000;
const LOST_AFTER_MS = 8000;
/** This many frames, each soon after the last, are a video that plays. */
const FRAMES_IN_A_ROW = 5;
const SOON_MS = 500;

/**
 * For a video that jumps cannot get going, because the browser's decoder has starved. A new video
 * gets a new decoder. If that does not help either, the user is told, and it is tried on and on.
 */
export class Rescue {
  #playedAt = 0;
  #renewedAt = -Infinity;
  #inARow = 0;
  #lastAt = -Infinity;

  /** From now on the video should be playing. */
  begin(now: number): void {
    this.#playedAt = now;
    this.#renewedAt = -Infinity;
    this.#inARow = 0;
  }

  /**
   * Until now so much time has passed in which nothing could play. It does not count. What began in
   * that time begins now.
   */
  skip(ms: number, now: number): void {
    this.#playedAt = Math.min(now, this.#playedAt + ms);
    this.#renewedAt = Math.min(now, this.#renewedAt + ms);
  }

  sawFrame(at: number, slowness = 1): void {
    this.#inARow = at - this.#lastAt < SOON_MS * slowness ? this.#inARow + 1 : 1;
    this.#lastAt = at;
    if (this.#inARow >= FRAMES_IN_A_ROW) this.#playedAt = at;
  }

  /** True once each time that a new video should take the place of this one. */
  mustRenew(now: number, slowness = 1): boolean {
    if (
      now - this.#playedAt < RENEW_AFTER_MS * slowness ||
      now - this.#renewedAt < RENEW_AGAIN_MS * slowness
    ) {
      return false;
    }
    this.#renewedAt = now;
    return true;
  }

  isLost(now: number, slowness = 1): boolean {
    return now - this.#playedAt > LOST_AFTER_MS * slowness;
  }
}
