import { expect, test } from "vitest";
import { applyEdits, type Document, findProblems } from "./fake-edits.ts";
import type { Clip, Edit, Graphic, Track } from "./real-app.ts";

const clip = (changes: Partial<Clip> & { id: string }): Clip => ({
  source: { type: "media", mediaId: "video" },
  start: 0,
  length: 60,
  trimStart: 0,
  speedPercent: 100,
  volumePercent: 100,
  fadeIn: 0,
  fadeOut: 0,
  fit: "cover",
  transitionIn: null,
  ...changes,
});
const track = (id: string, kind: Track["kind"], clips: Clip[] = []): Track => ({
  ...{ id, kind, name: id, muted: false, hidden: false, clips },
});
const title: Graphic = {
  formatVersion: 1,
  id: "title",
  name: "Title",
  engine: { id: "hyperframes", version: "0.1.0" },
  length: 90,
  settings: [
    { id: "headline", label: "Headline", group: "text", type: "text", default: "Hello" },
    { id: "logo", label: "Logo", group: "other", type: "image", default: null },
  ],
  values: {},
  editedByHand: [],
};
/** Music at the back; two clips of footage with a gap between them; a title in front. */
const document = (): Document => ({
  project: {
    formatVersion: 1,
    id: "project",
    name: "Launch",
    frameRate: { num: 30, den: 1 },
    sizes: [{ id: "16x9", width: 1920, height: 1080 }],
    tracks: [
      track("music", "sound"),
      track("footage", "footage", [clip({ id: "a" }), clip({ id: "b", start: 100 })]),
      track("graphics", "graphics", [
        clip({ id: "t", source: { type: "graphic", graphicId: "title" } }),
      ]),
    ],
    media: [
      { id: "video", file: "media/video.mp4", kind: "video", length: 300, hasAudio: true },
      { id: "logo", file: "media/logo.png", kind: "image", hasAudio: false },
    ],
  },
  graphics: [title, { ...title, id: "copy" }],
});

