import { expect, test } from "vitest";
import { applyEdits } from "../../../apps/desktop/src/fake-edits.ts";
import titleFile from "../../../crates/mw-project/tests/fixtures/launch-video/graphics/title-a1b2/graphic.json";
import wipeFile from "../../../crates/mw-project/tests/fixtures/launch-video/graphics/wipe-c3d4/graphic.json";
import launchVideo from "../../../crates/mw-project/tests/fixtures/launch-video/motionwright.json";
import { cases } from "../../../docs/agreements/fixtures/edits.json";
import { type Content, preview, withEdits } from "./preview.ts";
import type { Edit, EditRequest, Graphic, Project } from "./types.ts";

const start = (): Content => ({
  project: structuredClone(launchVideo) as unknown as Project,
  graphics: structuredClone([titleFile, wipeFile]) as unknown as Graphic[],
});
/** The order of the clips on a track says nothing. */
const inOrder = ({ project, graphics }: Content): Content => ({
  graphics,
  project: {
    ...project,
    tracks: project.tracks.map((track) => ({
      ...track,
      clips: track.clips.toSorted((a, b) => a.id.localeCompare(b.id)),
    })),
  },
});

test.each(cases.filter(({ accepted }) => accepted))("shows what comes of: $name", (one) => {
  const request = one.request as unknown as EditRequest;
  const before = start();
  const shown = withEdits(before, request.edits);
  expect(inOrder(shown)).toEqual(inOrder(applyEdits(start(), request)));
  // What was there is left as it was, for whoever still shows it.
  expect(before).toEqual(start());
});

test("an edit that is in the project already changes nothing more", () => {
  for (const { request, accepted } of cases) {
    const { edits } = request as unknown as EditRequest;
    // A track that is moved twice goes to the same place, but a reset and a value are no pair.
    if (!accepted) continue;
    const once = withEdits(start(), edits);
    expect(inOrder(withEdits(once, edits))).toEqual(inOrder(once));
  }
});

test("what an edit does not touch stays the very same", () => {
  const { project, graphics } = start();
  const clip = project.tracks[0]?.clips[0];
  const track = project.tracks[0];
  if (!clip || !track) throw new Error("There is no clip.");
  const edits: Edit[] = [{ type: "updateClip", clipId: clip.id, volumePercent: 7 }];
  const next = withEdits({ project, graphics }, edits);
  expect(next.graphics).toBe(graphics);
  expect(next.project.media).toBe(project.media);
  expect(next.project.tracks[1]).toBe(project.tracks[1]);
  expect(next.project.tracks[0]).not.toBe(track);
  expect(preview(project, [])).toBe(project);
});

test("passes over what is not there", () => {
  const gone = crypto.randomUUID();
  const edits: Edit[] = [
    { type: "removeClip", clipId: gone },
    { type: "moveClip", clipId: gone, trackId: gone, start: 3 },
    { type: "splitClip", clipId: gone, at: 3, newClipId: crypto.randomUUID() },
    { type: "removeTrack", trackId: gone },
    { type: "moveTrack", trackId: gone, index: 0 },
    { type: "setGraphicValue", graphicId: gone, settingId: "headline", value: "Hey" },
    { type: "addClip", trackId: gone, clip: launchVideo.tracks[0]?.clips[0] as never },
  ];
  expect(inOrder(withEdits(start(), edits))).toEqual(inOrder(start()));
});
