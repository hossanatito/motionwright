// Frames as people read them.
import type { FrameRate } from "./types.ts";

const two = (value: number) => String(value).padStart(2, "0");

/** The first frame at or after a second. */
const frameAt = (second: number, { num, den }: FrameRate) => Math.ceil((second * num) / den);

function split(frame: number, rate: FrameRate): { second: number; rest: number } {
  let second = Math.floor((frame * rate.den) / rate.num);
  if (frameAt(second + 1, rate) <= frame) second += 1;
  return { second, rest: frame - frameAt(second, rate) };
}

const minutes = (second: number) => `${Math.floor(second / 60)}:${two(second % 60)}`;

/** Such as `0:02.18`: minutes, seconds and frames. */
export function timecode(frame: number, rate: FrameRate): string {
  const { second, rest } = split(frame, rate);
  return `${minutes(second)}.${two(rest)}`;
}

/** Such as `1:48`. Whatever lasts less than a second is written as one. */
export function clock(frames: number, rate: FrameRate): string {
  return minutes(Math.max(1, Math.floor((frames * rate.den) / rate.num)));
}

/** Such as `0.4 s`. */
export function seconds(frames: number, { num, den }: FrameRate): string {
  return `${((frames * den) / num).toFixed(1)} s`;
}

export interface Tick {
  frame: number;
  label: string;
}

const STEPS_IN_SECONDS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
const STEPS_IN_FRAMES = [1, 2, 5, 10, 15];
/** How far apart marks have to be to be read. */
const [APART, APART_WITH_FRAMES] = [72, 84];

/** The marks of the ruler between two places, which are in pixels from its start. */
export function ticks(rate: FrameRate, pixelsPerFrame: number, from: number, to: number): Tick[] {
  const perSecond = (rate.num / rate.den) * pixelsPerFrame;
  const marks: Tick[] = [];
  const last = to / pixelsPerFrame;
  const inFrames = STEPS_IN_FRAMES.find((step) => step * pixelsPerFrame >= APART_WITH_FRAMES);
  if (inFrames !== undefined && inFrames * 2 <= rate.num / rate.den) {
    let second = Math.max(0, Math.floor(from / perSecond));
    for (; frameAt(second, rate) <= last; second++) {
      const end = frameAt(second + 1, rate);
      // A mark just before the next second would run into its label.
      for (let frame = frameAt(second, rate); frame <= end - inFrames; frame += inFrames) {
        if (frame > last) break;
        const isWhole = frame === frameAt(second, rate);
        marks.push({ frame, label: isWhole ? minutes(second) : timecode(frame, rate) });
      }
    }
    return marks;
  }
  const step = STEPS_IN_SECONDS.find((one) => one * perSecond >= APART) ?? 7200;
  let second = Math.max(0, Math.floor(from / perSecond / step) * step);
  for (; frameAt(second, rate) <= last; second += step) {
    marks.push({ frame: frameAt(second, rate), label: minutes(second) });
  }
  return marks;
}
