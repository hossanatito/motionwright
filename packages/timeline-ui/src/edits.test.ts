import { describe, expect, test } from "vitest";
import { applyEdits } from "../../../apps/desktop/src/fake-edits.ts";
import {
  changeFade,
  changeSpeed,
  clipFor,
  closeGap,
  deleteClips,
  endCutOff,
  freePlace,
  gapsOf,
  isCutOffAt,
  moveClips,
  nearestStart,
  planMove,
  snap,
  snapPoints,
  splitAt,
  trimEnd,
  trimStart,
} from "./edits.ts";
import type { Clip, EditRequest, MediaItem, Project, Track } from "./types.ts";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [GRAPHICS, FOOTAGE, VOICE] = [id(903), id(902), id(901)] as const;

const film: MediaItem = {
  ...{ id: id(801), file: "media/film.mp4", kind: "video", length: 300 },
  ...{ width: 1920, height: 1080, hasAudio: true },
};
const silent: MediaItem = { ...film, id: id(802), file: "media/silent.mp4", hasAudio: false };
const photo: MediaItem = { id: id(803), file: "media/photo.png", kind: "image", hasAudio: false };
const talk: MediaItem = {
  ...{ id: id(804), file: "media/talk.wav", kind: "audio", length: 200, hasAudio: true },
};

const clip = (n: number, start: number, length: number, more: Partial<Clip> = {}): Clip => ({
  ...{ id: id(n), source: { type: "media", mediaId: film.id }, start, length },
  ...{ trimStart: 0, speedPercent: 100, volumePercent: 100, fadeIn: 0, fadeOut: 0 },
  ...{ fit: "cover", transitionIn: null, ...more },
});
const title = (n: number, start: number, length: number, more: Partial<Clip> = {}) =>
  clip(n, start, length, { source: { type: "graphic", graphicId: id(700 + n) }, ...more });
const track = (trackId: string, kind: Track["kind"], clips: Clip[]): Track => ({
  ...{ id: trackId, kind, name: kind, muted: false, hidden: false, clips },
});
const make = (parts: { graphics?: Clip[]; footage?: Clip[]; voice?: Clip[] }): Project => ({
  ...{ formatVersion: 1, id: id(1000), name: "Test", frameRate: { num: 30, den: 1 } },
  sizes: [{ id: "16x9", width: 1920, height: 1080 }],
  tracks: [
    track(VOICE, "sound", parts.voice ?? []),
    track(FOOTAGE, "footage", parts.footage ?? []),
    track(GRAPHICS, "graphics", parts.graphics ?? []),
  ],
  media: [film, silent, photo, talk],
});

/** The project after a request, which has to be one that the app accepts. */
function after(project: Project, request: EditRequest | undefined): Project {
  if (!request) return project;
  expect(request.edits.length).toBeGreaterThan(0);
  return applyEdits({ project, graphics: [] }, request).project;
}
/** `[start, length, trimStart]` of a clip. */
function place(project: Project, n: number) {
  const found = project.tracks.flatMap(({ clips }) => clips).find((one) => one.id === id(n));
  return found && [found.start, found.length, found.trimStart];
}
const find = (project: Project, n: number) =>
  project.tracks.flatMap(({ clips }) => clips).find((one) => one.id === id(n));

