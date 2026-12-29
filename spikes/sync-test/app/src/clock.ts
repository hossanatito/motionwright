// The clock everything follows. While there is sound it is the sound output's own
// time, moved forward from its last report; otherwise it is the system timer.

export const FRAME_RATE = 30;

/** A silent output repeats itself for at most this long before it counts as stopped. */
const STUCK_AFTER_MS = 250;
/** Between two readings, sound and system timer may part by one frame before it is a drop-out. */
const JUMP_SECONDS = 1 / FRAME_RATE;

/** The frame that is due at a time, kept inside the video. */
export function frameAt(seconds: number, fps: number, frames: number): number {
  return Math.min(Math.max(Math.floor(seconds * fps + 1e-6), 0), frames - 1);
}

/** What the sound output says about itself. Seconds, except `outputAt`, which is in system milliseconds. */
export interface SoundReading {
  running: boolean;
  /** The output's last report: this second was heard at that system time. Both 0 when it reports nothing. */
  outputTime: number;
  outputAt: number;
  /** How far sound has been prepared, and how long until that is heard. */
  currentTime: number;
  latency: number;
}

/** The second of the output that is being heard at `now`. */
export function audibleTime(reading: SoundReading, now: number, useReport: boolean): number {
  return useReport ? reading.outputTime + (now - reading.outputAt) / 1000 : reading.currentTime - reading.latency;
}

export const reportsTime = (reading: SoundReading): boolean => reading.outputTime > 0 && reading.outputAt > 0;

/** Turns readings of the sound output, or the system timer, into a position in the clip. */
export class PlayClock {
  source: "sound" | "system";
  /** The sound stopped, or jumped by more than a frame. */
  lostSound = false;
  /** The furthest the sound's time has been from the system timer since the start, in milliseconds. */
  driftMs = 0;

  readonly #read: ((now: number) => SoundReading) | null;
  /** Settled at the start: changing between the two ways of reading would make the clock jump. */
  #useReport = false;
  #start = { at: 0, clip: 0, output: 0 };
  #lastMoved = { at: 0, raw: -1, position: 0 };
  #lastRead: { at: number; heard: number } | null = null;
  #position = -Infinity;

  constructor(read: ((now: number) => SoundReading) | null) {
    this.#read = read;
    this.source = read ? "sound" : "system";
  }

  /** `clip` seconds of the clip are heard at `output` seconds of the sound output. Without sound, at `now`. */
  startAt(now: number, clip: number, output: number): void {
    const reading = this.#read?.(now);
    this.#useReport = reading !== undefined && reportsTime(reading);
    const heard = reading ? audibleTime(reading, now, this.#useReport) : output;
    this.#start = { at: now, clip: clip + heard - output, output: heard };
    this.#lastMoved = { at: now, raw: -1, position: this.#start.clip };
    this.#lastRead = null;
    this.#position = -Infinity;
  }

  /** The position in the clip at `now`, in seconds. It never goes backward. */
  position(now: number): number {
    const reached = this.source === "sound" ? this.#fromSound(now) : this.#fromSystem(now);
    this.#position = Math.max(this.#position, reached);
    return this.#position;
  }

  /** The second of the clip that belongs to a moment of the sound output. */
  clipSecondAt(output: number): number {
    return this.#start.clip + output - this.#start.output;
  }

  #fromSystem(now: number): number {
    return this.#lastMoved.position + (now - this.#lastMoved.at) / 1000;
  }

  #fromSound(now: number): number {
    const reading = this.#read!(now);
    const raw = this.#useReport ? reading.outputTime : reading.currentTime;
    const heard = audibleTime(reading, now, this.#useReport);
    const position = this.#start.clip + heard - this.#start.output;

    if (raw !== this.#lastMoved.raw) this.#lastMoved = { at: now, raw, position };
    if (!reading.running || now - this.#lastMoved.at > STUCK_AFTER_MS) {
      this.lostSound = true;
      this.source = "system";
      return this.#fromSystem(now);
    }

    if (this.#lastRead) {
      const jump = heard - this.#lastRead.heard - (now - this.#lastRead.at) / 1000;
      if (Math.abs(jump) > JUMP_SECONDS) this.lostSound = true;
    }
    this.#lastRead = { at: now, heard };
    const drift = (heard - this.#start.output) * 1000 - (now - this.#start.at);
    if (Math.abs(drift) > Math.abs(this.driftMs)) this.driftMs = drift;
    return position;
  }
}

const NUDGE = 0.05;
const HURRY = 0.5;
/** Further off than this, a nudge would take many seconds. */
const HURRY_FROM_FRAMES = 3;
/**
 * Up to here a video hurries to its place within two seconds. A jump empties the decoder and can take
 * longer on some computers, and one jump that misses asks for the next.
 */
export const JUMP_FROM_FRAMES = 30;
/**
 * Chrome shows a video in a fixed rhythm of refreshes, so a correction moves what is seen by a whole
 * frame at once. Within half a frame it could only make things worse, and at just over half it would
 * soon be undone. Three quarters is also where a video starts to come a whole frame early at 60 Hz.
 * The same holds between two videos, which `Steering` sees to.
 */
export const CORRECT_FROM_FRAMES = 0.75;

/** The speed that brings a video back to the clock. */
export const nudge = (aheadFrames: number): number => (aheadFrames > 0 ? 1 - NUDGE : 1 + NUDGE);

/**
 * How fast a video should play next, given how many frames it is ahead of the
 * clock, or "seek" when it is too far off for that.
 */
export function nextRate(aheadFrames: number, rate: number): number | "seek" {
  const off = Math.abs(aheadFrames);
  if (off > JUMP_FROM_FRAMES) return "seek";
  if (off > HURRY_FROM_FRAMES) return aheadFrames > 0 ? 1 - HURRY : 1 + HURRY;
  const stillCorrecting = (rate > 1 && aheadFrames < -0.1) || (rate < 1 && aheadFrames > 0.1);
  return off >= CORRECT_FROM_FRAMES || stillCorrecting ? nudge(aheadFrames) : 1;
}
