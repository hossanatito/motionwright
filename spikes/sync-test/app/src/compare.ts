// Reads pictures of the window: which frame each layer shows, and how much of the
// picture differs from the exported video.

import { MARKER_SIZE, MARKER_SQUARE, readMarker } from "../../graphics/shared/marker.js";
import type { Markers, PerLayer } from "./measure.ts";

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
  data: Uint8ClampedArray;
}

const SHRINK = 4;
const CHANNEL_LIMIT = 48;
/** Below this many pixels a marker's square is mostly blurred edge. */
const SMALLEST_SQUARE = 6;

/** Pixels by which the two sides may be rounded apart, at 100% scaling. */
const ROUNDING = 2;

/**
 * Where the stage is in a picture of the window. The picture counts the screen's pixels, and the page
 * counts its own, which Windows scaling makes larger; so does rounding one of them.
 */
export function placeInPicture(
  picture: { width: number; height: number },
  window: { width: number; height: number; scaling: number },
  stage: Rect,
): Rect {
  const scale = picture.width / window.width;
  if (Math.abs(picture.height - window.height * scale) > ROUNDING * Math.max(1, window.scaling)) {
    throw new Error(`a picture of ${picture.width}×${picture.height} does not match a window of ${window.width}×${window.height}.`);
  }
  return { x: stage.x * scale, y: stage.y * scale, width: stage.width * scale, height: stage.height * scale };
}

/** Part of a picture at another size; each new pixel is the average of the area it covers. */
export function shrink(picture: Picture, from: Rect, width: number, height: number): Picture {
  const columns = coverage(from.x, from.width / width, width, picture.width);
  const rows = coverage(from.y, from.height / height, height, picture.height);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let [red, green, blue, total] = [0, 0, 0, 0];
      for (const row of rows[y]!) {
        for (const column of columns[x]!) {
          const weight = row.weight * column.weight;
          const at = (row.at * picture.width + column.at) * 4;
          red += picture.data[at]! * weight;
          green += picture.data[at + 1]! * weight;
          blue += picture.data[at + 2]! * weight;
          total += weight;
        }
      }
      data.set([red / total, green / total, blue / total, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

/** For each new pixel along one side, the old pixels it covers and how much of each. */
function coverage(start: number, step: number, count: number, limit: number) {
  return Array.from({ length: count }, (_, index) => {
    const from = start + index * step;
    const to = from + step;
    const covered: { at: number; weight: number }[] = [];
    for (let at = Math.floor(from); at < to; at++) {
      const weight = Math.min(at + 1, to) - Math.max(at, from);
      if (weight > 1e-6) covered.push({ at: Math.min(Math.max(at, 0), limit - 1), weight });
    }
    return covered;
  });
}

/** The share of the exported picture, shrunk 4 times, that looks different where the window shows it. */
export function differentShare(shown: Picture, stage: Rect, exported: Picture): number {
  const width = Math.round(exported.width / SHRINK);
  const height = Math.round(exported.height / SHRINK);
  const a = shrink(shown, stage, width, height).data;
  const b = shrink(exported, { x: 0, y: 0, width: exported.width, height: exported.height }, width, height).data;
  let different = 0;
  for (let at = 0; at < a.length; at += 4) {
    const largest = Math.max(Math.abs(a[at]! - b[at]!), Math.abs(a[at + 1]! - b[at + 1]!), Math.abs(a[at + 2]! - b[at + 2]!));
    if (largest > CHANNEL_LIMIT) different++;
  }
  return different / (width * height);
}

/** The frame number each layer shows. `stage` is where the picture's `fullWidth` pixels were drawn. */
export function readMarkers(picture: Picture, stage: Rect, fullWidth: number, places: PerLayer<Rect>): Markers {
  const scale = stage.width / fullWidth;
  const read = ({ x, y }: Rect) =>
    readMarker(picture, {
      x: stage.x + x * scale,
      y: stage.y + y * scale,
      width: MARKER_SIZE.width * scale,
      height: MARKER_SIZE.height * scale,
    });
  return { footage: read(places.footage), hyperframes: read(places.hyperframes), remotion: read(places.remotion) };
}

export const tooSmallToRead = (stage: Rect, fullWidth: number): boolean =>
  (MARKER_SQUARE * stage.width) / fullWidth < SMALLEST_SQUARE;

export async function decodePng(bytes: BlobPart): Promise<Picture> {
  const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }), { colorSpaceConversion: "none" });
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.drawImage(image, 0, 0);
  image.close();
  return context.getImageData(0, 0, canvas.width, canvas.height);
}