describe("snapping", () => {
  const project = make({ footage: [clip(1, 40, 60), clip(2, 200, 50)] });

  test("knows the start of the video, the playhead and the edges of the other clips", () => {
    expect(snapPoints(project, [], 77)).toEqual([0, 40, 77, 100, 200, 250]);
    expect(snapPoints(project, [id(1)], 77)).toEqual([0, 77, 200, 250]);
  });

  test("reaches 8 pixels, whatever the zoom", () => {
    const points = [0, 100];
    expect(snap([108], points, 1)).toEqual({ by: -8, at: 100 });
    expect(snap([109], points, 1)).toBeUndefined();
    expect(snap([92], points, 1)).toEqual({ by: 8, at: 100 });
    expect(snap([102], points, 4)).toEqual({ by: -2, at: 100 });
    expect(snap([103], points, 4)).toBeUndefined();
    expect(snap([116], points, 0.5)).toEqual({ by: -16, at: 100 });
    expect(snap([5], points, 1)).toEqual({ by: -5, at: 0 });
  });

  test("takes the nearest of all the edges that move", () => {
    expect(snap([95, 153], [0, 100, 150], 1)).toEqual({ by: -3, at: 150 });
    expect(snap([100, 153], [0, 100, 150], 1)).toEqual({ by: 0, at: 100 });
    expect(snap([], [0, 100], 1)).toBeUndefined();
  });
});

describe("moving", () => {
  const project = make({
    graphics: [title(10, 0, 50)],
    footage: [clip(1, 0, 60), clip(2, 100, 60), clip(3, 300, 60)],
    voice: [clip(20, 0, 40, { source: { type: "media", mediaId: talk.id } })],
  });

  test("moves a clip along its track, as one step", () => {
    const request = moveClips(project, [id(2)], 30);
    expect(request).toEqual({
      label: "Move clip",
      edits: [{ type: "moveClip", clipId: id(2), trackId: FOOTAGE, start: 130 }],
    });
    expect(place(after(project, request), 2)).toEqual([130, 60, 0]);
  });

  test("stops at the edge of the clip it is moved onto", () => {
    expect(place(after(project, moveClips(project, [id(2)], -70)), 2)?.[0]).toBe(60);
    expect(place(after(project, moveClips(project, [id(2)], 150)), 2)?.[0]).toBe(240);
    // Past the middle of the other clip, its far side is nearer.
    expect(place(after(project, moveClips(project, [id(2)], 230)), 2)?.[0]).toBe(360);
    expect(place(after(project, moveClips(project, [id(1)], 45)), 1)?.[0]).toBe(40);
    expect(place(after(project, moveClips(project, [id(1)], 110)), 1)?.[0]).toBe(160);
  });

  test("does not go before the start, nor into a gap that is too small", () => {
    expect(place(after(project, moveClips(project, [id(3)], -1000)), 3)?.[0]).toBe(160);
    expect(moveClips(project, [id(1)], -20)).toBeUndefined();
  });

  test("changes nothing when it does not move", () => {
    expect(moveClips(project, [id(2)], 0)).toBeUndefined();
    expect(moveClips(project, [], 10)).toBeUndefined();
    expect(moveClips(project, [id(99)], 10)).toBeUndefined();
  });

  test("moves to another track that can hold it, and stops at the edges there", () => {
    const moved = after(project, moveClips(project, [id(3)], -280, 1));
    expect(moved.tracks[2]?.clips.map((one) => one.id)).toContain(id(3));
    expect(place(moved, 3)?.[0]).toBe(50);
    // A graphic makes no sound, so it stays on its track.
    expect(moveClips(project, [id(10)], 20, -2)?.edits).toEqual([
      { type: "moveClip", clipId: id(10), trackId: GRAPHICS, start: 20 },
    ]);
    // A sound shows no picture, and there is no track above the last one.
    expect(moveClips(project, [id(20)], 0, 1)).toBeUndefined();
    expect(moveClips(project, [id(10)], 0, 1)).toBeUndefined();
  });

  test("a video without sound does not go on a sound track, one with sound does", () => {
    const two = make({
      footage: [
        clip(1, 0, 60, { source: { type: "media", mediaId: silent.id } }),
        clip(2, 100, 60),
      ],
    });
    expect(moveClips(two, [id(1)], 0, -1)).toBeUndefined();
    expect(after(two, moveClips(two, [id(2)], 0, -1)).tracks[0]?.clips).toHaveLength(1);
  });

  test("keeps the distances between several clips, on several tracks", () => {
    const request = moveClips(project, [id(1), id(2), id(20)], 170);
    expect(request?.label).toBe("Move 3 clips");
    const moved = after(project, request);
    expect([1, 2, 20].map((n) => place(moved, n)?.[0])).toEqual([140, 240, 140]);
  });

  test("gives the same answers from a plan that is made once for a whole drag", () => {
    const plan = planMove(project, [id(2)]);
    for (const by of [-150, -70, -3, 0, 40, 150, 230, 500]) {
      expect(plan(by)).toEqual(moveClips(project, [id(2)], by));
    }
  });

  test("takes the transitions off clips that go onto a sound track together", () => {
    const pair = (start: number, length: number) =>
      make({
        footage: [clip(1, 0, 90), clip(2, start, 60, { transitionIn: { matte: id(710), length } })],
      });
    const touching = after(pair(90, 15), moveClips(pair(90, 15), [id(1), id(2)], 0, -1));
    expect(touching.tracks[0]?.clips).toHaveLength(2);
    expect(find(touching, 2)?.transitionIn).toBeNull();
    // Without the transition the two would lie on each other, so they stay where pictures are.
    expect(moveClips(pair(75, 15), [id(1), id(2)], 0, -1)).toBeUndefined();
    const later = after(pair(75, 15), moveClips(pair(75, 15), [id(1), id(2)], 10, -1));
    expect(place(later, 1)?.[0]).toBe(10);
    expect(later.tracks[0]?.clips).toEqual([]);
    // One of the two leaves the other, so it can go.
    const alone = after(pair(75, 15), moveClips(pair(75, 15), [id(2)], 0, -1));
    expect(alone.tracks[0]?.clips).toHaveLength(1);
  });

  test("ends a transition whose clips no longer meet, and keeps one that still holds", () => {
    const joined = make({
      footage: [
        clip(1, 0, 90),
        clip(2, 75, 60, { transitionIn: { matte: id(710), length: 15 } }),
        clip(3, 135, 40, { transitionIn: { matte: id(711), length: 10 } }),
      ],
    });
    const away = after(joined, moveClips(joined, [id(3)], 60));
    expect(find(away, 3)?.transitionIn).toBeNull();
    expect(find(away, 2)?.transitionIn).toEqual({ matte: id(710), length: 15 });
    const without = after(joined, moveClips(joined, [id(1)], 300));
    expect(find(without, 2)?.transitionIn).toBeNull();
    const all = after(joined, moveClips(joined, [id(1), id(2), id(3)], 30));
    expect(find(all, 2)?.transitionIn).toEqual({ matte: id(710), length: 15 });
  });
});

