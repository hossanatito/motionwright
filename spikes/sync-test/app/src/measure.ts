// Keeps the numbers of a run, and notices whatever makes a run worthless.

import { FRAME_RATE } from "./clock.ts";

export const LAYERS = ["footage", "hyperframes", "remotion"] as const;
export type LayerName = (typeof LAYERS)[number];
export type PerLayer<T> = Record<LayerName, T>;

/** A layer may be this many frames from the clock, and from any other layer. A moment beyond it fails a run. */
export const FRAMES_ALLOWED = 1;
const STRETCHES_LISTED = 40;
/** At 60 refreshes a second this means that at least one was skipped. */
const LATE_REFRESH_MS = 25;
/** A layer that is not moving with the clock by now fails its run. A video that stood still for a second needs most of it to catch up. */
const LEAD_IN_LIMIT_MS = 4000;
/** Of the screen, and of the window during each run. */
const SLOWEST_REFRESH_HZ = 50;
const SAMPLES_WANTED = 0.95;

/** One screen refresh: the clock's frame, and the frame each layer last said it was showing. */
export interface Sample {
  at: number;
  clock: number;
  shown: PerLayer<number>;
}

/** Moments that were off, one after the other. The frames are those of the first. */
export type OffStretch = PerLayer<number> & {
  /** Where in the clip it began, and how long it lasted. */
  second: number;
  ms: number;
  /** It began right after a refresh that came late. */
  afterLateRefresh: boolean;
  /**
   * It began with every layer off and none away from the others, so the clock had jumped. Not after a
   * late refresh: then everything is behind together simply because nothing was drawn.
   */
  allTogether: boolean;
  clock: number;
  sinceLastRefreshMs: number;
};

export interface OffStretches {
  count: number;
  longestMs: number;
  afterLateRefresh: number;
  allTogether: number;
  /** The first ones, for finding out why. */
  first: OffStretch[];
}

export interface Measured {
  samples: number;
  /** How often the window was drawn, and how many samples that should have made. */
  drawnHz: number;
  samplesExpected: number;
  worstGapFrames: PerLayer<number>;
  worstBetweenLayers: number;
  samplesOverOneFrame: number;
  /** The frame the clock was on when measuring began. */
  measuredFrom: number;
  /** Different frames shown by the layer that showed fewest, of those the run covered. */
  framesShown: number;
  framesExpected: number;
  offStretches: OffStretches;
}

const perLayer = <T>(value: (layer: LayerName) => T): PerLayer<T> => ({
  footage: value("footage"),
  hyperframes: value("hyperframes"),
  remotion: value("remotion"),
});

const widestGap = (shown: PerLayer<number>): number => {
  const frames = LAYERS.map((layer) => shown[layer]);
  return Math.max(...frames) - Math.min(...frames);
};

const furthestFromClock = ({ clock, shown }: Sample): number => Math.max(...LAYERS.map((layer) => Math.abs(clock - shown[layer])));

/** What every moment of a run is held to. */
export const staysTogether = (sample: Sample): boolean =>
  furthestFromClock(sample) <= FRAMES_ALLOWED && widestGap(sample.shown) <= FRAMES_ALLOWED;

const rounded = (value: number, digits: number) => Number(value.toFixed(digits));

export class Measurement {
  readonly #from: number;
  readonly #to: number;
  readonly #worst = perLayer(() => 0);
  readonly #seen = perLayer(() => new Set<number>());
  readonly #stretches: OffStretches = { count: 0, longestMs: 0, afterLateRefresh: 0, allTogether: 0, first: [] };
  #stretch: { startedAt: number; found: OffStretch } | null = null;
  #samples = 0;
  #over = 0;
  #worstBetween = 0;
  #firstAt: number | null = null;
  #lastAt = 0;

  /** Covers frames `from` up to, not including, `to`. */
  constructor(from: number, to: number) {
    this.#from = from;
    this.#to = to;
  }

