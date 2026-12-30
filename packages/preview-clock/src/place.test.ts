import { describe, expect, test } from "vitest";
import { placeIn } from "./place.ts";

const WIDE = { width: 1920, height: 1080 };
const TALL = { width: 1080, height: 1920 };
const SQUARE = { width: 1080, height: 1080 };

/** Where the picture's edges are on the screen, in pixels of the screen. */
function edges(
  area: { left: number; top: number; width: number; height: number },
  size: { width: number; height: number },
  scaling: number,
) {
  const { left, top, scale } = placeIn(area, size, scaling);
  const [x, y] = [area.left + left, area.top + top];
  return [x, y, x + size.width * scale, y + size.height * scale].map((edge) => edge * scaling);
}

/** Areas as the editor has them in windows of many sizes. */
const areas = Array.from({ length: 40 }, (_, i) => {
  const width = 300 + i * 41.37;
  return { left: 200 + i * 0.73, top: 69 + i * 0.31, width, height: (width * 9) / 16 };
});

describe("the picture lies on whole pixels of the screen", () => {
  test.each([1, 1.25, 1.5, 1.75, 2])("at a scaling of %d", (scaling) => {
    for (const size of [WIDE, TALL, SQUARE]) {
      const height = (width: number) => (width * size.height) / size.width;
      for (const { left, top, width } of areas) {
        const area = { left, top, width, height: height(width) };
        const [x = 0, y = 0, right = 0, bottom = 0] = edges(area, size, scaling);
        for (const edge of [x, y, right, bottom]) {
          expect(Math.abs(edge - Math.round(edge))).toBeLessThan(0.001);
        }
        // Inside its area, in the middle, and as large as whole pixels allow.
        const room = [left, top, left + width, top + area.height].map((edge) => edge * scaling);
        const free = [x - (room[0] ?? 0), y - (room[1] ?? 0)];
        free.push((room[2] ?? 0) - right, (room[3] ?? 0) - bottom);
        for (const side of free) expect(side).toBeGreaterThan(-0.05);
        for (const side of free) expect(side).toBeLessThan(10);
        expect(Math.abs((free[0] ?? 0) - (free[2] ?? 0))).toBeLessThan(3);
        expect(Math.abs((free[1] ?? 0) - (free[3] ?? 0))).toBeLessThan(3);
      }
    }
  });
});

test("fills an area that lies on whole pixels already", () => {
  const area = { left: 489, top: 69, width: 928, height: 522 };
  expect(placeIn(area, WIDE, 1)).toEqual({ left: 0, top: 0, scale: 928 / 1920 });
  // The browser counts in parts of a pixel, so the area can be a hair too small.
  const hair = { ...area, width: 927.984375, height: 521.984375 };
  expect(placeIn(hair, WIDE, 1).scale).toBe(928 / 1920);
});

test("the size of the Windows test's window becomes 928 × 522", () => {
  const area = { left: 483.71, top: 69, width: 938.5625, height: 527.9375 };
  const { scale } = placeIn(area, WIDE, 1);
  expect([1920 * scale, 1080 * scale]).toEqual([928, 522]);
});

test("a size without a small common part gives up the lower edge, not the picture", () => {
  const { left, scale } = placeIn(
    { left: 10.4, top: 20.4, width: 700, height: 400 },
    { width: 1366, height: 767 },
    1,
  );
  expect(1366 * scale).toBe(699);
  expect(10.4 + left).toBeCloseTo(11);
});

test("an area without room gives a picture that takes none", () => {
  expect(placeIn({ left: 0, top: 0, width: 0, height: 0 }, WIDE, 1).scale).toBe(0);
  expect(placeIn({ left: 0, top: 0, width: 9, height: 5 }, WIDE, 1).scale).toBeGreaterThan(0);
});
