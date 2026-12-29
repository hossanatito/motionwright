import { describe, expect, it } from "vitest";

import { markerSquares } from "../../graphics/shared/marker.js";
import { type Picture, differentShare, placeInPicture, readMarkers, shrink, tooSmallToRead } from "./compare.ts";

function picture(width: number, height: number, colour: (x: number, y: number) => number[]): Picture {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set([...colour(x, y), 255], (y * width + x) * 4);
  return { width, height, data };
}
const whole = ({ width, height }: Picture) => ({ x: 0, y: 0, width, height });
const grey = () => [120, 120, 120];

describe("shrink", () => {
  it("averages each block of pixels", () => {
    const small = shrink(picture(8, 4, (x) => (x < 2 ? [0, 0, 0] : [200, 100, 40])), { x: 0, y: 0, width: 8, height: 4 }, 2, 1);
    expect([...small.data]).toEqual([100, 50, 20, 255, 200, 100, 40, 255]);
  });

  it("weighs pixels that are only partly inside", () => {
    const small = shrink(picture(3, 1, (x) => [x * 100, 0, 0]), { x: 0, y: 0, width: 3, height: 1 }, 2, 1);
    expect(small.data[0]).toBeCloseTo(33, 0); // (0 + 0.5 × 100) / 1.5
    expect(small.data[4]).toBeCloseTo(167, 0); // (0.5 × 100 + 200) / 1.5
  });

  it("takes only the asked part", () => {
    const small = shrink(picture(10, 10, (x, y) => (x >= 4 && x < 8 && y >= 2 && y < 6 ? [255, 0, 0] : [0, 0, 255])), { x: 4, y: 2, width: 4, height: 4 }, 1, 1);
    expect([...small.data]).toEqual([255, 0, 0, 255]);
  });
});

describe("differentShare", () => {
  const plain = picture(400, 200, grey);

  it("is 0 for the same picture", () => {
    expect(differentShare(plain, whole(plain), plain)).toBe(0);
  });

  it("counts a pixel only when a channel is more than 48 off", () => {
    const by = (amount: number) => picture(400, 200, () => [120, 120, 120 + amount]);
    expect(differentShare(by(48), whole(plain), plain)).toBe(0);
    expect(differentShare(by(49), whole(plain), plain)).toBe(1);
  });

  it("is the share of the shrunk picture that differs", () => {
    const patched = picture(400, 200, (x, y) => (x < 40 && y < 40 ? [255, 255, 255] : grey()));
    expect(differentShare(patched, whole(plain), plain)).toBeCloseTo(0.02);
  });

  it("compares a picture shown at another size and place", () => {
    const pattern = (x: number, y: number) => [(x / 400) * 255, (y / 200) * 255, x < 200 ? 0 : 255];
    const shown = picture(700, 400, (x, y) => {
      const [left, top] = [(x + 0.5 - 50) / 1.5, (y + 0.5 - 20) / 1.5];
      return left >= 0 && left < 400 && top >= 0 && top < 200 ? pattern(left, top) : [9, 9, 9];
    });
    const expected = picture(400, 200, (x, y) => pattern(x + 0.5, y + 0.5));
    expect(differentShare(shown, { x: 50, y: 20, width: 600, height: 300 }, expected)).toBeLessThan(0.02);
    expect(differentShare(shown, { x: 80, y: 20, width: 600, height: 300 }, expected)).toBeGreaterThan(0.04);
  });
});

describe("placeInPicture", () => {
  const stage = { x: 10, y: 20, width: 800, height: 450 };
  const place = (width: number, height: number, scaling: number) =>
    placeInPicture({ width, height }, { width: 1000, height: 600, scaling }, stage);

  it("finds the stage in a picture with more pixels than the page counts", () => {
    expect(place(1500, 900, 1.5)).toEqual({ x: 15, y: 30, width: 1200, height: 675 });
  });

  it("allows for rounding, which grows with Windows scaling", () => {
    expect(() => place(1000, 602, 1)).not.toThrow();
    expect(() => place(1000, 603, 1)).toThrow(/does not match/);
    expect(() => place(2000, 1204, 2)).not.toThrow();
    expect(() => place(2000, 1205, 2)).toThrow(/does not match/);
  });
});

describe("markers in a picture of the window", () => {
  const MARKERS = {
    footage: { x: 96, y: 1008, width: 336, height: 24 },
    hyperframes: { x: 96, y: 72, width: 336, height: 24 },
    remotion: { x: 1488, y: 1008, width: 336, height: 24 },
  };
  const frames = { footage: 1799, hyperframes: 1365, remotion: 0 };

  /** The stage drawn at `scale`, with its top left corner at `left`, `top`. */
  function shown(scale: number, left: number, top: number, hide?: string) {
    return picture(Math.ceil(1920 * scale) + left * 2, Math.ceil(1080 * scale) + top * 2, (px, py) => {
      const [x, y] = [(px + 0.5 - left) / scale, (py + 0.5 - top) / scale];
      for (const [name, rect] of Object.entries(MARKERS)) {
        if (name === hide || x < rect.x || x >= rect.x + rect.width || y < rect.y || y >= rect.y + rect.height) continue;
        return markerSquares(frames[name as keyof typeof frames])[Math.floor((x - rect.x) / 24)] ? [255, 255, 255] : [0, 0, 0];
      }
      return [130, 90, 60];
    });
  }

  it.each([1, 0.9135, 0.6667, 0.4, 0.25])("reads all three at a scale of %d", (scale) => {
    const stage = { x: 7, y: 11, width: 1920 * scale, height: 1080 * scale };
    expect(readMarkers(shown(scale, 7, 11), stage, 1920, MARKERS)).toEqual(frames);
  });

  it("gives null for a layer that cannot be seen", () => {
    const stage = { x: 0, y: 0, width: 960, height: 540 };
    expect(readMarkers(shown(0.5, 0, 0, "remotion"), stage, 1920, MARKERS)).toEqual({ ...frames, remotion: null });
  });

  it("knows when squares are too small to trust", () => {
    expect(tooSmallToRead({ x: 0, y: 0, width: 480, height: 270 }, 1920)).toBe(false);
    expect(tooSmallToRead({ x: 0, y: 0, width: 479, height: 270 }, 1920)).toBe(true);
  });
});
