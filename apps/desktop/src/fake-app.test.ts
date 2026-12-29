// @vitest-environment node
// Vitest cannot make an address for a sound in jsdom.
import { beforeEach, expect, test, vi } from "vitest";
import { createFakeApp, type FakeApp } from "./fake-app.ts";
import { type App, type ProjectState, realApp } from "./real-app.ts";

const LAUNCH = "C:\\Users\\You\\Documents\\MotionWright\\My launch video";

let app: FakeApp;
beforeEach(() => {
  app = createFakeApp({ pace: 0 });
});

/** Everything an event says from now on. */
async function heard<Name extends keyof App & `on${string}`>(name: Name) {
  const listener = vi.fn();
  await app[name](listener);
  return () => listener.mock.calls.map(([payload]) => payload);
}
const clipsOf = (state: ProjectState, track: number) => state.project.tracks[track]?.clips ?? [];

test("has the methods of the real app, and one to send events", () => {
  const { send: _, ...methods } = app;
  expect(Object.keys(methods).sort()).toEqual(Object.keys(realApp).sort());
});

test("opens the launch video, which is the only recent project", async () => {
  expect(await app.recentProjects()).toEqual([
    { name: "My launch video", folder: LAUNCH, openedAt: expect.any(Number), missing: false },
  ]);
  const state = await app.openProject(LAUNCH);
  expect(state).toMatchObject({ folder: LAUNCH, problems: [], undo: null, redo: null });
  expect(state.project.tracks.map((track) => track.name)).toEqual([
    ...["Footage", "Graphics", "Music"],
  ]);
  expect(state.graphics.map((graphic) => graphic.name)).toEqual(["Title", "Wipe"]);
  await expect(app.openProject("C:\\nowhere")).rejects.toThrow("There is no project");
});

test("makes a new project with four empty tracks, in the asked shape", async () => {
  const { folder, project } = await app.createProject("Spring", "tall");
  expect(folder).toMatch(/\\Spring$/);
  expect(project.sizes).toEqual([{ id: "9x16", width: 1080, height: 1920 }]);
  expect(project.tracks.map(({ name, kind, clips }) => [name, kind, clips.length])).toEqual([
    ["Music", "sound", 0],
    ["Voice", "sound", 0],
    ["Footage", "footage", 0],
    ["Graphics", "graphics", 0],
  ]);
  const again = await app.createProject("Spring", "wide");
  expect(again.folder).toMatch(/\\Spring 2$/);
  expect((await app.recentProjects()).map((recent) => recent.folder)).toEqual([
    ...[again.folder, folder, LAUNCH],
  ]);
});

test("needs an open project for work on one", async () => {
  await app.openProject(LAUNCH);
  await app.closeProject();
  await expect(app.undo()).rejects.toThrow("No project is open.");
  await expect(app.chooseMedia()).rejects.toThrow("No project is open.");
});

test("edits, undoes and redoes, with a higher revision each time", async () => {
  const changes = await heard("onProjectChanged");
  const saves = await heard("onSaveChanged");
  const opened = await app.openProject(LAUNCH);
  const edited = await app.applyEdit({
    label: "Rename",
    edits: [{ type: "renameProject", name: "Spring" }],
  });
  expect(edited).toMatchObject({ project: { name: "Spring" }, undo: "Rename", redo: null });
  const undone = await app.undo();
  expect(undone).toMatchObject({ project: opened.project, undo: null, redo: "Rename" });
  const redone = await app.redo();
  expect(redone).toMatchObject({ project: { name: "Spring" }, undo: "Rename", redo: null });

  const states = [opened, edited, undone, redone];
  expect(changes()).toEqual(states);
  const revisions = states.map((state) => state.revision);
  expect(revisions).toEqual(revisions.toSorted((a, b) => a - b));
  expect(new Set(revisions).size).toBe(4);
  await vi.waitFor(() => expect(saves().at(-1)).toEqual({ state: "saved" }));
  expect(saves()[0]).toEqual({ state: "saving" });

  // With nothing left to redo, nothing changes.
  expect(await app.redo()).toEqual(redone);
});

