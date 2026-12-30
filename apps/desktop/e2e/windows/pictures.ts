// Reads pictures of the window and of the exported video, and compares them.
import { spawn, spawnSync } from "node:child_process";
import { BITS, HEIGHT, WIDTH } from "./material.ts";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Picture {
  width: number;
  height: number;
  /** Four bytes a pixel. */
  data: Uint8Array;
}

/** Where a picture's number stands in the video, with the size of one square. */
export interface Strip {
  x: number;
  y: number;
  square: number;
}

// ---- Whether two pictures match ----
// This is the rule of the sync test (spikes/sync-test/app/src/compare.ts and report.ts): both are
// made four times smaller, and at most one pixel in a hundred may differ by more than 48 levels.

const SHRINK = 4;
const LEVELS = 48;
export const DIFFERENT_SHARE_ALLOWED = 0.01;

/** Pixels by which the two sides may be rounded apart, at 100% scaling. */
const ROUNDING = 2;

/**
 * Where the stage is in a picture of the window. The picture counts the screen's pixels, and the page
 * counts its own, which Windows' scaling makes larger.
 */
export function placeInPicture(
  picture: { width: number; height: number },
  window: { width: number; height: number; scaling: number },
  stage: Rect,
): Rect {
  // Not from the width, because the page gives its own in whole pixels.
  const { scaling: scale } = window;
  const isRight = (one: number, other: number) =>
    Math.abs(one - other * scale) <= ROUNDING * Math.max(1, scale);
  if (!isRight(picture.width, window.width) || !isRight(picture.height, window.height)) {
    throw new Error(
      `A picture of ${picture.width}×${picture.height} is not one of a window of ` +
        `${window.width}×${window.height}.`,
    );
  }
  const { x, y, width, height } = stage;
  return { x: x * scale, y: y * scale, width: width * scale, height: height * scale };
}

/** A part of a picture at a quarter of the video's size, by the average of what each pixel covers. */
export function shrink(
  picture: Picture,
  from: Rect = { x: 0, y: 0, width: picture.width, height: picture.height },
): Picture {
  const [width, height] = [WIDTH / SHRINK, HEIGHT / SHRINK];
  const columns = coverage(from.x, from.width / width, width, picture.width);
  const rows = coverage(from.y, from.height / height, height, picture.height);
  const data = new Uint8Array(width * height * 4);
  let to = 0;
  for (const row of rows) {
    for (const column of columns) {
      let [red, green, blue, total] = [0, 0, 0, 0];
      for (const [y, tall] of row) {
        for (const [x, wide] of column) {
          const weight = tall * wide;
          const at = (y * picture.width + x) * 4;
          red += (picture.data[at] ?? 0) * weight;
          green += (picture.data[at + 1] ?? 0) * weight;
          blue += (picture.data[at + 2] ?? 0) * weight;
          total += weight;
        }
      }
      data[to] = Math.round(red / total);
      data[to + 1] = Math.round(green / total);
      data[to + 2] = Math.round(blue / total);
      data[to + 3] = 255;
      to += 4;
    }
  }
  return { width, height, data };
}

/** For each new pixel along one side, the old pixels it covers and how much of each. */
function coverage(start: number, step: number, count: number, limit: number): [number, number][][] {
  return Array.from({ length: count }, (_, index) => {
    const from = start + index * step;
    const to = from + step;
    const covered: [number, number][] = [];
    for (let at = Math.floor(from); at < to; at++) {
      const weight = Math.min(at + 1, to) - Math.max(at, from);
      if (weight > 1e-6) covered.push([Math.min(Math.max(at, 0), limit - 1), weight]);
    }
    return covered;
  });
}

/** How much of two pictures that were shrunk does not look the same. */
export function differentShare(one: Picture, other: Picture): number {
  let different = 0;
  for (let at = 0; at < one.data.length; at += 4) {
    const isDifferent = [at, at + 1, at + 2].some(
      (level) => Math.abs((one.data[level] ?? 0) - (other.data[level] ?? 0)) > LEVELS,
    );
    if (isDifferent) different++;
  }
  return different / (one.data.length / 4);
}

// ---- What is seen in a picture of the whole video, at any size ----

/** The average colour around a place in the video, which `half` pixels to each side belong to. */
export function colourAt(picture: Picture, x: number, y: number, half: number): number[] {
  const scale = picture.width / WIDTH;
  const sum = [0, 0, 0];
  let count = 0;
  const edges = (middle: number) => [
    Math.round((middle - half) * scale),
    Math.max(Math.round((middle + half) * scale), Math.round((middle - half) * scale) + 1),
  ];
  const [[left = 0, right = 0], [top = 0, bottom = 0]] = [edges(x), edges(y)];
  for (let row = top; row < bottom; row++) {
    for (let column = left; column < right; column++) {
      const at = (row * picture.width + column) * 4;
      sum.forEach((_, n) => {
        sum[n] = (sum[n] ?? 0) + (picture.data[at + n] ?? 0);
      });
      count++;
    }
  }
  return sum.map((level) => level / count);
}