  add(sample: Sample): void {
    const { at, clock, shown } = sample;
    const sinceLastRefreshMs = this.#firstAt === null ? 0 : at - this.#lastAt;
    this.#firstAt ??= at;
    this.#lastAt = at;
    this.#samples++;

    let closest = Infinity;
    for (const layer of LAYERS) {
      const gap = Math.abs(clock - shown[layer]);
      closest = Math.min(closest, gap);
      this.#worst[layer] = Math.max(this.#worst[layer], gap);
      if (shown[layer] >= this.#from && shown[layer] < this.#to) this.#seen[layer].add(shown[layer]);
    }
    const between = widestGap(shown);
    this.#worstBetween = Math.max(this.#worstBetween, between);

    if (staysTogether(sample)) {
      this.#endStretch(at);
      return;
    }
    this.#over++;
    const afterLateRefresh = sinceLastRefreshMs > LATE_REFRESH_MS;
    this.#stretch ??= {
      startedAt: at,
      found: {
        second: rounded(clock / FRAME_RATE, 2),
        ms: 0,
        afterLateRefresh,
        allTogether: !afterLateRefresh && closest > FRAMES_ALLOWED && between <= FRAMES_ALLOWED,
        clock,
        ...shown,
        sinceLastRefreshMs: Math.round(sinceLastRefreshMs),
      },
    };
  }

