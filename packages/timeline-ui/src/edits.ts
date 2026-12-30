// Turns what the user does on the timeline into edits. Everything here only calculates: a function
// takes the project as it is and answers with a request, or with nothing when nothing would change.
// The rules an edit has to pass are in `docs/agreements/project-format.md`.
import { preview } from "./preview.ts";
import type {
  Clip,
  ClipId,
  Edit,
  EditRequest,
  FrameRate,
  MediaItem,
  Project,
  Track,
  TrackId,
} from "./types.ts";

/** How near an edge has to come to snap, in pixels on the screen. */
const SNAP_REACH = 8;
const [SLOWEST, FASTEST] = [10, 1000];
/** How long a picture is shown at first. It can be stretched. */
const PICTURE_SECONDS = 5;

export const endOf = ({ start, length }: Pick<Clip, "start" | "length">) => start + length;
const clamp = (value: number, least: number, most: number) =>
  Math.max(least, Math.min(most, value));

export interface Found {
  track: Track;
  clip: Clip;
}

export function findClip(project: Project, clipId: ClipId): Found | undefined {
  for (const track of project.tracks) {
    const clip = track.clips.find(({ id }) => id === clipId);
    if (clip) return { track, clip };
  }
  return undefined;
}

export function endOfProject(project: Project): number {
  return Math.max(0, ...project.tracks.flatMap(({ clips }) => clips.map(endOf)));
}

function mediaOf(project: Project, { source }: Pick<Clip, "source">): MediaItem | undefined {
  return source.type === "media"
    ? project.media.find(({ id }) => id === source.mediaId)
    : undefined;
}

/** How many frames the clip's file has. Nothing limits a graphic, a picture or an unknown length. */
function sourceLength(project: Project, clip: Clip): number {
  const item = mediaOf(project, clip);
  return item && item.kind !== "image" ? (item.length ?? Infinity) : Infinity;
}

// ---- Making a request ----

/**
 * A request of these edits, with what has to change along with them: fades that no longer fit into
 * their clip, and transitions whose clips meet in another way, or no longer do.
 */
function request(project: Project, label: string, edits: Edit[]): EditRequest | undefined {
  if (edits.length === 0) return undefined;
  const repairs: Edit[] = [];
  const next = preview(project, edits);
  for (const [n, track] of next.tracks.entries()) {
    if (track === project.tracks[n]) continue;
    for (const clip of track.clips) {
      const fadeOut = Math.min(clip.fadeOut, clip.length);
      const fadeIn = Math.min(clip.fadeIn, clip.length - fadeOut);
      if (fadeOut !== clip.fadeOut || fadeIn !== clip.fadeIn) {
        repairs.push({ type: "updateClip", clipId: clip.id, fadeIn, fadeOut });
      }
      if (!clip.transitionIn) continue;
      const { length, matte } = clip.transitionIn;
      const before = track.clips.filter((other) => other.start < clip.start).map(endOf);
      const overlap = Math.max(-1, ...before) - clip.start;
      const fitting = overlap > 0 ? overlap : Math.min(length, clip.length);
      if (overlap >= 0 && fitting === length && track.kind !== "sound") continue;
      const transition = track.kind === "sound" || overlap < 0 ? null : { matte, length: fitting };
      repairs.push({ type: "setTransition", clipId: clip.id, transition });
    }
  }
  return { label, edits: [...edits, ...repairs] };
}

// ---- Snapping ----

/** What an edge can snap to: the start, the playhead and the edges of all but the named clips. */
export function snapPoints(
  project: Project,
  except: readonly ClipId[],
  playhead: number,
): number[] {
  const points = new Set([0, playhead]);
  const left = new Set(except);
  for (const { clips } of project.tracks) {
    for (const clip of clips) {
      if (!left.has(clip.id)) points.add(clip.start).add(endOf(clip));
    }
  }
  return [...points].sort((a, b) => a - b);
}