describe("trimming", () => {
  test("the end cannot pass the end of the footage or the next clip", () => {
    const project = make({
      footage: [clip(1, 0, 60, { trimStart: 200 }), clip(2, 150, 60, { trimStart: 10 })],
    });
    expect(place(after(project, trimEnd(project, id(1), 80)), 1)).toEqual([0, 80, 200]);
    expect(place(after(project, trimEnd(project, id(1), 140)), 1)).toEqual([0, 100, 200]);
    expect(place(after(project, trimEnd(project, id(1), -20)), 1)).toEqual([0, 1, 200]);
    const near = make({ footage: [clip(1, 0, 60), clip(2, 90, 60)] });
    expect(place(after(near, trimEnd(near, id(1), 140)), 1)).toEqual([0, 90, 0]);
  });

  test("the start cannot pass the start of the footage, the clip before or its own end", () => {
    const project = make({
      footage: [clip(1, 0, 60), clip(2, 100, 60, { trimStart: 20 })],
    });
    expect(place(after(project, trimStart(project, id(2), 110)), 2)).toEqual([110, 50, 30]);
    expect(place(after(project, trimStart(project, id(2), 70)), 2)).toEqual([80, 80, 0]);
    expect(place(after(project, trimStart(project, id(2), 500)), 2)).toEqual([159, 1, 79]);
    const near = make({ footage: [clip(1, 0, 60), clip(2, 70, 60, { trimStart: 50 })] });
    expect(place(after(near, trimStart(near, id(2), 0)), 2)).toEqual([60, 70, 40]);
  });

  test("counts the source at the clip's speed", () => {
    const project = make({
      footage: [clip(1, 100, 50, { trimStart: 50, speedPercent: 150 })],
    });
    // 250 frames are left of the source from frame 50, which last 166 at 150%.
    expect(place(after(project, trimEnd(project, id(1), 900)), 1)).toEqual([100, 166, 50]);
    expect(place(after(project, trimStart(project, id(1), 0)), 1)).toEqual([67, 83, 0]);
    expect(place(after(project, trimStart(project, id(1), 111)), 1)).toEqual([111, 39, 66]);
  });

  test("a graphic and a picture can be stretched as far as there is room", () => {
    const project = make({
      graphics: [title(10, 100, 90), title(11, 2000, 90, { trimStart: 30 })],
      footage: [clip(1, 100, 150, { source: { type: "media", mediaId: photo.id } })],
    });
    expect(place(after(project, trimEnd(project, id(10), 1500)), 10)).toEqual([100, 1400, 0]);
    expect(place(after(project, trimEnd(project, id(10), 5000)), 10)).toEqual([100, 1900, 0]);
    expect(place(after(project, trimStart(project, id(10), 0)), 10)).toEqual([0, 190, 0]);
    expect(place(after(project, trimStart(project, id(11), 1980)), 11)).toEqual([1980, 110, 10]);
    expect(place(after(project, trimEnd(project, id(1), 9000)), 1)).toEqual([100, 8900, 0]);
    expect(place(after(project, trimStart(project, id(1), 130)), 1)).toEqual([130, 120, 0]);
  });

  test("shortens fades that no longer fit", () => {
    const project = make({ footage: [clip(1, 0, 60, { fadeIn: 20, fadeOut: 30 })] });
    const trimmed = find(after(project, trimEnd(project, id(1), 40)), 1);
    expect([trimmed?.fadeIn, trimmed?.fadeOut]).toEqual([10, 30]);
    const short = find(after(project, trimEnd(project, id(1), 12)), 1);
    expect([short?.fadeIn, short?.fadeOut]).toEqual([0, 12]);
  });

  test("changes nothing when the edge stays, or the clip is gone", () => {
    const project = make({ footage: [clip(1, 0, 60)] });
    expect(trimEnd(project, id(1), 60)).toBeUndefined();
    expect(trimStart(project, id(1), 0)).toBeUndefined();
    expect(trimEnd(project, id(99), 60)).toBeUndefined();
  });
});

