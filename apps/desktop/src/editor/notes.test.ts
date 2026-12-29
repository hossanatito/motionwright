import { expect, test } from "vitest";
import { createFakeApp } from "../fake-app.ts";
import type { MediaView, ProjectState } from "../real-app.ts";
import { missingMedia, notesFor } from "./notes.ts";

const nothing = { views: {}, failures: {}, clipProblems: {}, copying: [] };
async function launch(problems: ProjectState["problems"] = []) {
  const app = createFakeApp();
  const open = await app.chooseProject();
  if (!open) throw new Error("There is no project.");
  const clips = open.project.tracks.flatMap((track, t) =>
    track.clips.map((clip, c) => ({ clip, path: `tracks[${t}].clips[${c}]` })),
  );
  const find = (type: "media" | "graphic") => {
    const found = clips.find(({ clip }) => clip.source.type === type);
    if (!found) throw new Error("There is no such clip.");
    return found;
  };
  return { open: { ...open, problems }, media: find("media"), graphic: find("graphic") };
}

test("says on a clip that its file is missing, and in the library too", async () => {
  const { media } = await launch();
  const message = "The video clip.mp4 is missing.";
  const { open } = await launch([{ path: `${media.path}.source`, message }]);
  expect(notesFor({ ...nothing, open })[media.clip.id]).toEqual({ tone: "problem", text: message });
  expect([...missingMedia(open).values()]).toEqual([message]);
});

test("a graphic that holds its last frame is no problem", async () => {
  const { graphic } = await launch();
  const { open } = await launch([{ path: `${graphic.path}.length`, message: "Too long." }]);
  expect(notesFor({ ...nothing, open })[graphic.clip.id]?.tone).toBe("quiet");
  expect(missingMedia(open).size).toBe(0);
});

test("what is wrong counts more than what is being made", async () => {
  const { open, media, graphic } = await launch();
  const { source } = media.clip;
  const views = {
    [source.type === "media" ? source.mediaId : ""]: { preparing: true } as MediaView,
  };
  const copying = [graphic.clip.id];
  const quiet = notesFor({ ...nothing, open, views, copying });
  expect(quiet[media.clip.id]).toEqual({ tone: "quiet", text: "Getting ready…" });
  expect(quiet[graphic.clip.id]?.tone).toBe("quiet");
  const drawn = graphic.clip.source;
  const failures = { [drawn.type === "graphic" ? drawn.graphicId : ""]: "It took too long." };
  const clipProblems = { [media.clip.id]: "It cannot be played." };
  const loud = notesFor({ open, views, copying, failures, clipProblems });
  expect(loud[graphic.clip.id]).toEqual({ tone: "problem", text: "It took too long." });
  expect(loud[media.clip.id]).toEqual({ tone: "problem", text: "It cannot be played." });
});
