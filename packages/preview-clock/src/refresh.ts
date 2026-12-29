// How often the window is drawn, and how to keep that up.

const TIMES_KEPT = 60;
/** With this many refreshes a second or more, the computer keeps up. */
const ENOUGH_HZ = 30;
/** Each refresh counts for this much of the average, so it takes a second or two to change. */
const NEWEST_SHARE = 0.1;
const MOST_SLOWNESS = 10;

/** Measures how often the screen is refreshed. */
export class RefreshRate {
  hz = 60;
  /**
   * How much longer things take than on a computer that keeps up with the preview, from 1 on. All
   * limits of time are stretched by it, or a slow computer would be kept busy with rescues of what
   * is only late.
   */
  slowness = 1;
  #averageWait = 0;
  #waits: number[] = [];
  #last: number | undefined;

  /** Call it with the time of each refresh. */
  saw(at: number): void {
    const wait = this.#last === undefined ? 0 : at - this.#last;
    this.#last = at;
    this.#averageWait += (Math.min(wait, 1000) - this.#averageWait) * NEWEST_SHARE;
    const slowness = (this.#averageWait * ENOUGH_HZ) / 1000;
    this.slowness = Math.min(MOST_SLOWNESS, Math.max(1, slowness));
    // A longer wait is a pause of the page, and not a slow screen.
    if (wait <= 0 || wait > 50) return;
    this.#waits.push(wait);
    if (this.#waits.length < TIMES_KEPT) return;
    const sorted = this.#waits.sort((a, b) => a - b);
    // Refreshes that were missed only make waits longer, so the shorter ones tell the rate.
    this.hz = 1000 / (sorted[Math.floor(TIMES_KEPT / 4)] ?? 16.7);
    this.#waits = [];
  }
}

/**
 * Chrome draws a window that shows two or more videos of the same frame rate only as often as
 * those videos change: 30 times a second, on any screen. Graphics and fades would then move only
 * half as smoothly, and all would be judged only once a frame. A tiny video of another rate
 * prevents that. Answers with what ends it.
 */
export function keepFullRefresh(place: HTMLElement): () => void {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 16;
  const context = canvas.getContext("2d");
  if (!context || !canvas.captureStream) return () => {};
  const video = document.createElement("video");
  video.muted = true;
  video.style.cssText = "position:absolute;left:0;top:0;width:1px;height:1px;opacity:0.01";
  video.srcObject = canvas.captureStream();
  place.append(video);
  let isLight = false;
  let next = 0;
  const draw = () => {
    isLight = !isLight;
    context.fillStyle = isLight ? "#262626" : "#252525";
    context.fillRect(0, 0, 16, 16);
    next = requestAnimationFrame(draw);
  };
  draw();
  video.play().catch(() => {});
  return () => {
    cancelAnimationFrame(next);
    video.srcObject = null;
    video.remove();
  };
}