describe("splitting", () => {
  const project = make({
    graphics: [title(10, 0, 90)],
    footage: [clip(1, 0, 60), clip(2, 60, 60)],
  });

  test("cuts the named clips at the playhead, as one step", () => {
    const request = splitAt(project, [id(1), id(10), id(2)], 30);
    expect(request?.label).toBe("Split clips");
    const split = after(project, request);
    expect(place(split, 1)).toEqual([0, 30, 0]);
    expect(place(split, 10)).toEqual([0, 30, 0]);
    expect(split.tracks[1]?.clips.map(({ start }) => start).sort((a, b) => a - b)).toEqual([
      ...[0, 30, 60],
    ]);
  });

  test("cuts nothing at an edge or outside", () => {
    for (const at of [0, 60, 200]) expect(splitAt(project, [id(1)], at)).toBeUndefined();
    expect(splitAt(project, [id(1)], 59)?.label).toBe("Split clip");
  });

  test("does not cut where two clips mix", () => {
    const joined = make({
      footage: [clip(1, 0, 90), clip(2, 75, 60, { transitionIn: { matte: id(710), length: 15 } })],
    });
    for (const at of [75, 80, 89]) expect(splitAt(joined, [id(1), id(2)], at)).toBeUndefined();
    after(joined, splitAt(joined, [id(1)], 74));
    after(joined, splitAt(joined, [id(2)], 90));
  });
});