/** How far the moving edges have to go to meet the nearest point in reach, and where it is. */
export function snap(
  edges: readonly number[],
  points: readonly number[],
  pixelsPerFrame: number,
): { by: number; at: number } | undefined {
  let best: { by: number; at: number } | undefined;
  for (const edge of edges) {
    for (const at of nearest(points, edge)) {
      const by = at - edge;
      if (Math.abs(by) * pixelsPerFrame > SNAP_REACH) continue;
      if (!best || Math.abs(by) < Math.abs(best.by)) best = { by, at };
    }
  }
  return best;
}

/** The points just before and just after a value. */
function nearest(points: readonly number[], value: number): number[] {
  let [low, high] = [0, points.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((points[middle] ?? 0) < value) low = middle + 1;
    else high = middle;
  }
  return points.slice(Math.max(0, low - 1), low + 1);
}

// ---- Moving ----

function canHold(project: Project, track: Track, clip: Pick<Clip, "source">): boolean {
  const item = mediaOf(project, clip);
  if (track.kind !== "sound") return item?.kind !== "audio";
  return item !== undefined && item.kind !== "image" && item.hasAudio;
}

/**
 * Prepares to move clips together. The answer takes how many frames later they go, and how many
 * tracks up; it can be asked many times while the user drags. A clip that would lie on another one
 * stops at its nearer edge.
 */
export function planMove(
  project: Project,
  clipIds: readonly ClipId[],
): (by: number, tracksUp?: number) => EditRequest | undefined {
  const ids = new Set(clipIds);
  const moving = project.tracks.flatMap((track, index) =>
    track.clips.filter(({ id }) => ids.has(id)).map((clip) => ({ track, index, clip })),
  );
  const earliest = Math.min(...moving.map(({ clip }) => clip.start));
  /** On a sound track there is no transition that lets two of them lie on each other. */
  const isMixed = moving.some(({ index, clip }) =>
    moving.some(
      (other) =>
        other.index === index &&
        other.clip !== clip &&
        other.clip.start <= clip.start &&
        endOf(other.clip) > clip.start,
    ),
  );
  const label = moving.length === 1 ? "Move clip" : `Move ${moving.length} clips`;

  /** The ranges of `by` at which a clip would lie on another one, joined and in order. */
  const blocked = new Map<number, { from: number; to: number }[]>();
  const blockedAt = (up: number) => {
    const known = blocked.get(up);
    if (known) return known;
    const ranges = moving
      .flatMap(({ index, clip }) =>
        (project.tracks[index + up]?.clips ?? [])
          .filter(({ id }) => !ids.has(id))
          .map((other) => ({
            from: other.start - endOf(clip) + 1,
            to: endOf(other) - clip.start - 1,
          })),
      )
      .sort((a, b) => a.from - b.from);
    const joined: { from: number; to: number }[] = [];
    for (const range of ranges) {
      const last = joined.at(-1);
      if (last && range.from <= last.to + 1) last.to = Math.max(last.to, range.to);
      else joined.push(range);
    }
    blocked.set(up, joined);
    return joined;
  };

  return (by, tracksUp = 0) => {
    if (moving.length === 0) return undefined;
    const fits = moving.every(({ index, clip }) => {
      const track = project.tracks[index + tracksUp];
      if (tracksUp !== 0 && isMixed && track?.kind === "sound") return false;
      return track && canHold(project, track, clip);
    });
    const up = fits ? tracksUp : 0;
    const wanted = Math.max(Math.round(by), -earliest);
    if (wanted === 0 && up === 0) return undefined;

    const range = blockedAt(up).find(({ from, to }) => from <= wanted && wanted <= to);
    const choices = range ? [range.to + 1] : [wanted];
    if (range && range.from - 1 >= -earliest) choices.push(range.from - 1);
    // Where the clips are now is a good place too, also when two of them mix there.
    if (range && up === 0) choices.push(0);
    const distance = (choice: number) => Math.abs(choice - wanted);
    const step = choices.reduce((best, one) => (distance(one) < distance(best) ? one : best));
    if (step === 0 && up === 0) return undefined;

    const edits = moving.map(
      ({ track, index, clip }): Edit => ({
        type: "moveClip",
        clipId: clip.id,
        trackId: project.tracks[index + up]?.id ?? track.id,
        start: clip.start + step,
      }),
    );
    return request(project, label, edits);
  };
}