  #endStretch(at: number): void {
    if (this.#stretch === null) return;
    const { startedAt, found } = this.#stretch;
    this.#stretch = null;
    found.ms = Math.round(at - startedAt);
    this.#stretches.count++;
    this.#stretches.longestMs = Math.max(this.#stretches.longestMs, found.ms);
    if (found.afterLateRefresh) this.#stretches.afterLateRefresh++;
    if (found.allTogether) this.#stretches.allTogether++;
    if (this.#stretches.first.length < STRETCHES_LISTED) this.#stretches.first.push(found);
  }

  /** Ends the run. */
  result(): Measured {
    const lasted = this.#lastAt - (this.#firstAt ?? 0);
    const drawnHz = lasted > 0 ? ((this.#samples - 1) * 1000) / lasted : 0;
    this.#endStretch(this.#lastAt + (drawnHz > 0 ? 1000 / drawnHz : 0));
    const framesExpected = this.#to - this.#from;
    return {
      samples: this.#samples,
      drawnHz: rounded(drawnHz, 1),
      samplesExpected: Math.round((drawnHz * framesExpected) / FRAME_RATE),
      worstGapFrames: { ...this.#worst },
      worstBetweenLayers: this.#worstBetween,
      samplesOverOneFrame: this.#over,
      measuredFrom: this.#from,
      framesShown: Math.min(...LAYERS.map((layer) => this.#seen[layer].size)),
      framesExpected,
      offStretches: this.#stretches,
    };
  }
}

/**
 * The time between the clock's start and the first sample. A live page needs a moment to answer its
 * first moving frame, and that answer is old by the time it comes, so measuring waits until every layer
 * has caught up with the clock. It also waits until no video is being corrected, which can put it off
 * once more. The report says at which frame that was, so a slow start stays visible.
 */
export class LeadIn {
  /** The layers that did not get there in time. */
  late: LayerName[] = [];
  /** A video was still being corrected when the time was up. No fault of a layer, so it is only noted. */
  stillCorrecting = false;
  /** How long it has taken so far, and which layers it had to wait for last. Not those that never got there. */
  ms = 0;
  waitedFor: LayerName[] = [];
  #startedAt: number | null = null;

  /** Whether measuring begins with this refresh. `correcting` names the videos that are being corrected. */
  isOver(sample: Sample, correcting: LayerName[]): boolean {
    const { at, clock, shown } = sample;
    this.#startedAt ??= at;
    this.ms = at - this.#startedAt;
    const off = LAYERS.filter((layer) => Math.abs(clock - shown[layer]) > FRAMES_ALLOWED);
    if ((correcting.length > 0 || !staysTogether(sample)) && this.ms < LEAD_IN_LIMIT_MS) {
      const frames = LAYERS.map((layer) => shown[layer]);
      const holding = LAYERS.filter((layer) => off.includes(layer) || correcting.includes(layer));
      const apart = LAYERS.filter((layer) => shown[layer] === Math.min(...frames) || shown[layer] === Math.max(...frames));
      this.waitedFor = holding.length > 0 ? holding : apart;
      return false;
    }
    this.late = off;
    this.waitedFor = this.waitedFor.filter((layer) => !off.includes(layer));
    this.stillCorrecting = correcting.length > 0;
    return true;
  }
}

/**
 * Which frame of a video is on the screen. A browser announces a frame up to a few
 * refreshes before it can be seen, together with the time at which it will be.
 */
export class FramesOnScreen {
  #current = -1;
  #coming: { frame: number; at: number }[] = [];

  announce(frame: number, at: number): void {
    this.#coming.push({ frame, at });
  }

  at(now: number): number {
    while (this.#coming.length > 0 && this.#coming[0]!.at <= now) this.#current = this.#coming.shift()!.frame;
    return this.#current;
  }
}

export type Markers = PerLayer<number | null>;

/** The widest gap between two layers in one picture, or null when a layer could not be read. */
export function spreadOf(markers: Markers): number | null {
  return LAYERS.some((layer) => markers[layer] === null) ? null : widestGap(markers as PerLayer<number>);
}

/** Screen refreshes a second, from the times of refreshes on a quiet page. Late ones are left out. */
export function refreshRate(times: number[]): number {
  const waits = times.slice(1).map((time, index) => time - times[index]!).sort((a, b) => a - b);
  const usual = waits[Math.floor(waits.length / 2)];
  if (!usual) return 0;
  const normal = waits.filter((wait) => Math.abs(wait - usual) < usual * 0.1);
  return Math.round((10_000 * normal.length) / normal.reduce((sum, wait) => sum + wait, 0)) / 10;
}

export type RunKind = "live" | "swapped";
export type DrawnRun = Pick<Measured, "drawnHz" | "samples" | "samplesExpected"> & { run: RunKind };

/** The pictures taken while a run was played again, and how many of them prove nothing. */
export interface TakenPictures {
  run: RunKind;
  taken: number;
  /** Fewer than this are too few. */
  wanted: number;
  unusable: number;
}

export const RUN_WORDS: Record<RunKind, string> = { live: "live graphics", swapped: "rendered graphics" };

/** Everything that can make a run worthless, whatever its numbers. */
export interface Trouble {
  hidden: boolean;
  minimised: boolean;
  resized: boolean;
  stoppedDrawing: boolean;
  lostSound: boolean;
  noSoundOutput: boolean;
  /** Why the sound did not start. */
  soundNeverStarted: string | null;
  /** Why the app could not check the clicks, through no fault of the computer's sound. */
  clickCheckFailed: string | null;
  refreshHz: number;
  /** How often the window was drawn in each run that was measured. */
  drawn: DrawnRun[];
  pictures: TakenPictures[];
  smallMarkers: boolean;
  /** Why the window could not be photographed. */
  noPictures: string | null;
  /** Paused pictures in which no layer at all could be read, so the picture itself is at fault. */
  unreadablePictures: number;
  brokeOff: string | null;
}

export const NO_TROUBLE: Trouble = {
  hidden: false,
  minimised: false,
  resized: false,
  stoppedDrawing: false,
  lostSound: false,
  noSoundOutput: false,
  soundNeverStarted: null,
  clickCheckFailed: null,
  refreshHz: 0,
  drawn: [],
  pictures: [],
  smallMarkers: false,
  noPictures: null,
  unreadablePictures: 0,
  brokeOff: null,
};

/** Why a run does not count, and what to do about it. */
export interface Reason {
  reason: string;
  advice: string;
}

const LEAVE_ALONE = "Run it again and leave the window alone until the result appears.";
const LARGEST_WINDOW = "Make the window as large as the screen, then run it again.";
const SAME_AGAIN = "Run it again. If it says the same, send this result.";
const OWN_SPEAKERS = "Use the PC's own speakers or wired headphones instead of Bluetooth, close other programs that play sound, and run it again.";
export const ADVICE_FOR_BUSY_PC = "Close other programs, plug in a laptop's charger, wait a minute after starting the PC, and run it again.";

function tooSeldomDrawn({ run, drawnHz, samples, samplesExpected }: DrawnRun): Reason[] {
  const found =
    drawnHz < SLOWEST_REFRESH_HZ
      ? `the window was drawn only ${drawnHz} times a second, and the test needs at least ${SLOWEST_REFRESH_HZ}`
      : samples < samplesExpected * SAMPLES_WANTED
        ? `only ${samples} of about ${samplesExpected} screen refreshes were measured`
        : null;
  if (found === null) return [];
  return [{ reason: `With ${RUN_WORDS[run]}, ${found}. A computer that is too busy to draw can cause this.`, advice: ADVICE_FOR_BUSY_PC }];
}

function tooFewOfUse({ run, taken, wanted, unusable }: TakenPictures): Reason[] {
  if (taken < wanted) {
    return [{ reason: `With ${RUN_WORDS[run]}, too few pictures of the window could be taken while it was playing.`, advice: ADVICE_FOR_BUSY_PC }];
  }
  if (unusable <= taken / 2) return [];
  const why = "taking them slowed the playing, or a frame number could not be read";
  return [{ reason: `With ${RUN_WORDS[run]}, ${unusable} of the ${taken} pictures of the replay prove nothing: ${why}.`, advice: ADVICE_FOR_BUSY_PC }];
}

export function invalidReasons(trouble: Trouble): Reason[] {
  const { refreshHz } = trouble;
  const checks: [boolean, reason: string, advice: string][] = [
    [trouble.brokeOff !== null, `The test could not finish. ${trouble.brokeOff}`, SAME_AGAIN],
    [trouble.minimised, "The window was minimised during the test.", LEAVE_ALONE],
    [trouble.hidden, "The window was hidden or covered during the test.", `${LEAVE_ALONE} The screen must stay on.`],
    [trouble.resized, "The window changed size during the test.", LEAVE_ALONE],
    [trouble.stoppedDrawing, "The window stopped being drawn for more than a second during the test.", `${LEAVE_ALONE} The screen must stay on.`],
    [
      trouble.noSoundOutput,
      "This computer has no sound output, so the test ran on the system timer and cannot judge sound.",
      "Connect speakers or headphones and run it again.",
    ],
    [
      trouble.soundNeverStarted !== null,
      `The sound did not start, so the test ran on the system timer and cannot judge sound. ${trouble.soundNeverStarted}`,
      OWN_SPEAKERS,
    ],
    [
      trouble.clickCheckFailed !== null,
      `The app's own click check does not work here, so the test cannot judge sound. ${trouble.clickCheckFailed}`,
      "This is a fault in the app and not in the computer's sound. Please send this result.",
    ],
    [trouble.lostSound, "The sound stopped or skipped during the test.", OWN_SPEAKERS],
    [refreshHz === 0 && trouble.brokeOff === null, "The screen's refresh rate could not be measured.", `${LEAVE_ALONE} The screen must stay on.`],
    [
      refreshHz > 0 && refreshHz < SLOWEST_REFRESH_HZ,
      `The screen refreshes ${refreshHz} times a second. The test needs at least ${SLOWEST_REFRESH_HZ}.`,
      "In Windows' settings, under System, Display, Advanced display, choose 60 Hz or more. Plug in a laptop's charger. Then run it again.",
    ],
    [trouble.smallMarkers, "The picture was too small for the frame numbers in it to be read. A larger window is needed.", LARGEST_WINDOW],
    [trouble.noPictures !== null, `The window could not be photographed: ${trouble.noPictures}`, SAME_AGAIN],
    [trouble.unreadablePictures > 0, `No frame number could be read in ${trouble.unreadablePictures} of the pictures of the window.`, SAME_AGAIN],
  ];
  return [
    ...checks.filter(([found]) => found).map(([, reason, advice]) => ({ reason, advice })),
    ...trouble.drawn.flatMap(tooSeldomDrawn),
    ...trouble.pictures.flatMap(tooFewOfUse),
  ];
}

/** Notes in `trouble` whatever happens to the window from now on. Returns how to stop watching. */
export function watchWindow(trouble: Trouble): () => void {
  const watching = new AbortController();
  const { signal } = watching;
  const size = () => `${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio}`;
  const startSize = size();
  const look = () => {
    if (document.visibilityState !== "visible") trouble.hidden = true;
    if (size() !== startSize) trouble.resized = true;
  };
  look();
  document.addEventListener("visibilitychange", look, { signal });
  window.addEventListener("resize", look, { signal });
  // The app sends this itself: WebView2 does not tell a page that its window was minimised.
  window.addEventListener("sync-test-minimised", () => (trouble.minimised = true), { signal });

  // Refreshes that stop while the page itself carries on mean that nobody is drawing the window.
  // A page that is merely too busy stops both, and that is a result, not a reason to discard one.
  let lastRefresh = performance.now();
  let ticksWithoutRefresh = 0;
  const onRefresh = () => {
    lastRefresh = performance.now();
    ticksWithoutRefresh = 0;
    if (!signal.aborted) requestAnimationFrame(onRefresh);
  };
  requestAnimationFrame(onRefresh);
  const ticking = setInterval(() => {
    ticksWithoutRefresh++;
    if (ticksWithoutRefresh >= 3 && performance.now() - lastRefresh > 1000) trouble.stoppedDrawing = true;
    look();
  }, 200);
  signal.addEventListener("abort", () => clearInterval(ticking));
  return () => watching.abort();
}