describe("deleting and closing gaps", () => {
  const project = make({
    graphics: [title(10, 200, 50)],
    footage: [clip(1, 0, 60), clip(2, 60, 60), clip(3, 150, 50), clip(4, 260, 40)],
  });

  test("deleting leaves the gap", () => {
    const request = deleteClips(project, [id(2)]);
    expect(request?.label).toBe("Delete clip");
    const left = after(project, request);
    expect([1, 2, 3, 4].map((n) => place(left, n)?.[0])).toEqual([0, undefined, 150, 260]);
    expect(deleteClips(project, [id(1), id(10)])?.label).toBe("Delete 2 clips");
    expect(deleteClips(project, [id(99)])).toBeUndefined();
  });

  test("deleting ends the transition of the clip after it", () => {
    const joined = make({
      footage: [clip(1, 0, 90), clip(2, 75, 60, { transitionIn: { matte: id(710), length: 15 } })],
    });
    expect(find(after(joined, deleteClips(joined, [id(1)])), 2)?.transitionIn).toBeNull();
  });

  test("closing a gap moves only the later clips on that track, in one step", () => {
    const request = closeGap(project, FOOTAGE, 130);
    expect(request?.label).toBe("Close gap");
    expect(request?.edits).toHaveLength(2);
    const closed = after(project, request);
    expect([1, 2, 3, 4, 10].map((n) => place(closed, n)?.[0])).toEqual([0, 60, 120, 230, 200]);
  });

  test("a gap can also be at the start, but not in or after a clip", () => {
    const late = make({ footage: [clip(1, 30, 60), clip(2, 100, 20)] });
    const closed = after(late, closeGap(late, FOOTAGE, 0));
    expect([place(closed, 1)?.[0], place(closed, 2)?.[0]]).toEqual([0, 70]);
    expect(closeGap(late, FOOTAGE, 50)).toBeUndefined();
    expect(closeGap(late, FOOTAGE, 500)).toBeUndefined();
    expect(closeGap(late, id(99), 0)).toBeUndefined();
  });

  test("lists the gaps between clips, in whatever order they are stored", () => {
    expect(gapsOf([clip(3, 150, 50), clip(1, 30, 60), clip(2, 90, 40)])).toEqual([
      { start: 0, end: 30 },
      { start: 130, end: 150 },
    ]);
    expect(gapsOf([])).toEqual([]);
  });
});