export function moveClips(
  project: Project,
  clipIds: readonly ClipId[],
  by: number,
  tracksUp = 0,
): EditRequest | undefined {
  return planMove(project, clipIds)(by, tracksUp);
}

// ---- Trimming ----

/** The clips on the track that begin before this one, and those that begin after it. */
function neighbours({ track, clip }: Found): { before: Clip[]; after: Clip[] } {
  const others = track.clips.filter(({ id }) => id !== clip.id);
  return {
    before: others.filter(({ start }) => start < clip.start),
    after: others.filter(({ start }) => start > clip.start),
  };
}

/** The frames at which a clip can end. Where a transition lets two clips mix, they go on mixing. */
function endRange(project: Project, found: Found): { least: number; most: number } {
  const { clip } = found;
  const { before, after } = neighbours(found);
  const room = sourceLength(project, clip) - clip.trimStart;
  return {
    least: Math.max(clip.start + 1, ...before.map(endOf)),
    most: Math.min(
      clip.start + Math.floor((room * 100) / clip.speedPercent),
      ...after.map(({ start }) => Math.max(start, endOf(clip))),
    ),
  };
}

/** Moves the start of a clip to a frame, or as near as the source and the clip before allow. */
export function trimStart(project: Project, clipId: ClipId, at: number): EditRequest | undefined {
  const found = findClip(project, clipId);
  if (!found) return undefined;
  const { clip } = found;
  const { before, after } = neighbours(found);
  const end = endOf(clip);
  const isLimited = sourceLength(project, clip) !== Infinity;
  const least = Math.max(
    0,
    ...before.map((other) => Math.min(endOf(other), clip.start)),
    isLimited ? clip.start - Math.floor((clip.trimStart * 100) / clip.speedPercent) : 0,
  );
  const mixed = after.filter(({ start }) => start < end).map(({ start }) => start - 1);
  const start = clamp(Math.round(at), least, Math.min(end - 1, ...mixed));
  if (start === clip.start) return undefined;

  const isPicture = mediaOf(project, clip)?.kind === "image";
  const later = Math.floor(((start - clip.start) * clip.speedPercent) / 100);
  // A graphic that is stretched to the left begins earlier, and holds its last frame longer.
  const trimmed = isPicture ? clip.trimStart : Math.max(0, clip.trimStart + later);
  return request(project, "Trim clip", [
    { type: "trimClip", clipId, start, length: end - start, trimStart: trimmed },
  ]);
}

/** Moves the end of a clip to a frame, or as near as the source and the next clip allow. */
export function trimEnd(project: Project, clipId: ClipId, at: number): EditRequest | undefined {
  const found = findClip(project, clipId);
  if (!found) return undefined;
  const { start, length, trimStart } = found.clip;
  const { least, most } = endRange(project, found);
  const end = clamp(Math.round(at), least, most);
  if (end === start + length) return undefined;
  return request(project, "Trim clip", [
    { type: "trimClip", clipId, start, length: end - start, trimStart },
  ]);
}

// ---- Splitting, deleting and closing gaps ----

/** Whether a clip can be cut at a frame: inside it, and not where it mixes with another. */
export function canSplit({ track, clip }: Found, at: number): boolean {
  if (at <= clip.start || at >= endOf(clip)) return false;
  return track.clips.every((other) => {
    const [from, to] = [Math.max(other.start, clip.start), Math.min(endOf(other), endOf(clip))];
    return other === clip || from >= to || at < from || at >= to;
  });
}

/** Cuts those of the clips that lie under a frame. */
export function splitAt(
  project: Project,
  clipIds: readonly ClipId[],
  at: number,
): EditRequest | undefined {
  const edits = [...new Set(clipIds)].flatMap((clipId): Edit[] => {
    const found = findClip(project, clipId);
    if (!found || !canSplit(found, at)) return [];
    return [{ type: "splitClip", clipId, at, newClipId: crypto.randomUUID() }];
  });
  if (edits.length === 0) return undefined;
  return { label: edits.length === 1 ? "Split clip" : "Split clips", edits };
}