const lightness = ([red = 0, green = 0, blue = 0]: number[]) => (red + green + blue) / 3;

/** The number that a picture of the footage carries. Nothing, if there is no strip in the place. */
export function readNumber(picture: Picture, { x, y, square }: Strip): number | undefined {
  const squares = Array.from({ length: BITS + 2 }, (_, n) =>
    lightness(colourAt(picture, x + (n + 0.5) * square, y + square / 2, square / 5)),
  );
  const [white = 0, black = 0] = [squares[0], squares.at(-1)];
  if (white - black < 40) return undefined;
  const isWhite = (light: number) => light > (white + black) / 2;
  return squares.slice(1, -1).reduce((number, light) => number * 2 + Number(isWhite(light)), 0);
}

/** How much of a picture is not black. */
export function lightShare({ data }: Picture): number {
  let count = 0;
  for (let at = 0; at < data.length; at += 4) {
    if (Math.max(data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0) > LEVELS) count++;
  }
  return count / (data.length / 4);
}

/**
 * How far each pixel is from the middle of the two beside it, or above and below it, on average.
 * Only lines of one pixel, or little more, make this large. In a picture that was once smaller
 * they have run together.
 */
export function sharpness({ width, height, data }: Picture): number {
  const light = (x: number, y: number) => {
    const at = (y * width + x) * 4;
    return ((data[at] ?? 0) + (data[at + 1] ?? 0) + (data[at + 2] ?? 0)) / 3;
  };
  let [across, down, count] = [0, 0, 0];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const here = light(x, y);
      across += Math.abs(here - (light(x - 1, y) + light(x + 1, y)) / 2);
      down += Math.abs(here - (light(x, y - 1) + light(x, y + 1)) / 2);
      count++;
    }
  }
  return Math.max(across, down) / count;
}

/** How much of a part of the video has a colour, within a few levels. */
export function shareOf(picture: Picture, part: Rect, rgb: number, levels = 12): number {
  const scale = picture.width / WIDTH;
  const wanted = [rgb >> 16, (rgb >> 8) & 255, rgb & 255];
  const [left, top] = [Math.round(part.x * scale), Math.round(part.y * scale)];
  const [width, height] = [Math.round(part.width * scale), Math.round(part.height * scale)];
  let count = 0;
  for (let row = top; row < top + height; row++) {
    for (let column = left; column < left + width; column++) {
      const at = (row * picture.width + column) * 4;
      if (wanted.every((level, n) => Math.abs((picture.data[at + n] ?? 0) - level) <= levels)) {
        count++;
      }
    }
  }
  return count / (width * height);
}

// ---- Getting them ----

/** A PNG as a picture. */
export function readPng(ffmpeg: string, png: Buffer): Picture {
  // The size stands at a fixed place in every PNG.
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  const { stdout, stderr, status } = spawnSync(
    ffmpeg,
    [
      ...["-v", "error", "-f", "png_pipe", "-i", "pipe:0"],
      ...["-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
    ],
    { input: png, maxBuffer: 2 ** 28 },
  );
  if (status !== 0 || stdout.length !== width * height * 4) {
    throw new Error(`A picture of the window could not be read: ${stderr}`);
  }
  return { width, height, data: stdout };
}

/**
 * Calls `see` with every frame of a video, one after the other: with all of it in this size, or
 * with one part as it is.
 */
export async function readFrames(
  ffmpeg: string,
  file: string,
  size: { width: number; height: number } | Rect,
  see: (picture: Picture, frame: number) => void,
): Promise<number> {
  const { width, height } = size;
  const program = spawn(
    ffmpeg,
    [
      ...["-v", "error", "-nostdin", "-i", file, "-map", "0:v:0", "-fps_mode", "passthrough"],
      "-vf",
      ("x" in size ? `crop=${width}:${height}:${size.x}:${size.y},` : "") +
        `scale=${width}:${height}:flags=area+accurate_rnd+full_chroma_int` +
        ":in_color_matrix=bt709:in_range=tv,format=rgba",
      ...["-f", "rawvideo", "pipe:1"],
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const ended = new Promise<number | null>((done, fail) => {
    program.on("error", fail);
    program.on("close", done);
  });
  const each = width * height * 4;
  let parts: Buffer[] = [];
  let held = 0;
  let frame = 0;
  for await (const part of program.stdout as AsyncIterable<Buffer>) {
    parts.push(part);
    held += part.length;
    if (held < each) continue;
    let all = Buffer.concat(parts, held);
    for (; all.length >= each; all = all.subarray(each)) {
      see({ width, height, data: all.subarray(0, each) }, frame++);
    }
    parts = [all];
    held = all.length;
  }
  const code = await ended;
  if (code !== 0 || held > 0)
    throw new Error(`FFmpeg could not read ${file} to its end (${code}).`);
  return frame;
}