test("a refused edit changes nothing and says why", async () => {
  const opened = await app.openProject(LAUNCH);
  const clipId = crypto.randomUUID();
  const lost = app.applyEdit({ label: "Delete", edits: [{ type: "removeClip", clipId }] });
  await expect(lost).rejects.toThrow("no longer there");
  expect((await app.undo()).project).toEqual(opened.project);
});

test("a screen that changes what it was given changes nothing here", async () => {
  const state = await app.openProject(LAUNCH);
  const untouched = structuredClone(state);
  state.project.tracks.length = 0;
  expect((await app.undo()).project).toEqual(untouched.project);
});

test("adds a graphic from each template, as one step", async () => {
  const templates = await app.graphicTemplates();
  expect(templates.map(({ name, seconds }) => [name, seconds])).toEqual([
    ["Opening title", 4],
    ["Name label", 4],
    ["Call-out", 3],
    ["End card", 4],
  ]);
  const { project } = await app.createProject("Spring", "wide");
  const track = project.tracks[3]?.id ?? "";
  let start = 0;
  for (const { id, name, seconds } of templates) {
    const state = await app.addGraphic(id, track, start);
    const graphic = state.graphics.at(-1);
    expect(graphic).toMatchObject({ name, length: seconds * 30 });
    expect(graphic?.settings[0]?.type).toBe(name === "End card" ? "image" : "text");
    expect(clipsOf(state, 3).at(-1)).toMatchObject({
      source: { type: "graphic", graphicId: graphic?.id },
      ...{ start, length: seconds * 30, fadeOut: 12 },
    });
    start += seconds * 30;
  }
  expect((await app.undo()).project.tracks[3]?.clips).toHaveLength(3);
});

test("a copied graphic is there at once, and is not a step of its own", async () => {
  const opened = await app.openProject(LAUNCH);
  const changes = await heard("onProjectChanged");
  const title = opened.graphics[0];
  const copy = await app.copyGraphic(title?.id ?? "");
  expect(changes().at(-1)).toMatchObject({ undo: null, graphics: [{}, {}, { id: copy }] });

  const clip = clipsOf(opened, 1)[0]?.id ?? "";
  const pointed = await app.applyEdit({
    label: "Type",
    edits: [
      { type: "setClipGraphic", clipId: clip, graphicId: copy },
      { type: "setGraphicValue", graphicId: copy, settingId: "headline", value: "Hi" },
    ],
  });
  expect(pointed.graphics[0]).toEqual(title);
  expect(pointed.graphics[2]?.values.headline).toBe("Hi");
  const undone = await app.undo();
  expect(undone.project).toEqual(opened.project);
  expect(undone.graphics[2]?.values).toEqual(title?.values);
});

test("imports files and tells how each one goes", async () => {
  await app.createProject("Spring", "wide");
  const imports = await heard("onImportChanged");
  const files = ["C:\\Videos\\talk.MP4", "/home/you/song.wav", "logo.png", "talk.mp4", "notes.txt"];
  await app.importMedia(files);
  const ends = () => imports().filter(({ state }) => state === "done" || state === "failed");
  await vi.waitFor(() => expect(ends()).toHaveLength(5));

  expect(
    imports()
      .filter(({ file }) => file === files[0])
      .map(({ state }) => state),
  ).toEqual(["copying", "copying", "preparing", "preparing", "done"]);
  expect(ends().at(-1)).toMatchObject({ file: "notes.txt", state: "failed" });

  const state = await app.applyEdit({ label: "Nothing", edits: [] });
  expect(state.project.media.map(({ file, kind }) => [file, kind])).toEqual([
    ["media/talk.MP4", "video"],
    ["media/song.wav", "audio"],
    ["media/logo.png", "image"],
    ["media/talk 2.mp4", "video"],
  ]);
  expect(ends().map((end) => end.mediaId)).toEqual([
    ...state.project.media.map(({ id }) => id),
    undefined,
  ]);
});

