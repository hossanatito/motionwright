import assert from "node:assert/strict";
import { test } from "node:test";

import { MARKER_BITS, MARKER_SIZE, MARKER_SQUARE, encodeMarker, markerSquares, readMarker } from "../graphics/shared/marker.js";

const WHITE = 255;
const BLACK = 0;

/** A grey picture with one marker drawn on it, as ImageData would hold it. */
function picture(frame, { width = 400, height = 60, rect = { x: 30, y: 16, ...MARKER_SIZE }, backdrop = 128 } = {}) {
  const image = { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) };
  paint(image, { x: 0, y: 0, width, height }, backdrop);
  if (frame !== null) {
    const square = rect.width / (MARKER_BITS + 2);
    markerSquares(frame).forEach((white, index) => {
      paint(image, { x: rect.x + index * square, y: rect.y, width: square, height: rect.height }, white ? WHITE : BLACK);
    });
  }
  return { image, rect };
}

function paint(image, rect, value) {
  for (let y = Math.round(rect.y); y < Math.round(rect.y + rect.height); y++) {
    for (let x = Math.round(rect.x); x < Math.round(rect.x + rect.width); x++) {
      image.data.fill(value, (y * image.width + x) * 4, (y * image.width + x) * 4 + 3);
    }
  }
}

/** Averages each pixel with its neighbours up to `radius` away. */
function blur(image, radius) {
  const data = new Uint8ClampedArray(image.data);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      for (let channel = 0; channel < 3; channel++) {
        let sum = 0;
        let count = 0;
        for (let j = Math.max(0, y - radius); j <= Math.min(image.height - 1, y + radius); j++) {
          for (let i = Math.max(0, x - radius); i <= Math.min(image.width - 1, x + radius); i++) {
            sum += image.data[(j * image.width + i) * 4 + channel];
            count++;
          }
        }
        data[(y * image.width + x) * 4 + channel] = sum / count;
      }
    }
  }
  return { ...image, data };
}

test("a marker is 14 squares of 24 pixels: a white guard, 12 bits, a black guard", () => {
  assert.equal(MARKER_BITS, 12);
  assert.equal(MARKER_SQUARE, 24);
  assert.deepEqual(MARKER_SIZE, { width: 336, height: 24 });
  assert.deepEqual(markerSquares(0), [true, ...Array(12).fill(false), false]);
});

test("the highest bit comes first", () => {
  assert.deepEqual(encodeMarker(2048), [true, ...Array(11).fill(false)]);
  assert.deepEqual(encodeMarker(1), [...Array(11).fill(false), true]);
});

test("every value from 0 to 4095 reads back as itself", () => {
  for (let frame = 0; frame <= 4095; frame++) {
    const { image, rect } = picture(frame);
    assert.equal(readMarker(image, rect), frame);
  }
});

test("numbers that do not fit are refused", () => {
  for (const bad of [-1, 4096, 1.5, Number.NaN]) {
    assert.throws(() => encodeMarker(bad), RangeError);
  }
});

test("a blurred strip still reads", () => {
  for (const frame of [0, 1, 1365, 2730, 4095]) {
    const { image, rect } = picture(frame);
    assert.equal(readMarker(blur(image, 6), rect), frame);
  }
});

test("a strip in a picture shown at another size still reads", () => {
  for (const scale of [0.5, 2 / 3, 1.25]) {
    const rect = { x: 30 * scale, y: 16 * scale, width: 336 * scale, height: 24 * scale };
    const { image } = picture(1365, { width: 500, height: 80, rect });
    assert.equal(readMarker(image, rect), 1365);
  }
});

test("a missing layer reads null, whatever is behind it", () => {
  for (const backdrop of [0, 60, 128, 200, 255]) {
    const { image, rect } = picture(null, { backdrop });
    assert.equal(readMarker(image, rect), null);
  }
});

test("swapped guards read null", () => {
  const { image, rect } = picture(5);
  paint(image, { x: rect.x, y: rect.y, width: 24, height: 24 }, BLACK);
  paint(image, { x: rect.x + 13 * 24, y: rect.y, width: 24, height: 24 }, WHITE);
  assert.equal(readMarker(image, rect), null);
});

test("two frames mixed together read null, not a third number", () => {
  const { image, rect } = picture(1365);
  const other = picture(2730).image;
  const mixed = { ...image, data: image.data.map((value, index) => (value + other.data[index]) / 2) };
  assert.equal(readMarker(mixed, rect), null);
});

test("a coloured square is neither black nor white", () => {
  const { image, rect } = picture(0);
  for (let y = rect.y; y < rect.y + 24; y++) {
    for (let x = rect.x + 48; x < rect.x + 72; x++) image.data.set([255, 0, 0], (y * image.width + x) * 4);
  }
  assert.equal(readMarker(image, rect), null);
});

test("a rectangle outside the picture reads null", () => {
  const { image } = picture(7);
  assert.equal(readMarker(image, { x: 300, y: 16, ...MARKER_SIZE }), null);
  assert.equal(readMarker(image, { x: -5, y: 16, ...MARKER_SIZE }), null);
});