export function deleteClips(project: Project, clipIds: readonly ClipId[]): EditRequest | undefined {
  const there = [...new Set(clipIds)].filter((id) => findClip(project, id));
  const label = there.length === 1 ? "Delete clip" : `Delete ${there.length} clips`;
  return request(
    project,
    label,
    there.map((clipId): Edit => ({ type: "removeClip", clipId })),
  );
}

export interface Gap {
  start: number;
  end: number;
}

/** The empty stretches before and between the clips of one track. */
export function gapsOf(clips: readonly Clip[]): Gap[] {
  const gaps: Gap[] = [];
  let end = 0;
  for (const clip of clips.toSorted((a, b) => a.start - b.start)) {
    if (clip.start > end) gaps.push({ start: end, end: clip.start });
    end = Math.max(end, endOf(clip));
  }
  return gaps;
}

/** Closes the gap that a frame lies in. Only the later clips on that track move. */
export function closeGap(project: Project, trackId: TrackId, at: number): EditRequest | undefined {
  const clips = project.tracks.find(({ id }) => id === trackId)?.clips ?? [];
  const gap = gapsOf(clips).find(({ start, end }) => start <= at && at < end);
  if (!gap) return undefined;
  const edits = clips
    .filter(({ start }) => start >= gap.end)
    .map(({ id: clipId, start }): Edit => {
      return { type: "moveClip", clipId, trackId, start: start - (gap.end - gap.start) };
    });
  return request(project, "Close gap", edits);
}

// ---- Speed and fades ----

/**
 * How a clip would play at another speed: how long it would be to show what it shows now, and how
 * long it can be. The clip after it, or the end of its file, may leave less room.
 */
function atSpeed(project: Project, clipId: ClipId, percent: number) {
  const found = findClip(project, clipId);
  if (!found) return undefined;
  const { clip } = found;
  const room = sourceLength(project, clip) - clip.trimStart;
  // At least one frame of the timeline has to be left.
  const speedPercent = clamp(Math.round(percent), SLOWEST, Math.min(FASTEST, room * 100));
  if (speedPercent === clip.speedPercent) return undefined;
  const { least, most } = endRange(project, { ...found, clip: { ...clip, speedPercent } });
  const wanted = Math.max(1, Math.round((clip.length * clip.speedPercent) / speedPercent));
  const length = clamp(clip.start + wanted, least, Math.max(least, most)) - clip.start;
  if (clip.start + length > most) return undefined;
  return { clip, speedPercent, wanted: Math.min(wanted, (room * 100) / speedPercent), length };
}

/** Plays a clip at another speed. It keeps its start and what it shows, so its end moves. */
export function changeSpeed(
  project: Project,
  clipId: ClipId,
  percent: number,
): EditRequest | undefined {
  const changed = atSpeed(project, clipId, percent);
  if (!changed) return undefined;
  const { clip, speedPercent, length } = changed;
  const { start, trimStart } = clip;
  return request(project, "Change speed", [
    { type: "updateClip", clipId, speedPercent },
    { type: "trimClip", clipId, start, length, trimStart },
  ]);
}

/** The frame of its source at which a clip ends. */
const sourceEnd = ({ trimStart, length, speedPercent }: Clip) =>
  trimStart + (length * speedPercent) / 100;

/**
 * Where a clip would end in its source if `changeSpeed` had to cut off its end, because the next
 * clip leaves no room for all of it. Nothing if all of it stays. The project does not say later
 * whether the user has chosen that end, so whoever wants to know has to keep this.
 */
export function endCutOff(project: Project, clipId: ClipId, percent: number): number | undefined {
  const changed = atSpeed(project, clipId, percent);
  // Part of a frame is only rounding.
  if (!changed || changed.wanted - changed.length < 1) return undefined;
  return sourceEnd({ ...changed.clip, ...changed });
}