const apply = (...edits: Edit[]) => applyEdits(document(), { label: "Test", edits });
const refusal = (...edits: Edit[]) => {
  try {
    apply(...edits);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("The edits were not refused");
};
const clipOf = ({ project }: Document, id: string) =>
  project.tracks.flatMap((track) => track.clips).find((clip) => clip.id === id);

test("every edit does what the project format says", () => {
  expect(apply({ type: "renameProject", name: "Spring" }).project.name).toBe("Spring");
  const sizes = [{ id: "1x1", width: 1080, height: 1080 }];
  expect(apply({ type: "setSizes", sizes }).project.sizes).toEqual(sizes);

  const trackNames = (edit: Edit) => apply(edit).project.tracks.map((track) => track.id);
  const { clips: _, ...voice } = track("voice", "sound");
  expect(trackNames({ type: "addTrack", index: 1, track: { ...voice, clips: [] } })).toEqual([
    ...["music", "voice", "footage", "graphics"],
  ]);
  expect(trackNames({ type: "removeTrack", trackId: "footage" })).toEqual(["music", "graphics"]);
  expect(trackNames({ type: "moveTrack", trackId: "music", index: 2 })).toEqual([
    ...["footage", "graphics", "music"],
  ]);
  const hidden = apply({ type: "updateTrack", trackId: "footage", hidden: true });
  expect(hidden.project.tracks[1]).toMatchObject({ name: "footage", muted: false, hidden: true });

  const item = { id: "new", file: "media/new.png", kind: "image", hasAudio: false } as const;
  expect(apply({ type: "addMedia", item }).project.media[2]).toEqual(item);
  expect(apply({ type: "removeMedia", mediaId: "logo" }).project.media).toHaveLength(1);

  // What may be left out gets its default.
  const { id, source, start, length } = clip({ id: "c", start: 200 });
  const added = apply({
    ...{ type: "addClip", trackId: "footage", clip: { id, source, start, length } },
  });
  expect(clipOf(added, "c")).toEqual(clip({ id: "c", start: 200 }));
  expect(clipOf(apply({ type: "removeClip", clipId: "a" }), "a")).toBeUndefined();

  const moved = apply({ type: "moveClip", clipId: "a", trackId: "music", start: 30 });
  expect(moved.project.tracks[0]?.clips).toEqual([clip({ id: "a", start: 30 })]);
  expect(moved.project.tracks[1]?.clips).toEqual([clip({ id: "b", start: 100 })]);

  const trimmed = apply({ type: "trimClip", clipId: "a", start: 15, length: 45, trimStart: 15 });
  expect(clipOf(trimmed, "a")).toEqual(clip({ id: "a", start: 15, length: 45, trimStart: 15 }));
  const updated = apply({ type: "updateClip", clipId: "a", speedPercent: 150, fadeOut: 12 });
  expect(clipOf(updated, "a")).toEqual(clip({ id: "a", speedPercent: 150, fadeOut: 12 }));

  const transition = { matte: "title", length: 15 };
  const joined = apply(
    { type: "moveClip", clipId: "b", trackId: "footage", start: 60 },
    { type: "setTransition", clipId: "b", transition },
  );
  expect(clipOf(joined, "b")?.transitionIn).toEqual(transition);

  const pointed = apply({ type: "setClipGraphic", clipId: "t", graphicId: "copy" });
  expect(clipOf(pointed, "t")?.source).toEqual({ type: "graphic", graphicId: "copy" });

  const headline = { graphicId: "title", settingId: "headline" };
  const chosen = { ...title, values: { headline: "Hi" }, editedByHand: ["headline"] };
  const set: Edit = { type: "setGraphicValue", ...headline, value: "Hi" };
  expect(apply(set).graphics[0]).toEqual(chosen);
  expect(apply(set, { type: "resetGraphicValue", ...headline }).graphics[0]).toEqual(title);
});

test("a split follows the table in the project format", () => {
  const before = clip({
    ...{ id: "b", start: 30, length: 90, trimStart: 10, speedPercent: 150, fadeIn: 40 },
    ...{ fadeOut: 12, transitionIn: { matte: "title", length: 15 } },
  });
  const result = apply(
    { type: "trimClip", clipId: "a", start: 0, length: 30, trimStart: 0 },
    { type: "removeClip", clipId: "b" },
    { type: "addClip", trackId: "footage", clip: before },
    { type: "splitClip", clipId: "b", at: 61, newClipId: "c" },
  );
  expect(clipOf(result, "b")).toEqual({ ...before, length: 31, fadeIn: 31, fadeOut: 0 });
  expect(clipOf(result, "c")).toEqual({
    ...before,
    ...{ id: "c", start: 61, length: 59, trimStart: 56, fadeIn: 0, transitionIn: null },
  });
  expect(refusal({ type: "splitClip", clipId: "a", at: 60, newClipId: "c" })).toMatch(/inside/);
});

test("refuses what would break the project, and changes nothing", () => {
  const before = document();
  const overlap: Edit = { type: "moveClip", clipId: "b", trackId: "footage", start: 59 };
  expect(() => applyEdits(before, { label: "Move", edits: [overlap] })).toThrow(/overlap/);
  expect(before).toEqual(document());

  expect(refusal({ type: "removeClip", clipId: "nothing" })).toMatch(/no longer there/);
  expect(refusal({ type: "removeMedia", mediaId: "video" })).toMatch(/still used/);
  const logo: Edit = {
    ...{ type: "setGraphicValue", graphicId: "title", settingId: "logo", value: "media/logo.png" },
  };
  expect(refusal(logo, { type: "removeMedia", mediaId: "logo" })).toMatch(/still used/);
  expect(refusal({ type: "updateClip", clipId: "a", speedPercent: 501 })).toMatch(/past the end/);
  expect(refusal({ type: "updateClip", clipId: "a", speedPercent: 9 })).toMatch(/speed/);
  expect(refusal({ type: "updateClip", clipId: "a", volumePercent: 201 })).toMatch(/volume/);
  expect(refusal({ type: "updateClip", clipId: "a", fadeIn: 61 })).toMatch(/fades/);
  expect(
    refusal({ type: "moveClip", clipId: "t", trackId: "music", start: 0 }),
    "a graphic on a sound track",
  ).toMatch(/track/);
});

test("the state between two edits of one request may break a rule", () => {
  const swapped = apply(
    { type: "moveClip", clipId: "a", trackId: "footage", start: 100 },
    { type: "moveClip", clipId: "b", trackId: "footage", start: 0 },
  );
  expect(clipOf(swapped, "a")?.start).toBe(100);
});

test("reports a clip that runs past its graphic, or whose graphic is gone", () => {
  expect(findProblems(document())).toEqual([]);
  const long = apply({ type: "trimClip", clipId: "t", start: 0, length: 120, trimStart: 0 });
  expect(findProblems(long)).toEqual([
    { path: "tracks[2].clips[0].length", message: expect.stringMatching(/last frame/) },
  ]);
  const lost = apply({ type: "setClipGraphic", clipId: "t", graphicId: "nothing" });
  expect(findProblems(lost)).toEqual([
    { path: "tracks[2].clips[0].source", message: expect.stringMatching(/missing/) },
  ]);
});
