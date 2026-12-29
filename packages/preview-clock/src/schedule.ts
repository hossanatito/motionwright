// What a project shows and plays at a frame of its timeline. The rules are those of "How a clip
// plays" in `docs/agreements/project-format.md`, and the worked cases there test them.
import type { Clip, Project } from "../../../apps/desktop/src/real-app.ts";

/** Clips this near to the playhead are loaded. */
export const NEAR_SECONDS = 2;

/** The source frame that a clip is at. For a graphic it can lie past the end: see `shownFrame`. */
export function sourceFrame(clip: Clip, timelineFrame: number): number {
  // Whole numbers first, because 0.29 times 100 is a little under 29.
  const played = Math.floor(((timelineFrame - clip.start) * clip.speedPercent) / 100);
  return clip.trimStart + played;
}

/** The frame that is seen of a source with that many: the last one once the clip is past the end. */
export function shownFrame(clip: Clip, timelineFrame: number, sourceLength: number): number {
  return Math.min(sourceFrame(clip, timelineFrame), sourceLength - 1);
}

/** What a clip's fades leave of its picture, 0 to 1, and how loud its sound is, 0 to 2. */
export function levels(clip: Clip, timelineFrame: number): { opacity: number; volume: number } {
  const opacity = factorAt(fadesOf(clip), timelineFrame);
  return { opacity, volume: opacity * (clip.volumePercent / 100) };
}

/** From one factor to another, evenly, over some frames of the timeline. */
export interface Ramp {
  start: number;
  end: number;
  from: number;
  to: number;
}

function fadesOf({ start, length, fadeIn, fadeOut }: Clip): Ramp[] {
  const end = start + length;
  const fades = [
    { start, end: start + fadeIn, from: 0, to: 1 },
    { start: end - fadeOut, end, from: 1, to: 0 },
  ];
  return fades.filter((fade) => fade.end > fade.start);
}

/**
 * Everything but the volume that changes how loud a clip is: its fades, and the crossfades with
 * the clips of its track that it overlaps. Their factors are multiplied.
 */
export function rampsOf(clip: Clip, track: readonly Clip[]): Ramp[] {
  const ramps = fadesOf(clip);
  for (const other of track) {
    if (other === clip || other.id === clip.id) continue;
    const [earlier, later] = other.start < clip.start ? [other, clip] : [clip, other];
    const end = earlier.start + earlier.length;
    // Clips that only touch do not mix.
    if (!later.transitionIn || end <= later.start) continue;
    const [from, to] = later === clip ? [0, 1] : [1, 0];
    ramps.push({ start: later.start, end, from, to });
  }
  return ramps;
}

/** What the ramps leave at a frame, or between two frames. */
export function factorAt(ramps: readonly Ramp[], frame: number): number {
  return ramps.reduce((factor, ramp) => factor * rampAt(ramp, frame), 1);
}

export function rampAt({ start, end, from, to }: Ramp, frame: number): number {
  const done = Math.min(1, Math.max(0, (frame - start) / (end - start)));
  return from + (to - from) * done;
}

/** The first frame after the last clip. */
export function endOf(project: Project): number {
  const ends = project.tracks.flatMap(({ clips }) => clips.map((clip) => clip.start + clip.length));
  // A long project can have more clips than a call takes arguments.
  return ends.reduce((last, end) => Math.max(last, end), 0);
}

export interface NearClip {
  clip: Clip;
  /** The first track is at the back. */
  trackIndex: number;
}

/** The clips to have ready when the playhead is at this frame. */
export function clipsNear(project: Project, frame: number): NearClip[] {
  const reach = (NEAR_SECONDS * project.frameRate.num) / project.frameRate.den;
  return project.tracks.flatMap(({ clips }, trackIndex) =>
    clips
      .filter(({ start, length }) => start <= frame + reach && start + length + reach > frame)
      .map((clip) => ({ clip, trackIndex })),
  );
}

export function covers({ start, length }: Clip, frame: number): boolean {
  return frame >= start && frame < start + length;
}
