// Where things sit in the 1920×1080 picture. Each layer keeps to its own part of
// it, so no layer hides another's marker.

import { MARKER_SIZE } from "./marker.js";

export const WIDTH = 1920;
export const HEIGHT = 1080;
export const FPS = 30;

export const MARKERS = {
  footage: { x: 96, y: 1008, ...MARKER_SIZE },
  hyperframes: { x: 96, y: 72, ...MARKER_SIZE },
  remotion: { x: 1488, y: 1008, ...MARKER_SIZE },
};