describe("speed and fades", () => {
  test("a change of speed keeps the clip's start and what it shows", () => {
    const project = make({ footage: [clip(1, 40, 100, { trimStart: 10 })] });
    const fast = find(after(project, changeSpeed(project, id(1), 200)), 1);
    expect(fast).toMatchObject({ start: 40, length: 50, trimStart: 10, speedPercent: 200 });
    const slow = find(after(project, changeSpeed(project, id(1), 50)), 1);
    expect(slow).toMatchObject({ start: 40, length: 200, trimStart: 10, speedPercent: 50 });
  });

  test("a slower clip stops at the next one, and a faster one keeps its fades within it", () => {
    const project = make({
      footage: [clip(1, 0, 100, { fadeIn: 40, fadeOut: 40 }), clip(2, 130, 50)],
    });
    expect(place(after(project, changeSpeed(project, id(1), 50)), 1)).toEqual([0, 130, 0]);
    const fast = find(after(project, changeSpeed(project, id(1), 200)), 1);
    expect([fast?.fadeIn, fast?.fadeOut]).toEqual([10, 40]);
  });

  test("knows when the next clip leaves a slower one without its end", () => {
    const cut = (project: Project, percent: number) => {
      const changed = after(project, changeSpeed(project, id(1), percent));
      const found = endCutOff(project, id(1), percent);
      return found === undefined ? "whole" : isCutOffAt(changed, id(1), found);
    };
    const close = make({ footage: [clip(1, 0, 100, { trimStart: 10 }), clip(2, 100, 50)] });
    expect(cut(close, 50)).toBe(true);
    expect(cut(close, 95)).toBe(true);
    expect(cut(close, 100)).toBe("whole");
    expect(cut(close, 200)).toBe("whole");
    // Also from fast to less fast.
    const fast = make({ footage: [clip(1, 0, 50, { speedPercent: 200 }), clip(2, 50, 50)] });
    expect(cut(fast, 150)).toBe(true);
    // With just enough room, and with nothing behind, not even for a file that is shown to its end.
    const roomy = make({ footage: [clip(1, 0, 100), clip(2, 200, 50)] });
    expect(cut(roomy, 50)).toBe("whole");
    expect(cut(roomy, 49)).toBe(true);
    const whole = make({ footage: [clip(1, 0, 300)] });
    for (const percent of [10, 33, 70, 99]) expect(cut(whole, percent)).toBe("whole");
  });

  test("an end is cut off only as long as the clip is as it was left, and the next is behind it", () => {
    const project = make({ footage: [clip(1, 0, 100), clip(2, 100, 50)] });
    const end = endCutOff(project, id(1), 50) ?? 0;
    const slow = after(project, changeSpeed(project, id(1), 50));
    expect(isCutOffAt(slow, id(1), end)).toBe(true);
    expect(isCutOffAt(after(slow, moveClips(slow, [id(2)], 60)), id(1), end)).toBe(false);
    expect(isCutOffAt(after(slow, deleteClips(slow, [id(2)])), id(1), end)).toBe(false);
    // What the user takes away is not cut off by the next clip.
    const shorter = after(slow, trimEnd(slow, id(1), 80));
    const near = after(shorter, moveClips(shorter, [id(2)], -20));
    expect(find(near, 2)?.start).toBe(80);
    expect(isCutOffAt(near, id(1), end)).toBe(false);
  });

  test("a clip of a whole file can have any speed", () => {
    const project = make({ footage: [clip(1, 0, 300)] });
    for (const percent of [10, 33, 70, 99, 101, 130, 317, 1000]) {
      const changed = find(after(project, changeSpeed(project, id(1), percent)), 1);
      expect(changed).toMatchObject({ start: 0, speedPercent: percent });
    }
    expect(changeSpeed(project, id(1), 100)).toBeUndefined();
    expect(find(after(project, changeSpeed(project, id(1), 5000)), 1)?.speedPercent).toBe(1000);
  });

  test("two fades never add up to more than the clip", () => {
    const project = make({ footage: [clip(1, 0, 60, { fadeOut: 20 })] });
    expect(find(after(project, changeFade(project, id(1), "fadeIn", 15)), 1)?.fadeIn).toBe(15);
    expect(find(after(project, changeFade(project, id(1), "fadeIn", 90)), 1)?.fadeIn).toBe(40);
    expect(changeFade(project, id(1), "fadeOut", 20)).toBeUndefined();
    expect(changeFade(project, id(1), "fadeOut", 10)?.label).toBe("Change fade out");
  });
});

