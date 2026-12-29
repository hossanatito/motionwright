import { expect, test } from "vitest";
import { stripTiles, waveBars } from "./drawing.ts";
import type { Clip } from "./types.ts";

const RATE = { num: 30, den: 1 };
const clip = (more: Partial<Clip> = {}) =>
  ({ start: 0, length: 300, trimStart: 0, speedPercent: 100, ...more }) as Clip;
const strip = { url: "strip.jpg", everyFrames: 60, width: 200, height: 100 };

test("fills a clip with pictures, each the nearest earlier one", () => {
  // Five pictures in rows of four; each is 100 pixels wide on the clip, which is 2 pixels a frame.
  const tiles = stripTiles(clip(), strip, { columns: 4, count: 5 }, 2, 50, 0, 600);
  expect(tiles.map(({ x, picture }) => [x, picture])).toEqual([
    ...[
      [0, 0],
      [100, 0],
      [200, 1],
      [300, 2],
      [400, 3],
      [500, 4],
    ],
  ]);
  expect(tiles[5]).toEqual({ x: 500, picture: 4, sourceX: 0, sourceY: 100 });
});

test("takes trimming and speed into account, and never a picture past the last", () => {
  const plan = { columns: 4, count: 5 };
  const fast = stripTiles(clip({ trimStart: 60, speedPercent: 200 }), strip, plan, 2, 50, 0, 600);
  expect(fast.map(({ picture }) => picture)).toEqual([1, 2, 4, 4, 4, 4]);
});

test("draws only the part in view", () => {
  const tiles = stripTiles(clip(), strip, { columns: 4, count: 5 }, 2, 50, 250, 420);
  expect(tiles.map(({ x }) => x)).toEqual([200, 300, 400]);
});

test("a bar of a wave is as high as the loudest moment it stands for", () => {
  // Two seconds: silence, then full, but for one loud moment at 0.55 s.
  const peaks = new Uint8Array(200).fill(255, 100);
  peaks[55] = 128;
  const bars = waveBars(clip({ length: 60 }), RATE, peaks, 1, 6, 0, 60);
  expect(bars.map((height) => Math.round(height * 100))).toEqual([
    0,
    0,
    50,
    0,
    0,
    ...Array(5).fill(100),
  ]);
  // At 200% a bar covers twice as much, and past the end of the sound there is silence.
  const fast = waveBars(clip({ length: 60, speedPercent: 200 }), RATE, peaks, 1, 6, 0, 60);
  expect(fast.slice(0, 5).map((height) => height > 0)).toEqual([false, true, true, true, true]);
  expect(fast.slice(5)).toEqual([0, 0, 0, 0, 0]);
});

test("starts the bars at the same places however far the timeline is scrolled", () => {
  const peaks = Uint8Array.from({ length: 1000 }, (_, n) => n % 256);
  const all = waveBars(clip(), RATE, peaks, 2, 3, 0, 600);
  const part = waveBars(clip(), RATE, peaks, 2, 3, 300, 450);
  expect(part).toEqual(all.slice(100, 150));
});
