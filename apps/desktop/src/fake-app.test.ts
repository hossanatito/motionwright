// @vitest-environment node
// Vitest cannot make an address for a sound in jsdom.
import { beforeEach, expect, test, vi } from "vitest";
import { createFakeApp, type FakeApp } from "./fake-app.ts";
import { type App, type ProjectState, realApp } from "./real-app.ts";
import { eventually } from "./test-patience.ts";

const LAUNCH = "C:\\Users\\You\\Documents\\MotionWright\\My launch video";

let app: FakeApp;
beforeEach(() => {
  app = createFakeApp({ pace: 0, renderPace: 0 });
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

test("a project that cannot be saved stays open, unless it is closed as it is", async () => {
  const { folder: other } = await app.createProject("Other", "wide");
  await app.openProject(LAUNCH);
  const saves = await heard("onSaveChanged");
  const reason = "The disk is full.";
  app.send("saveChanged", { state: "failed", reason });
  for (const leave of [
    () => app.closeProject(false),
    () => app.createProject("Spring", "wide"),
    () => app.openProject(other),
  ]) {
    await expect(leave()).rejects.toThrow(reason);
  }
  expect(await app.recentProjects()).toHaveLength(2);
  // Edits go on, and so does the failure.
  const edits = [{ type: "renameProject" as const, name: "Spring" }];
  await app.applyEdit({ label: "Rename", edits });
  await eventually(() =>
    expect(saves().slice(1)).toEqual([{ state: "saving" }, { state: "failed", reason }]),
  );

  await app.closeProject(true);
  await expect(app.undo()).rejects.toThrow("No project is open.");
  // What was not saved is there again.
  app.send("saveChanged", { state: "saved" });
  expect((await app.openProject(LAUNCH)).project.name).toBe("Spring");
  await app.closeProject(false);
});

test("acts out closing the app while the project cannot be saved", async () => {
  await app.openProject(LAUNCH);
  const blocked = await heard("onQuitBlocked");
  const saving = { reason: "The project is still being saved.", stillSaving: true };
  app.send("quitBlocked", saving);
  const failed = { reason: "The disk is full.", stillSaving: false };
  app.send("quitBlocked", failed);
  expect(blocked()).toEqual([saving, failed]);
  await app.quitBlockedShown();
  expect((await app.undo()).folder).toBe(LAUNCH);
  await app.quitWithoutSaving();
  await expect(app.undo()).rejects.toThrow("No project is open.");
});

test("acts out closing the app: it waits for the window, which may have a problem", async () => {
  await app.openProject(LAUNCH);
  const closing = await heard("onClosing");
  const blocked = await heard("onQuitBlocked");
  // Nobody asked yet.
  await app.readyToClose(1, "The words are too long.");
  await app.readyToClose(1, null);
  expect((await app.undo()).folder).toBe(LAUNCH);

  app.send("closing", { attempt: 1 });
  expect(closing()).toEqual([{ attempt: 1 }]);
  await app.readyToClose(1, "The words are too long.");
  // Only the first answer counts.
  await app.readyToClose(1, null);
  expect(blocked()).toEqual([{ reason: "The words are too long.", stillSaving: false }]);
  expect((await app.undo()).folder).toBe(LAUNCH);

  app.send("saveChanged", { state: "failed", reason: "The disk is full." });
  app.send("closing", { attempt: 2 });
  await app.readyToClose(2, null);
  expect(blocked()).toHaveLength(2);
  expect(blocked()[1]).toEqual({ reason: "The disk is full.", stillSaving: false });

  app.send("saveChanged", { state: "saved" });
  app.send("closing", { attempt: 3 });
  // This one is late, and nobody waits for it any more.
  await app.readyToClose(2, null);
  expect((await app.undo()).folder).toBe(LAUNCH);
  await app.readyToClose(3, null);
  expect(blocked()).toHaveLength(2);
  await expect(app.undo()).rejects.toThrow("No project is open.");
});

test("lists a graphic only while something uses it, or if it was copied just now", async () => {
  const { graphics, project } = await app.openProject(LAUNCH);
  const track = project.tracks[1]?.id ?? "";
  const names = (state: ProjectState) => state.graphics.map(({ name }) => name);
  expect(names(await app.addGraphic("end-card", track, 900, null))).toEqual([
    "Title",
    "Wipe",
    "End card",
  ]);
  expect(names(await app.undo())).toEqual(["Title", "Wipe"]);
  expect(names(await app.redo())).toEqual(["Title", "Wipe", "End card"]);
  await app.undo();
  await app.copyGraphic(graphics[0]?.id ?? "");
  expect(names(await app.undo())).toEqual(["Title", "Wipe", "Title"]);
  await app.closeProject(false);
  expect(names(await app.openProject(LAUNCH))).toEqual(["Title", "Wipe"]);
});

test("needs an open project for work on one", async () => {
  await app.openProject(LAUNCH);
  await app.closeProject(false);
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
  await eventually(() => expect(saves().at(-1)).toEqual({ state: "saved" }));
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
    const state = await app.addGraphic(id, track, start, null);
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

test("adds a graphic with its track, as one step", async () => {
  const { project } = await app.createProject("Spring", "wide");
  const id = crypto.randomUUID();
  const track = { id, kind: "graphics" as const, name: "Graphics 2", clips: [] };
  const state = await app.addGraphic("end-card", id, 40, { index: 4, track });
  expect(state.undo).toBe("Add end card");
  expect(state.project.tracks[4]).toMatchObject({ id, name: "Graphics 2", clips: [{ start: 40 }] });
  const undone = await app.undo();
  expect(undone).toMatchObject({ project, graphics: [], undo: null });

  const tooHigh = app.addGraphic("end-card", id, 40, { index: 5, track });
  await expect(tooHigh).rejects.toThrow("There is no such place for a track.");
  const another = app.addGraphic("end-card", project.tracks[3]?.id ?? "", 40, { index: 4, track });
  await expect(another).rejects.toThrow("That change could not be made.");
  expect((await app.undo()).project).toEqual(project);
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
  // Nothing shows the first one any more, so it is not listed until the step is undone.
  expect(pointed.graphics.map(({ id }) => id)).toEqual([opened.graphics[1]?.id, copy]);
  expect(pointed.graphics[1]?.values.headline).toBe("Hi");
  const undone = await app.undo();
  expect(undone.project).toEqual(opened.project);
  expect(undone.graphics[0]).toEqual(title);
  expect(undone.graphics[2]?.values).toEqual(title?.values);
});

test("imports files and tells how each one goes", async () => {
  await app.createProject("Spring", "wide");
  const imports = await heard("onImportChanged");
  const files = ["C:\\Videos\\talk.MP4", "/home/you/song.wav", "logo.png", "talk.mp4", "notes.txt"];
  await app.importMedia(files);
  const ends = () => imports().filter(({ state }) => state === "done" || state === "failed");
  await eventually(() => expect(ends()).toHaveLength(5));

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

test("tells the imports of one file apart", async () => {
  await app.createProject("Spring", "wide");
  const imports = await heard("onImportChanged");
  await app.importMedia(["song.wav", "song.wav"]);
  await app.importMedia(["song.wav"]);
  const ends = () => imports().filter(({ state }) => state === "done");
  await eventually(() => expect(ends()).toHaveLength(3));
  expect(new Set(ends().map(({ importId }) => importId)).size).toBe(3);
  expect(new Set(imports().map(({ importId }) => importId)).size).toBe(3);
});

test("closing the project cancels its imports, and each one says so last", async () => {
  await app.createProject("Spring", "wide");
  const imports = await heard("onImportChanged");
  await app.importMedia(["song.wav", "logo.png"]);
  expect(imports().map(({ state }) => state)).toEqual(["copying"]);
  await app.closeProject(false);
  const cancelled = () => imports().filter(({ state }) => state === "cancelled");
  await eventually(() => expect(cancelled()).toHaveLength(2));
  expect(cancelled().map(({ file }) => file)).toEqual(["song.wav", "logo.png"]);

  // Opening another project closes the first one too.
  await app.createProject("Summer", "wide");
  await app.importMedia(["song.wav"]);
  const { project } = await app.openProject(LAUNCH);
  await eventually(() => expect(cancelled()).toHaveLength(3));
  await new Promise((done) => setTimeout(done, 20));
  expect(imports().filter(({ state }) => state === "done")).toEqual([]);
  expect(imports().at(-1)?.state).toBe("cancelled");
  expect((await app.undo()).project).toEqual(project);
});

test("hears which files are dropped on the window", async () => {
  const drops = await heard("onFilesDropped");
  app.send("filesDropped", ["C:\\Videos\\talk.mp4"]);
  expect(drops()).toEqual([["C:\\Videos\\talk.mp4"]]);
});

test("a view that is still being made says so, and tells when to ask again", async () => {
  const { project } = await app.openProject(LAUNCH);
  const [video, , logo] = project.media.map(({ id }) => id) as [string, string, string];
  const changes = await heard("onMediaViewChanged");
  const early = await app.mediaView(video);
  expect(early).toMatchObject({ preparing: true, strip: null, peaksUrl: null });
  expect(early.videoUrl).toMatch(/clip\.mp4/);
  // There is nothing to make for a picture.
  expect((await app.mediaView(logo)).preparing).toBe(false);
  await eventually(() => expect(changes()).toEqual([{ mediaId: video }]));
  expect(await app.mediaView(video)).toMatchObject({ preparing: false, strip: {} });

  // An import has its view ready when it is done.
  const imports = await heard("onImportChanged");
  await app.importMedia(["talk.mp4"]);
  await eventually(() => expect(imports().at(-1)?.state).toBe("done"));
  expect((await app.mediaView(imports().at(-1)?.mediaId ?? "")).preparing).toBe(false);
  expect(changes()).toHaveLength(1);
});

test("gives each kind of file what it can show", async () => {
  const { project } = await app.openProject(LAUNCH);
  const [video, music, logo] = project.media.map(({ id }) => id) as [string, string, string];
  const changes = await heard("onMediaViewChanged");
  await Promise.all([app.mediaView(video), app.mediaView(music)]);
  await eventually(() => expect(changes()).toHaveLength(2));
  expect(await app.mediaView(video)).toEqual({
    preparing: false,
    videoUrl: expect.stringMatching(/clip\.mp4/),
    pictureUrl: null,
    strip: { url: expect.stringMatching(/^data:image/), everyFrames: 30, width: 213, height: 120 },
    peaksUrl: expect.any(String),
  });
  expect(await app.mediaView(music)).toMatchObject({ videoUrl: null, pictureUrl: null });
  expect(await app.mediaView(logo)).toEqual({
    ...{ preparing: false, videoUrl: null, pictureUrl: expect.stringMatching(/logo\.png/) },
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
  expect(decodeURIComponent(first.liveUrl ?? "")).toContain("Meet MotionWright");
  await app.applyEdit({
    label: "Type",
    edits: [{ type: "setGraphicValue", graphicId, settingId: "headline", value: "</script>" }],
  });
  const second = await app.prepareGraphic(graphicId);
  expect(second.key).not.toBe(first.key);
  // No words can end the page's script early.
  expect(decodeURIComponent(second.liveUrl ?? "").match(/<\/script>/g)).toHaveLength(1);
  await app.undo();
  expect(await app.prepareGraphic(graphicId)).toMatchObject({
    ...{ key: first.key, liveUrl: first.liveUrl },
  });
  // A copy looks the same, but its render is told on its own.
  const copy = await app.prepareGraphic(await app.copyGraphic(graphicId));
  expect(copy.key).not.toBe(first.key);
});

test("renders a graphic once, after it has answered", async () => {
  const { graphics } = await app.openProject(LAUNCH);
  const graphicId = graphics[0]?.id ?? "";
  const renders = await heard("onGraphicRendered");
  const { key, renderedUrl } = await app.prepareGraphic(graphicId);
  expect([renderedUrl, renders()]).toEqual([null, []]);
  await app.prepareGraphic(graphicId);
  await eventually(() => expect(renders()).toHaveLength(1));
  const url = expect.stringMatching(/\.webm/);
  expect(renders()).toEqual([{ graphicId, key, url }]);

  // From then on the answer has it, and no event follows.
  expect((await app.prepareGraphic(graphicId)).renderedUrl).toEqual(url);
  await new Promise((done) => setTimeout(done, 20));
  expect(renders()).toHaveLength(1);
});

test("renders what was asked for last first, and nothing that has changed since", async () => {
  vi.useFakeTimers();
  try {
    app = createFakeApp({ pace: 0, renderPace: 1000 });
    const { graphics } = await app.openProject(LAUNCH);
    const [title, wipe] = graphics.map(({ id }) => id) as [string, string];
    const third = await app.copyGraphic(wipe);
    const renders = await heard("onGraphicRendered");
    const type = (value: string) =>
      app.applyEdit({
        label: "Type",
        edits: [{ type: "setGraphicValue", graphicId: title, settingId: "headline", value }],
      });

    await app.prepareGraphic(title);
    await app.prepareGraphic(wipe);
    await app.prepareGraphic(third);
    await type("Hello");
    const { key } = await app.prepareGraphic(title);
    await vi.advanceTimersByTimeAsync(999);
    expect(renders()).toEqual([]);
    await vi.advanceTimersByTimeAsync(5000);
    // The first title was under way when it was replaced, so nothing is told of it.
    expect(renders().map(({ graphicId }) => graphicId)).toEqual([title, third, wipe]);
    expect(renders()[0]?.key).toBe(key);

    await type("Hello again");
    await app.prepareGraphic(title);
    await app.closeProject(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(renders()).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

test("exports, one at a time, and can be cancelled", async () => {
  await app.openProject(LAUNCH);
  const states = await heard("onExportChanged");
  await expect(app.showExport()).rejects.toThrow("no finished export");
  await app.startExport({ scale: 2 });
  await expect(app.startExport({ scale: 1 })).rejects.toThrow("already");
  await eventually(() => expect(states().at(-1)?.state).toBe("done"));
  expect(new Set(states().map(({ state }) => state))).toEqual(
    new Set(["rendering", "combining", "done"]),
  );
  await app.showExport();

  await app.startExport({ scale: 1 });
  await app.cancelExport();
  await eventually(() => expect(states().at(-1)).toEqual({ state: "cancelled" }));
  await expect(app.startExport({ scale: 3 })).rejects.toThrow("size");
});

test("is set up, unless a first launch is asked for", async () => {
  expect(await app.setupStatus()).toEqual({ state: "ready" });
  app = createFakeApp({ pace: 0, firstLaunch: true });
  const states = await heard("onSetupChanged");
  expect(await app.setupStatus()).toMatchObject({ state: "needed" });
  await app.startSetup();
  await eventually(() => expect(states().at(-1)).toEqual({ state: "ready" }));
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

test("can have other projects on its disk, and other files in them", async () => {
  const { project } = await app.openProject(LAUNCH);
  const folder = "D:\\Films\\Ferry";
  app = createFakeApp({
    pace: 0,
    projects: [
      { folder, project: { ...project, name: "Ferry" }, graphics: [], openedAt: 5 },
      { folder: "E:\\Gone", project: { ...project, name: "Gone" }, graphics: [], missing: true },
    ],
    views: ({ kind }) => (kind === "image" ? { pictureUrl: "mine.png" } : {}),
  });
  expect(await app.recentProjects()).toEqual([
    { name: "Ferry", folder, openedAt: 5, missing: false },
    { name: "Gone", folder: "E:\\Gone", openedAt: expect.any(Number), missing: true },
  ]);
  await expect(app.openProject("E:\\Gone")).rejects.toThrow("There is no project");
  expect((await app.chooseProject())?.folder).toBe(folder);
  expect((await app.mediaView(project.media[2]?.id ?? "")).pictureUrl).toBe("mine.png");
  expect((await app.mediaView(project.media[0]?.id ?? "")).videoUrl).toMatch(/clip\.mp4/);
});

test("takes its time to make and to copy a graphic, if it is told to", async () => {
  vi.useFakeTimers();
  try {
    app = createFakeApp({ pace: 0, makePace: 1000 });
    const { graphics } = await app.openProject(LAUNCH);
    const done = vi.fn();
    void app.copyGraphic(graphics[0]?.id ?? "").then(done);
    await vi.advanceTimersByTimeAsync(999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledOnce();
    const late = app.copyGraphic(graphics[0]?.id ?? "");
    await app.closeProject(false);
    const refused = expect(late).rejects.toThrow("closed");
    await vi.advanceTimersByTimeAsync(1000);
    await refused;
  } finally {
    vi.useRealTimers();
  }
});

test("every choice, colour and font of a starter graphic has a default that fits", async () => {
  const { project } = await app.createProject("Spring", "wide");
  const track = project.tracks[3]?.id ?? "";
  for (const [n, { id }] of (await app.graphicTemplates()).entries()) {
    const { settings = [] } =
      (await app.addGraphic(id, track, n * 200, null)).graphics.at(-1) ?? {};
    for (const setting of settings) {
      if (setting.type === "choice") {
        expect(setting.options.map(({ value }) => value)).toContain(setting.default);
      }
      if (setting.type === "font") expect(setting.default).toBe("Figtree");
    }
  }
});