/** Whether a clip still ends where `endCutOff` has said, with the next clip right behind it. */
export function isCutOffAt(project: Project, clipId: ClipId, end: number): boolean {
  const found = findClip(project, clipId);
  if (!found) return false;
  const { clip } = found;
  const isAsLeft = Math.abs(sourceEnd(clip) - end) < clip.speedPercent / 100;
  return isAsLeft && neighbours(found).after.some(({ start }) => start <= endOf(clip));
}

export function changeFade(
  project: Project,
  clipId: ClipId,
  which: "fadeIn" | "fadeOut",
  frames: number,
): EditRequest | undefined {
  const clip = findClip(project, clipId)?.clip;
  if (!clip) return undefined;
  const other = which === "fadeIn" ? clip.fadeOut : clip.fadeIn;
  const fade = clamp(Math.round(frames), 0, clip.length - other);
  if (fade === clip[which]) return undefined;
  const label = which === "fadeIn" ? "Change fade in" : "Change fade out";
  return { label, edits: [{ type: "updateClip", clipId, [which]: fade }] };
}

// ---- Adding ----

/** Room on a track that is taken, by a clip or by something that is still being made. */
export interface Taken {
  trackId: TrackId;
  start: number;
  length: number;
}

/** Where something new goes: on a track, or on a new track that has to be put there first. */
export type Place = { start: number } & ({ trackId: TrackId } | { newTrackAt: number });

export function hasRoom(
  track: Track,
  start: number,
  length: number,
  taken: readonly Taken[] = [],
): boolean {
  return [...track.clips, ...taken.filter(({ trackId }) => trackId === track.id)].every(
    (other) => endOf(other) <= start || other.start >= start + length,
  );
}

/** The start nearest to the one wanted at which something of this length lies on nothing else. */
export function nearestStart(
  taken: readonly Pick<Clip, "start" | "length">[],
  wanted: number,
  length: number,
): number {
  const isFree = (start: number) =>
    start >= 0 && taken.every((one) => endOf(one) <= start || one.start >= start + length);
  const choices = [Math.max(0, Math.round(wanted))];
  for (const one of taken) choices.push(endOf(one), one.start - length);
  return choices
    .filter(isFree)
    .reduce((best, one) => (Math.abs(one - wanted) < Math.abs(best - wanted) ? one : best));
}

/** A free place at a frame, on the topmost track of the kind with room, or on a new one above. */
export function freePlace(
  { tracks }: Project,
  kind: Track["kind"],
  start: number,
  length: number,
  taken: readonly Taken[] = [],
): Place {
  const track = tracks.findLast((one) => one.kind === kind && hasRoom(one, start, length, taken));
  if (track) return { trackId: track.id, start };
  const top = tracks.findLastIndex((one) => one.kind === kind);
  if (top >= 0) return { newTrackAt: top + 1, start };
  // Sounds are listed below everything, and footage lies behind the graphics.
  const graphics = tracks.findIndex((one) => one.kind === "graphics");
  if (kind === "sound") return { newTrackAt: 0, start };
  return { newTrackAt: kind === "footage" && graphics >= 0 ? graphics : tracks.length, start };
}

/** The kind of track that a file goes on by itself. */
export const trackKindFor = ({ kind }: MediaItem): Track["kind"] =>
  kind === "audio" ? "sound" : "footage";

/** A clip that shows a whole file, or a picture for a few seconds. */
export function clipFor(item: MediaItem, start: number, rate: FrameRate): Clip {
  return {
    ...{ id: crypto.randomUUID(), source: { type: "media", mediaId: item.id }, start },
    length: lengthOf(item, rate),
    ...{ trimStart: 0, speedPercent: 100, volumePercent: 100, fadeIn: 0, fadeOut: 0 },
    ...{ fit: "cover", transitionIn: null },
  };
}

export function lengthOf(item: MediaItem, rate: FrameRate): number {
  return item.length ?? Math.round((PICTURE_SECONDS * rate.num) / rate.den);
}
