// The video that the test of the whole app makes: what has to be where once all the edits are done.
import { FRAMES_PER_SECOND, phoneNumber, STRIPS } from "./material.ts";
import type { Rect, Strip } from "./pictures.ts";

interface Placed {
  start: number;
  length: number;
}

export interface Footage extends Placed {
  what: "phone" | "hdr";
  trimStart: number;
  speedPercent: number;
  fit: "cover" | "contain";
  fadeIn: number;
  strip: Strip;
}

const phone = { what: "phone", fadeIn: 0 } as const;

/** Where the end of the phone's video is cut off, before it is cut in parts. */
export const PHONE_END = 270;

/** The phone's video is cut twice and its middle taken out. What follows it moves up. */
export const FOOTAGE: Footage[] = [
  {
    ...{ ...phone, start: 0, length: 90, trimStart: 0, speedPercent: 100 },
    ...{ fit: "cover", strip: STRIPS.phoneCropped },
  },
  // Twice as fast, so it lasts half as long and leaves a gap.
  {
    ...{ ...phone, start: 90, length: 75, trimStart: 120, speedPercent: 200 },
    ...{ fit: "contain", strip: STRIPS.phoneWhole },
  },
  {
    ...{ what: "hdr", start: 240, length: 120, trimStart: 0, speedPercent: 100 },
    ...{ fit: "cover", fadeIn: 15, strip: STRIPS.hdr },
  },
];

export interface GraphicClip extends Placed {
  name: string;
  /** The words of it that its clip shows, as it comes from the list. */
  words: string;
  /** A colour that fills a good part of this place once all of it is open. */
  colour: number;
  part: Rect;
  /**
   * How it opens, in frames from its start: until the first of these its colour is not there yet,
   * and from the second on it fills its part. In between it is on its way.
   */
  opening: [number, number];
}

export const HEADLINE = "Out before six";

export const GRAPHICS: Record<"label" | "title" | "note" | "card", GraphicClip> = {
  label: {
    ...{ name: "Name label", words: "Ingrid Solheim", start: 10, length: 90 },
    ...{ colour: 0x1d3b53, part: { x: 0, y: 760, width: 600, height: 80 } },
    opening: [2, 8],
  },
  title: {
    ...{ name: "Opening title", words: HEADLINE, start: 160, length: 120 },
    ...{ colour: 0xffd27d, part: { x: 140, y: 600, width: 500, height: 100 } },
    opening: [11, 18],
  },
  note: {
    ...{ name: "Call-out", words: "40 minutes across", start: 280, length: 80 },
    ...{ colour: 0xffd27d, part: { x: 1400, y: 90, width: 380, height: 130 } },
    opening: [3, 10],
  },
  card: {
    ...{ name: "End card", words: "All aboard", start: 360, length: 120 },
    ...{ colour: 0xa23a31, part: { x: 0, y: 0, width: 1920, height: 400 } },
    opening: [9, 17],
  },
};

export const SOUND = { start: 0, length: 360, volumePercent: 60 };
export const LENGTH = 480;

/** The app lets a graphic fade out in its last frames. */
const FADE_OUT = 12;
/** While it is open or goes away again. */
export const isThere = ({ start, length, opening }: GraphicClip, frame: number) =>
  frame >= start + opening[1] && frame < start + length;
export const isOpen = (clip: GraphicClip, frame: number) =>
  isThere(clip, frame) && frame < clip.start + clip.length - FADE_OUT;
export const isOpening = ({ start, opening }: GraphicClip, frame: number) =>
  frame >= start && frame < start + opening[1];

/**
 * Ten frames into the title, with nothing below it. Its words are coming in, and each frame has
 * another picture. So a graphic that is late, or does not move at all, looks different here.
 */
export const MOVING = 170;

const isIn = (frame: number) => (one: Placed) =>
  frame >= one.start && frame < one.start + one.length;

export const footageAt = (frame: number) => FOOTAGE.find(isIn(frame));

/** Which number the footage has to show in this frame of the video. */
export function numberAt(frame: number): number | undefined {
  const clip = footageAt(frame);
  if (!clip) return undefined;
  const gone = Math.floor(((frame - clip.start) * clip.speedPercent) / 100);
  const source = clip.trimStart + gone;
  return clip.what === "phone" ? phoneNumber(source) : source;
}

/** All that the edits have set, as the project on the disk has to have it, in the order of time. */
export const SETTINGS = [
  ...FOOTAGE.map(({ start, length, trimStart, speedPercent, fadeIn, fit }) => ({
    ...{ start, length, trimStart, speedPercent, volumePercent: 100, fadeIn, fadeOut: 0, fit },
  })),
  {
    ...{ ...SOUND, trimStart: 0, speedPercent: 100 },
    ...{ fadeIn: 0, fadeOut: 0, fit: "cover" },
  },
  ...Object.values(GRAPHICS).map(({ start, length }) => ({
    ...{ start, length, trimStart: 0, speedPercent: 100 },
    ...{ volumePercent: 100, fadeIn: 0, fadeOut: FADE_OUT, fit: "cover" },
  })),
];

/** Such as `0:02.18`, as the window writes it. */
export function timecode(frame: number): string {
  const second = Math.floor(frame / FRAMES_PER_SECOND);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${Math.floor(second / 60)}:${two(second % 60)}.${two(frame % FRAMES_PER_SECOND)}`;
}

/** The name that a clip in this place has on the timeline. */
export const clipName = (what: string, { start, length }: Placed, track: string) =>
  `${what}, ${timecode(start)} to ${timecode(start + length)}, ${track}`;
