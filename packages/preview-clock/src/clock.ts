// The clock that everything follows while the project plays. While there is sound it is the sound
// output's own time, moved forward from its last report. Otherwise it is the system timer.

/** A sound output repeats itself for at most this long before it counts as stopped. */
const STUCK_AFTER_MS = 250;
/** The clock is asked many times a second, and once a second in a hidden window. */
const LEAP_MS = 5000;

/** What the sound output says about itself. In seconds, but `outputAt` is in system milliseconds. */
export interface SoundReading {
  running: boolean;
  /** The output's last report: this second was heard at that time. Both 0 when it reports nothing. */
  outputTime: number;
  outputAt: number;
  /** How far sound has been handed over, and how long until that is heard. */
  currentTime: number;
  latency: number;
}

/** Turns what the sound output says, or the system timer, into a second of the timeline. */
export class PlayClock {
  source: "sound" | "system";
  readonly #read: ((now: number) => SoundReading) | undefined;
  /** Settled at the start: to change between the two ways of reading would make the clock leap. */
  #useReport = false;
  /** This second of the timeline is heard at that second of the output. */
  #start = { second: 0, output: 0 };
  /** The last moment at which the output's time had moved. */
  #moved = { at: 0, raw: -1, second: 0 };
  #furthest = -Infinity;
  /** When it was last asked whether it has lept, and the output's own time then. */
  #before: { at: number; raw: number | undefined } | undefined;

  constructor(read?: (now: number) => SoundReading) {
    this.#read = read;
    this.source = read ? "sound" : "system";
  }

  /**
   * `second` of the timeline is heard at `output` seconds of the sound output, or now if that is
   * left out. Without sound it is always now.
   */
  startAt(now: number, second: number, output?: number): void {
    this.#furthest = -Infinity;
    this.#before = undefined;
    this.#moved = { at: now, raw: -1, second };
    const reading = this.#read?.(now);
    if (!reading) return;
    this.#useReport = reading.outputTime > 0 && reading.outputAt > 0;
    this.#start = { second, output: 0 };
    this.#start.output = output ?? this.#heard(reading, now) - second;
    this.#moved.second = this.#heard(reading, now);
  }

  /**
   * The second of the timeline that is heard now. It is before the start until the sound comes,
   * and never goes backward.
   */
  position(now: number): number {
    this.#furthest = Math.max(
      this.#furthest,
      this.source === "sound" ? this.#fromSound(now) : this.#fromSystem(now),
    );
    return this.#furthest;
  }

  /**
   * Whether the time has made a leap since this was last asked that the sound output did not make
   * with it, because the computer slept. Ask it each time before `position`.
   */
  hasLept(now: number): boolean {
    const reading = this.source === "sound" ? this.#read?.(now) : undefined;
    const raw = reading && this.#rawOf(reading);
    const before = this.#before;
    this.#before = { at: now, raw };
    if (!before || now - before.at <= LEAP_MS) return false;
    if (raw === undefined || before.raw === undefined) return true;
    // A window that was held up plays what it had handed over.
    return raw - before.raw < (now - before.at) / 2000;
  }

  #rawOf({ outputTime, currentTime }: SoundReading): number {
    return this.#useReport ? outputTime : currentTime;
  }

  /** The second of the sound output at which a second of the timeline is heard. */
  outputAt(second: number): number {
    return this.#start.output + second - this.#start.second;
  }

  #fromSystem(now: number): number {
    return this.#moved.second + (now - this.#moved.at) / 1000;
  }

  #fromSound(now: number): number {
    const reading = this.#read?.(now);
    if (!reading) return this.#fromSystem(now);
    const second = this.#heard(reading, now);
    const raw = this.#rawOf(reading);
    if (raw !== this.#moved.raw) this.#moved = { at: now, raw, second };
    if (reading.running && now - this.#moved.at <= STUCK_AFTER_MS) return second;
    this.source = "system";
    return this.#fromSystem(now);
  }

  #heard(reading: SoundReading, now: number): number {
    const output = this.#useReport
      ? reading.outputTime + (now - reading.outputAt) / 1000
      : reading.currentTime - reading.latency;
    return this.#start.second + output - this.#start.output;
  }
}
