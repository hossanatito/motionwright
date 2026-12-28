// Keeps the numbers of a run, and notices whatever makes a run worthless.

export const LAYERS = ["footage", "hyperframes", "remotion"] as const;
export type LayerName = (typeof LAYERS)[number];
export type PerLayer<T> = Record<LayerName, T>;

/** Moments off by more than this many frames are counted, and fail a run. */
export const FRAMES_ALLOWED = 1;
const OFF_MOMENTS_KEPT = 40;
const SLOWEST_SCREEN_HZ = 50;

/** One screen refresh: the clock's frame, and the frame each layer last said it was showing. */
export interface Sample {
  at: number;
  clock: number;
  shown: PerLayer<number>;
}

export type OffMoment = PerLayer<number> & { clock: number; sinceLastRefreshMs: number };

export interface Measured {
  samples: number;
  worstGapFrames: PerLayer<number>;
  samplesOverOneFrame: number;
  /** Different frames shown by the layer that showed fewest, of those the run covered. */
  framesShown: number;
  framesExpected: number;
  /** The first moments that were more than a frame off, for finding out why. */
  offMoments: OffMoment[];
}

const perLayer = <T>(value: (layer: LayerName) => T): PerLayer<T> => ({
  footage: value("footage"),
  hyperframes: value("hyperframes"),
  remotion: value("remotion"),
});

export class Measurement {
  readonly #from: number;
  readonly #to: number;
  readonly #worst = perLayer(() => 0);
  readonly #seen = perLayer(() => new Set<number>());
  readonly #off: OffMoment[] = [];
  #samples = 0;
  #over = 0;
  #lastAt: number | null = null;

  /** Covers frames `from` up to, not including, `to`. */
  constructor(from: number, to: number) {
    this.#from = from;
    this.#to = to;
  }

  add({ at, clock, shown }: Sample): void {
    this.#samples++;
    let widest = 0;
    for (const layer of LAYERS) {
      const gap = Math.abs(clock - shown[layer]);
      widest = Math.max(widest, gap);
      this.#worst[layer] = Math.max(this.#worst[layer], gap);
      if (shown[layer] >= this.#from && shown[layer] < this.#to) this.#seen[layer].add(shown[layer]);
    }
    if (widest > FRAMES_ALLOWED) {
      this.#over++;
      if (this.#off.length < OFF_MOMENTS_KEPT) {
        this.#off.push({ clock, ...shown, sinceLastRefreshMs: Math.round(at - (this.#lastAt ?? at)) });
      }
    }
    this.#lastAt = at;
  }

  result(): Measured {
    return {
      samples: this.#samples,
      worstGapFrames: { ...this.#worst },
      samplesOverOneFrame: this.#over,
      framesShown: Math.min(...LAYERS.map((layer) => this.#seen[layer].size)),
      framesExpected: this.#to - this.#from,
      offMoments: [...this.#off],
    };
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
  const frames = LAYERS.map((layer) => markers[layer]);
  return frames.includes(null) ? null : Math.max(...(frames as number[])) - Math.min(...(frames as number[]));
}

/** Screen refreshes a second, from the times of refreshes on a quiet page. Late ones are left out. */
export function refreshRate(times: number[]): number {
  const waits = times.slice(1).map((time, index) => time - times[index]!).sort((a, b) => a - b);
  const usual = waits[Math.floor(waits.length / 2)];
  if (!usual) return 0;
  const normal = waits.filter((wait) => Math.abs(wait - usual) < usual * 0.1);
  return Math.round((10_000 * normal.length) / normal.reduce((sum, wait) => sum + wait, 0)) / 10;
}

/** Everything that can make a run worthless, whatever its numbers. */
export interface Trouble {
  hidden: boolean;
  minimised: boolean;
  resized: boolean;
  stoppedDrawing: boolean;
  lostSound: boolean;
  noSoundOutput: boolean;
  soundNeverStarted: boolean;
  refreshHz: number;
  smallMarkers: boolean;
  /** Why the window could not be photographed. */
  noPictures: string | null;
  /** Pictures in which no layer at all could be read, so the picture itself is at fault. */
  unreadablePictures: number;
  tooFewPictures: boolean;
  brokeOff: string | null;
}

export const NO_TROUBLE: Trouble = {
  hidden: false,
  minimised: false,
  resized: false,
  stoppedDrawing: false,
  lostSound: false,
  noSoundOutput: false,
  soundNeverStarted: false,
  refreshHz: 0,
  smallMarkers: false,
  noPictures: null,
  unreadablePictures: 0,
  tooFewPictures: false,
  brokeOff: null,
};

export function invalidReasons(trouble: Trouble): string[] {
  const { refreshHz } = trouble;
  const checks: [boolean, string][] = [
    [trouble.brokeOff !== null, `The test could not finish. ${trouble.brokeOff}`],
    [trouble.minimised, "The window was minimised during the test."],
    [trouble.hidden, "The window was hidden or covered during the test."],
    [trouble.resized, "The window changed size during the test."],
    [trouble.stoppedDrawing, "The window stopped being drawn for more than a second during the test."],
    [trouble.noSoundOutput, "This computer has no sound output, so the test ran on the system timer and cannot judge sound."],
    [trouble.soundNeverStarted, "The sound did not start, so the test ran on the system timer and cannot judge sound."],
    [trouble.lostSound, "The sound stopped or skipped during the test."],
    [refreshHz === 0 && trouble.brokeOff === null, "The screen's refresh rate could not be measured."],
    [refreshHz > 0 && refreshHz < SLOWEST_SCREEN_HZ, `The screen refreshes ${refreshHz} times a second. The test needs at least ${SLOWEST_SCREEN_HZ}.`],
    [trouble.smallMarkers, "The picture was too small for the frame numbers in it to be read. A larger window is needed."],
    [trouble.noPictures !== null, `The window could not be photographed: ${trouble.noPictures}`],
    [trouble.unreadablePictures > 0, `No frame number could be read in ${trouble.unreadablePictures} of the pictures of the window.`],
    [trouble.tooFewPictures, "Too few pictures of the window could be taken while it was playing."],
  ];
  return checks.filter(([found]) => found).map(([, reason]) => reason);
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
