// Where the picture lies on the stage.
//
// The browser puts the page of a live graphic on whole pixels of the screen, but a video on parts
// of them. On a stage that lies between two pixels, a graphic would jump a little when its render
// takes the place of its page. So the picture lies on whole pixels itself, with all four edges.

interface Size {
  width: number;
  height: number;
}

/** The browser counts in 64ths of a pixel, so an edge can be a hair beside where it should be. */
const HAIR = 0.04;
/** In steps that are larger, too much of the room would be left. */
const LARGEST_STEP = 32;

const commonPart = (a: number, b: number): number => (b === 0 ? a : commonPart(b, a % b));

/**
 * The largest place for a picture of this size in the middle of `area`, which is where the area is
 * in the window. `scaling` says how many pixels of the screen are one of the window, for example
 * 1.25. The answer counts from the corner of the area, in pixels of the window.
 */
export function placeIn(
  area: Size & { left: number; top: number },
  { width, height }: Size,
  scaling: number,
): { left: number; top: number; scale: number } {
  const left = Math.ceil(area.left * scaling - HAIR);
  const top = Math.ceil(area.top * scaling - HAIR);
  const across = Math.floor((area.left + area.width) * scaling + HAIR) - left;
  const down = Math.floor((area.top + area.height) * scaling + HAIR) - top;
  // It grows in steps that are whole on both sides, 16 by 9 for a wide picture. Another height
  // than the width asks for would squeeze it, and make it less sharp.
  const part = commonPart(width, height);
  const isFine = Math.max(width, height) / part <= LARGEST_STEP;
  const step = isFine ? width / part : 1;
  const wide = Math.floor(Math.min(across, (down * width) / height) / step + 1e-6) * step;
  // Only in a window that is next to nothing.
  if (wide <= 0) {
    const scale = Math.max(0, Math.min(area.width / width, area.height / height));
    return { left: 0, top: 0, scale };
  }
  const high = (wide * height) / width;
  const x = left + Math.floor((across - wide) / 2);
  const y = top + Math.floor((down - high) / 2);
  return {
    left: x / scaling - area.left,
    top: y / scaling - area.top,
    scale: wide / width / scaling,
  };
}
