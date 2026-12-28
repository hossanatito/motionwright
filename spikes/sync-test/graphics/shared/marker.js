// The frame number every layer draws on itself, as a strip of black and white
// squares: a white guard, 12 bits with the highest first, a black guard.
// A picture of the screen then says which frame each layer was really showing.

export const MARKER_BITS = 12;
/** Side of one square, in pixels of the 1920×1080 picture. */
export const MARKER_SQUARE = 24;
export const MARKER_SIZE = { width: (MARKER_BITS + 2) * MARKER_SQUARE, height: MARKER_SQUARE };

/** Average brightness, 0 to 255, up to which a square is black and from which it is white. */
const BLACK_AT_MOST = 80;
const WHITE_AT_LEAST = 175;

/** The 12 squares for a frame number, highest bit first; true is white. */
export function encodeMarker(frame) {
  if (!Number.isInteger(frame) || frame < 0 || frame >= 2 ** MARKER_BITS) {
    throw new RangeError(`A marker holds whole numbers from 0 to ${2 ** MARKER_BITS - 1}, not ${frame}`);
  }
  return Array.from({ length: MARKER_BITS }, (_, index) => ((frame >> (MARKER_BITS - 1 - index)) & 1) === 1);
}

/** All 14 squares, guards included; true is white. */
export function markerSquares(frame) {
  return [true, ...encodeMarker(frame), false];
}

/** Draws a marker into a positioned element, which it fills with 14 squares. */
export function drawMarker(strip, frame) {
  const squares = markerSquares(frame);
  while (strip.children.length < squares.length) {
    const square = strip.ownerDocument.createElement("i");
    const index = strip.children.length;
    square.style.cssText = `position:absolute;top:0;left:${index * MARKER_SQUARE}px;width:${MARKER_SQUARE}px;height:${MARKER_SQUARE}px`;
    strip.append(square);
  }
  squares.forEach((white, index) => {
    strip.children[index].style.background = white ? "#fff" : "#000";
  });
}

/**
 * Reads the marker inside `rect` of a picture ({ width, height, data } with four
 * bytes a pixel). `rect` may be scaled, for a picture shown at another size.
 * Returns null when the guards are wrong or a square is not clearly black or white.
 */
export function readMarker(imageData, rect) {
  if (rect.x < 0 || rect.y < 0 || rect.x + rect.width > imageData.width || rect.y + rect.height > imageData.height) {
    return null;
  }
  let frame = 0;
  for (let index = 0; index < MARKER_BITS + 2; index++) {
    const white = readSquare(imageData, rect, index);
    if (white === null) return null;
    if (index === 0) {
      if (!white) return null;
    } else if (index === MARKER_BITS + 1) {
      if (white) return null;
    } else {
      frame = frame * 2 + (white ? 1 : 0);
    }
  }
  return frame;
}

/** True for white, false for black, null for neither. Looks at the middle third, away from soft edges. */
function readSquare(image, rect, index) {
  const width = rect.width / (MARKER_BITS + 2);
  const left = Math.floor(rect.x + (index + 1 / 3) * width);
  const right = Math.max(left + 1, Math.floor(rect.x + (index + 2 / 3) * width));
  const top = Math.floor(rect.y + rect.height / 3);
  const bottom = Math.max(top + 1, Math.floor(rect.y + (rect.height * 2) / 3));

  const sums = [0, 0, 0];
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const offset = (y * image.width + x) * 4;
      for (let channel = 0; channel < 3; channel++) sums[channel] += image.data[offset + channel];
    }
  }
  const averages = sums.map((sum) => sum / ((right - left) * (bottom - top)));
  if (averages.every((value) => value >= WHITE_AT_LEAST)) return true;
  if (averages.every((value) => value <= BLACK_AT_MOST)) return false;
  return null;
}
