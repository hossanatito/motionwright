// @vitest-environment node
import { expect, test } from "vitest";
import { clipName, LENGTH, numberAt, SETTINGS, timecode } from "./film.ts";
import { BITS, HEIGHT, patchesOf, phoneMoments, STRIPS, WIDTH } from "./material.ts";
import {
  DIFFERENT_SHARE_ALLOWED,
  differentShare,
  lightShare,
  type Picture,
  placeInPicture,
  type Rect,
  readNumber,
  shareOf,
  sharpness,
  shrink,
} from "./pictures.ts";
import { beginnings, heightsOf } from "./sounds.ts";

const GREY = [100, 110, 120];

/** A grey picture with some coloured boxes. */
function draw(width: number, height: number, ...boxes: [Rect, number[]][]): Picture {
  const data = new Uint8Array(width * height * 4).fill(255);
  const paint = ({ x, y, width: wide, height: tall }: Rect, colour: number[]) => {
    for (let row = y; row < y + tall; row++) {
      for (let column = x; column < x + wide; column++) {
        data.set(colour, (row * width + column) * 4);
      }
    }
  };
  paint({ x: 0, y: 0, width, height }, GREY);
  for (const [place, colour] of boxes) paint(place, colour);
  return { width, height, data };
}

const small = (...boxes: [Rect, number[]][]) => draw(WIDTH / 4, HEIGHT / 4, ...boxes);

test("two pictures match until more than one pixel in a hundred is another colour", () => {
  const plain = small();
  const box = (height: number): Rect => ({ x: 40, y: 20, width: 96, height });
  const white = [255, 255, 255];
  expect(differentShare(plain, plain)).toBe(0);
  // 13 rows of 96 are just under a hundredth of 480 × 270, and 14 are just over.
  expect(differentShare(plain, small([box(13), white]))).toBeLessThan(DIFFERENT_SHARE_ALLOWED);
  expect(differentShare(plain, small([box(14), white]))).toBeGreaterThan(DIFFERENT_SHARE_ALLOWED);
});

test("a colour counts as another one from 49 levels on, in any of its three parts", () => {
  const all: Rect = { x: 0, y: 0, width: WIDTH / 4, height: HEIGHT / 4 };
  for (const part of [0, 1, 2]) {
    const by = (levels: number) =>
      small([all, GREY.map((level, n) => level + (n === part ? levels : 0))]);
    expect(differentShare(small(), by(48))).toBe(0);
    expect(differentShare(small(), by(49))).toBe(1);
  }
});

test("the stage is found in a picture of the window at any scaling", () => {
  const stage = { x: 100, y: 40, width: 480, height: 270 };
  const red = [200, 0, 0];
  for (const scaling of [1, 1.25, 1.5]) {
    const window = { width: 800, height: 400, scaling };
    const onScreen = {
      ...{ x: stage.x * scaling, y: stage.y * scaling },
      ...{ width: stage.width * scaling, height: stage.height * scaling },
    };
    const left = { ...onScreen, width: onScreen.width / 2, height: Math.floor(onScreen.height) };
    const picture = draw(800 * scaling, 400 * scaling, [left, red]);
    const place = placeInPicture(picture, window, stage);
    expect(place).toEqual(onScreen);
    const seen = shrink(picture, place);
    const half = { x: 0, y: 0, width: WIDTH / 2, height: HEIGHT };
    expect(shareOf(seen, half, 0xc80000)).toBeGreaterThan(0.99);
    expect(shareOf(seen, { ...half, x: WIDTH / 2 }, 0xc80000)).toBe(0);
  }
  const other = () =>
    placeInPicture(draw(800, 500), { width: 800, height: 400, scaling: 1 }, stage);
  expect(other).toThrow("is not one of a window of");
});

test("the stage is found to the pixel where the page's own size is rounded", () => {
  // 2560 pixels at 150% are 1706.67 of the page, which it gives as 1707.
  const window = { width: 1707, height: 927, scaling: 1.5 };
  const stage = { x: 426, y: 71, width: 832, height: 468 };
  expect(placeInPicture({ width: 2560, height: 1391 }, window, stage)).toEqual({
    ...{ x: 639, y: 106.5, width: 1248, height: 702 },
  });
});