test("gives each kind of file what it can show", async () => {
  const { project } = await app.openProject(LAUNCH);
  const [video, music, logo] = project.media.map(({ id }) => id) as [string, string, string];
  expect(await app.mediaView(video)).toEqual({
    videoUrl: expect.stringMatching(/clip\.mp4/),
    pictureUrl: null,
    strip: { url: expect.stringMatching(/^data:image/), everyFrames: 30, width: 213, height: 120 },
    peaksUrl: expect.any(String),
  });
  expect(await app.mediaView(music)).toMatchObject({ videoUrl: null, pictureUrl: null });
  expect(await app.mediaView(logo)).toEqual({
    ...{ videoUrl: null, pictureUrl: expect.stringMatching(/logo\.png/) },
    ...{ strip: null, peaksUrl: null },
  });

  // Music of 300 frames is 10 seconds: 1000 hundredths.
  const { peaksUrl } = await app.mediaView(music);
  const peaks = await (await fetch(peaksUrl ?? "")).bytes();
  expect(peaks).toHaveLength(1000);
  expect(peaks[0]).toBeGreaterThan(peaks[50] ?? 255);
});

test("gives a sound at a speed as a WAV file with a click each second of the source", async () => {
  const { project } = await app.openProject(LAUNCH);
  const [, music, logo] = project.media.map(({ id }) => id) as [string, string, string];
  const file = await (await fetch(await app.soundUrl(music, 200))).arrayBuffer();
  const view = new DataView(file);
  expect([view.getUint16(22, true), view.getUint32(24, true)]).toEqual([2, 48000]);
  // 10 seconds at 200% are 5: 4 bytes for each of 48,000 moments a second, after the header.
  expect(file.byteLength).toBe(44 + 5 * 48000 * 4);
  const loudest = (from: number, to: number) => {
    const sound = new Int16Array(file, 44 + from * 48000 * 4, (to - from) * 48000 * 2);
    return sound.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
  };
  expect(loudest(0.5, 0.55)).toBeGreaterThan(5000);
  expect(loudest(0.55, 1)).toBe(0);
  await expect(app.soundUrl(logo, 100)).rejects.toThrow("no sound");
});

test("a graphic's preview has a key for what it looks like", async () => {
  const { graphics } = await app.openProject(LAUNCH);
  const graphicId = graphics[0]?.id ?? "";
  const first = await app.prepareGraphic(graphicId);
  expect(decodeURIComponent(first.liveUrl)).toContain("Meet MotionWright");
  await app.applyEdit({
    label: "Type",
    edits: [{ type: "setGraphicValue", graphicId, settingId: "headline", value: "</script>" }],
  });
  const second = await app.prepareGraphic(graphicId);
  expect(second.key).not.toBe(first.key);
  // No words can end the page's script early.
  expect(decodeURIComponent(second.liveUrl).match(/<\/script>/g)).toHaveLength(1);
  await app.undo();
  expect(await app.prepareGraphic(graphicId)).toEqual(first);
});

test("exports, one at a time, and can be cancelled", async () => {
  await app.openProject(LAUNCH);
  const states = await heard("onExportChanged");
  await app.startExport({ scale: 2 });
  await expect(app.startExport({ scale: 1 })).rejects.toThrow("already");
  await vi.waitFor(() => expect(states().at(-1)?.state).toBe("done"));
  expect(new Set(states().map(({ state }) => state))).toEqual(
    new Set(["rendering", "combining", "done"]),
  );

  await app.startExport({ scale: 1 });
  await app.cancelExport();
  await vi.waitFor(() => expect(states().at(-1)).toEqual({ state: "cancelled" }));
  await expect(app.startExport({ scale: 3 })).rejects.toThrow("size");
});

test("is set up, unless a first launch is asked for", async () => {
  expect(await app.setupStatus()).toEqual({ state: "ready" });
  app = createFakeApp({ pace: 0, firstLaunch: true });
  const states = await heard("onSetupChanged");
  expect(await app.setupStatus()).toMatchObject({ state: "needed" });
  await app.startSetup();
  await vi.waitFor(() => expect(states().at(-1)).toEqual({ state: "ready" }));
  expect(new Set(states().map(({ state }) => state))).toEqual(
    new Set(["downloading", "checking", "ready"]),
  );
  expect(await app.setupStatus()).toEqual({ state: "ready" });
});

test("sends any event it is told to, until the listener stops", async () => {
  const listener = vi.fn();
  const stop = await app.onSaveChanged(listener);
  app.send("saveChanged", { state: "failed", reason: "The disk is full." });
  stop();
  app.send("saveChanged", { state: "saved" });
  expect(listener.mock.calls).toEqual([[{ state: "failed", reason: "The disk is full." }]]);
});