describe("finding a place for something new", () => {
  const project = make({
    graphics: [title(10, 0, 50), title(11, 100, 50)],
    footage: [clip(1, 0, 60)],
  });

  test("is at the playhead on the topmost track with room", () => {
    expect(freePlace(project, "graphics", 50, 50)).toEqual({ trackId: GRAPHICS, start: 50 });
    const two = structuredClone(project);
    two.tracks.push(track(id(904), "graphics", [title(12, 300, 20)]));
    expect(freePlace(two, "graphics", 10, 90)).toEqual({ trackId: id(904), start: 10 });
    expect(freePlace(two, "graphics", 280, 50)).toEqual({ trackId: GRAPHICS, start: 280 });
  });

  test("is a new track above when no track has room", () => {
    expect(freePlace(project, "graphics", 10, 90)).toEqual({ newTrackAt: 3, start: 10 });
    expect(freePlace(project, "footage", 10, 90)).toEqual({ newTrackAt: 2, start: 10 });
    const none = { ...project, tracks: project.tracks.slice(0, 2) };
    expect(freePlace(none, "graphics", 10, 90)).toEqual({ newTrackAt: 2, start: 10 });
  });

  test("leaves the places alone where something is being made", () => {
    const taken = [{ trackId: GRAPHICS, start: 200, length: 60 }];
    expect(freePlace(project, "graphics", 230, 40, taken)).toEqual({ newTrackAt: 3, start: 230 });
    expect(freePlace(project, "graphics", 260, 40, taken)).toEqual({
      ...{ trackId: GRAPHICS, start: 260 },
    });
  });

  test("a dropped clip goes to the free place nearest to the pointer", () => {
    const clips = [clip(1, 50, 50), clip(2, 120, 50)];
    expect(nearestStart(clips, 200, 30)).toBe(200);
    expect(nearestStart(clips, 60, 30)).toBe(20);
    expect(nearestStart(clips, 95, 20)).toBe(100);
    expect(nearestStart(clips, 100, 30)).toBe(170);
    expect(nearestStart(clips, -40, 30)).toBe(0);
    expect(nearestStart([...clips, { start: 0, length: 50 }], -40, 30)).toBe(170);
  });

  test("a new clip shows the whole file, or a picture for five seconds", () => {
    expect(clipFor(film, 30, { num: 30, den: 1 })).toMatchObject({ start: 30, length: 300 });
    expect(clipFor(photo, 0, { num: 25, den: 1 })).toMatchObject({ start: 0, length: 125 });
  });
});

/** Numbers that look random and are the same in every run. */
function dice(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

test("no gesture asks for anything that the app would refuse", () => {
  const roll = dice(7);
  for (let round = 0; round < 40; round++) {
    const footage: Clip[] = [];
    for (let start = roll(40), n = 1; n < 7; n++) {
      const speedPercent = 50 + roll(200);
      const length = 5 + roll(60);
      const before = footage.at(-1);
      const meets = before !== undefined && before.start + before.length === start;
      const mix = meets && length > 20 && before.length > 20 ? 1 + roll(9) : 0;
      footage.push(
        clip(n, start - (roll(2) ? mix : 0), length, {
          ...{ speedPercent, trimStart: roll(50), fadeIn: roll(3), fadeOut: roll(3) },
          transitionIn: mix ? { matte: id(710), length: mix } : null,
        }),
      );
      const last = footage.at(-1);
      start = (last?.start ?? 0) + length + (roll(2) ? roll(30) : 0);
    }
    let project = make({ footage, graphics: [title(10, roll(50), 90)] });
    // The project that the gestures start from has to be a good one.
    applyEdits({ project, graphics: [] }, { label: "", edits: [] });
    for (let step = 0; step < 25; step++) {
      const clips = project.tracks.flatMap((one) => one.clips);
      const any = () => clips[roll(clips.length)]?.id ?? "";
      const at = roll(500) - 20;
      const gestures = [
        () => moveClips(project, [any()], roll(300) - 150, roll(3) - 1),
        () => moveClips(project, [any(), any(), any()], roll(300) - 150),
        () => trimStart(project, any(), at),
        () => trimEnd(project, any(), at),
        () => splitAt(project, [any(), any()], Math.max(0, at)),
        () => closeGap(project, FOOTAGE, Math.max(0, at)),
        () => changeSpeed(project, any(), 10 + roll(400)),
        () => changeFade(project, any(), roll(2) ? "fadeIn" : "fadeOut", roll(80)),
        () => (clips.length > 4 ? deleteClips(project, [any()]) : undefined),
      ];
      const request = gestures[roll(gestures.length)]?.();
      project = after(project, request);
    }
  }
});