test("the number in the footage is read, and nothing where there is none", () => {
  const { x, y, square } = STRIPS.hdr;
  const place = (n: number): Rect => ({ x: x + n * square, y, width: square, height: square });
  const strip = (number: number): [Rect, number[]][] => [
    [{ ...place(0), width: square * (BITS + 2) }, [0, 0, 0]],
    [place(0), [215, 215, 215]],
    ...Array.from({ length: BITS }, (_, bit) => bit)
      .filter((bit) => (number >> (BITS - 1 - bit)) & 1)
      .map((bit): [Rect, number[]] => [place(bit + 1), [215, 215, 215]]),
  ];
  for (const number of [0, 1, 90, 1190, 2 ** BITS - 1]) {
    expect(readNumber(draw(WIDTH, HEIGHT, ...strip(number)), STRIPS.hdr)).toBe(number);
  }
  expect(readNumber(draw(WIDTH, HEIGHT), STRIPS.hdr)).toBeUndefined();
});

test("lines of one pixel are sharp, and not those of a picture that was once half as large", () => {
  const lines = (light: number, dark: number, thick: number) => {
    const boxes = Array.from({ length: 40 / thick / 2 }, (_, n): [Rect, number[]] => [
      { x: 2 * n * thick, y: 0, width: thick, height: 20 },
      [light, light, light],
    ]);
    const all: [Rect, number[]] = [{ x: 0, y: 0, width: 40, height: 20 }, [dark, dark, dark]];
    return draw(40, 20, all, ...boxes);
  };
  expect(sharpness(lines(240, 0, 1))).toBeCloseTo(240);
  // With 1.8 pixels to a line, as in the phone's video, it is still a good part of that.
  expect(sharpness(lines(240, 0, 2))).toBeCloseTo(120);
  expect(sharpness(lines(120, 120, 1))).toBe(0);
  expect(sharpness(lines(125, 115, 1))).toBeCloseTo(10);
});

test("each patch lies in its own colour, also where the footage is small", () => {
  for (const strip of Object.values(STRIPS)) {
    const small = strip.square / 8;
    const places = Object.values(patchesOf(strip));
    expect(places).toHaveLength(4);
    places.forEach(({ x, half }, n) => {
      expect(x - half).toBeGreaterThan(strip.x + n * 10 * small);
      expect(x + half).toBeLessThan(strip.x + (n + 1) * 10 * small);
    });
  }
});

test("how much of a picture is not black", () => {
  const all: Rect = { x: 0, y: 0, width: 100, height: 50 };
  const third: Rect = { ...all, height: 10 };
  expect(lightShare(draw(100, 50, [all, [20, 40, 20]], [third, [0, 0, 60]]))).toBe(0.2);
});

test("each frame of the film has the picture that the edits give it", () => {
  // The moments of the phone's video are counted 120 a second, and the project has 30 frames.
  expect(numberAt(0)).toBe(0);
  expect([numberAt(29), numberAt(89)].every((n) => phoneMoments.includes(n ?? -1))).toBe(true);
  // 120 frames in, at twice the speed. The phone took no picture from its fifth second on, for a
  // third of one, so that the last one before that is seen for some frames.
  expect([90, 104, 105, 109, 110].map(numberAt)).toEqual([480, 592, 596, 596, 640]);
  expect([164, 165, 239].map(numberAt)).toEqual([1070, undefined, undefined]);
  expect([240, 262, 359, 360].map(numberAt)).toEqual([0, 22, 119, undefined]);
  expect(Math.max(...SETTINGS.map(({ start, length }) => start + length))).toBe(LENGTH);
  expect(timecode(89)).toBe("0:02.29");
  expect(clipName("a.mp4", { start: 90, length: 75 }, "Footage")).toBe(
    "a.mp4, 0:03.00 to 0:05.15, Footage",
  );
});

test("a tone is heard from where it begins, as high as it is, and not the one beside it", () => {
  const sound = Float32Array.from({ length: 48_000 }, (_, n) => {
    const time = n / 48_000;
    const music = 0.15 * Math.sin(2 * Math.PI * 300 * time);
    const beep = time >= 0.5 && time < 0.54 ? 0.6 * Math.sin(2 * Math.PI * 1000 * time) : 0;
    return music + beep;
  });
  for (const height of heightsOf(sound, 300)) expect(height).toBeCloseTo(0.15, 3);
  expect(beginnings(heightsOf(sound, 1000), 0.15)).toEqual([0.5]);
});
