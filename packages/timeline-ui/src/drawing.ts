// The small pictures and the waves on clips. Only what is in view is worked out and drawn.
import type { Clip, FrameRate, Strip } from "./types.ts";

export interface Tile {
  /** From the clip's left edge, in pixels. */
  x: number;
  picture: number;
  sourceX: number;
  sourceY: number;
}

const sourceFrame = ({ trimStart, speedPercent }: Clip, frame: number) =>
  trimStart + Math.floor((frame * speedPercent) / 100);

/** Which picture of a strip goes where on a clip, between two places on it. */
export function stripTiles(
  clip: Clip,
  strip: Strip,
  { columns, count }: { columns: number; count: number },
  pixelsPerFrame: number,
  height: number,
  from: number,
  to: number,
): Tile[] {
  const width = (strip.width * height) / strip.height;
  const tiles: Tile[] = [];
  for (let n = Math.max(0, Math.floor(from / width)); n * width < to; n++) {
    const frame = sourceFrame(clip, Math.floor((n * width) / pixelsPerFrame));
    const picture = Math.min(count - 1, Math.floor(frame / strip.everyFrames));
    tiles.push({
      x: n * width,
      picture,
      sourceX: (picture % columns) * strip.width,
      sourceY: Math.floor(picture / columns) * strip.height,
    });
  }
  return tiles;
}

/** The heights of a wave's bars, from 0 to 1, between two places on a clip. */
export function waveBars(
  { trimStart, speedPercent }: Clip,
  { num, den }: FrameRate,
  peaks: Uint8Array,
  pixelsPerFrame: number,
  barWidth: number,
  from: number,
  to: number,
): number[] {
  // Hundredths of a second of the sound at a place on the clip.
  const at = (x: number) =>
    ((trimStart + ((x / pixelsPerFrame) * speedPercent) / 100) * 100 * den) / num;
  const bars: number[] = [];
  for (let n = Math.floor(from / barWidth); n * barWidth < to; n++) {
    // Rounded a little, because decimals are not exact.
    const first = Math.floor(at(n * barWidth) + 1e-6);
    const end = Math.max(first + 1, Math.floor(at((n + 1) * barWidth) + 1e-6));
    let loudest = 0;
    for (let i = first; i < end; i++) loudest = Math.max(loudest, peaks[i] ?? 0);
    bars.push(loudest / 255);
  }
  return bars;
}

// ---- Fetching ----

const KEPT = 200;

/** Fetches each address once. One that failed is tried again the next time. */
function once<T>(fetchIt: (url: string) => Promise<T>): (url: string) => Promise<T> {
  const known = new Map<string, Promise<T>>();
  return (url) => {
    const before = known.get(url);
    if (before) return before;
    const answer = fetchIt(url);
    known.set(url, answer);
    answer.catch(() => known.delete(url));
    const [oldest] = known.keys();
    if (known.size > KEPT && oldest !== undefined) known.delete(oldest);
    return answer;
  };
}

export const loadPicture = once(async (url) => {
  const picture = new Image();
  picture.src = url;
  await picture.decode();
  return picture;
});

export const loadPeaks = once(async (url) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`The waves could not be read: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
});
