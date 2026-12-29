// @vitest-environment node
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type AppEvents, createFakeApp, type FakeApp } from "./fake-app.ts";
import type { Graphic, ProjectState } from "./real-app.ts";
import { Editor } from "./state.ts";

const LAUNCH = "C:\\Users\\You\\Documents\\MotionWright\\My launch video";

let app: FakeApp;
let editor: Editor;

/** Starts an editor over a stand-in app, some of whose methods can be replaced. */
async function begin(
  options: Parameters<typeof createFakeApp>[0] = {},
  own: Partial<FakeApp> = {},
) {
  app = Object.assign(createFakeApp({ pace: 0, renderPace: 0, ...options }), own);
  editor = new Editor(app);
  await editor.start();
}
beforeEach(async () => {
  vi.useFakeTimers();
  await begin();
});
afterEach(() => {
  editor.stop();
  vi.useRealTimers();
});

const wait = (time: number) => vi.advanceTimersByTimeAsync(time);
const project = () => {
  const { open } = editor.state;
  if (!open) throw new Error("No project is open.");
  return open.project;
};
const clips = (track: number) => project().tracks[track]?.clips ?? [];
const graphicOf = (clipId: string): Graphic | undefined => {
  const clip = project()
    .tracks.flatMap((track) => track.clips)
    .find(({ id }) => id === clipId);
  const source = clip?.source;
  return source?.type === "graphic"
    ? editor.state.open?.graphics.find(({ id }) => id === source.graphicId)
    : undefined;
};
const words = () => editor.state.notices.map(({ text }) => text);

test("starts with the recent projects, and opens one", async () => {
  expect(editor.state).toMatchObject({ connection: "ready", setup: { state: "ready" } });
  expect(editor.state.recent?.map(({ name }) => name)).toEqual(["My launch video"]);
  await editor.openProject(LAUNCH);
  expect(project().name).toBe("My launch video");
  await editor.leave();
  expect(editor.state.open).toBeUndefined();
});

test("fetches what is missing by itself at the first launch", async () => {
  await begin({ firstLaunch: true, pace: 10 });
  expect(editor.state.setup?.state).toBe("downloading");
  await wait(200);
  expect(editor.state.setup).toEqual({ state: "ready" });
});

test("an event that comes while a question is being answered is newer than the answer", async () => {
  const fake = createFakeApp({ pace: 0 });
  let answer: (state: AppEvents["setupChanged"]) => void = () => {};
  await begin({}, {});
  editor.stop();
  editor = new Editor({
    ...fake,
    setupStatus: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  });
  const started = editor.start();
  await wait(0);
  fake.send("setupChanged", { state: "ready" });
  answer({ state: "checking" });
  await started;
  expect(editor.state.setup).toEqual({ state: "ready" });
});

test("says that it cannot reach the app, and tries again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const fake = createFakeApp({ pace: 0 });
  const status = vi.fn(fake.appStatus).mockRejectedValueOnce(new Error("no"));
  editor = new Editor({ ...fake, appStatus: status });
  await editor.start();
  expect(editor.state.connection).toBe("failed");
  await editor.start();
  expect(editor.state.connection).toBe("ready");
});

test("never goes back to an older state of the project", async () => {
  await editor.openProject(LAUNCH);
  const old = editor.state.open as ProjectState;
  await editor.edit(() => ({ label: "Rename", edits: [{ type: "renameProject", name: "New" }] }));
  app.send("projectChanged", old);
  expect(project().name).toBe("New");
});

test("a refused edit says why, until one is made", async () => {
  await editor.openProject(LAUNCH);
  const clipId = crypto.randomUUID();
  const lost = await editor.edit(() => ({
    label: "Delete",
    edits: [{ type: "removeClip", clipId }],
  }));
  expect(lost).toBe(false);
  expect(words()).toEqual(["What you tried to change is no longer there."]);
  await editor.edit(() => ({ label: "Rename", edits: [{ type: "renameProject", name: "New" }] }));
  expect(words()).toEqual([]);
});

test("works edits out one after the other, each from what the one before it left", async () => {
  await editor.openProject(LAUNCH);
  const add = () =>
    editor.edit(({ project }) => ({
      label: "Rename",
      edits: [{ type: "renameProject", name: `${project.name}!` }],
    }));
  await Promise.all([add(), add(), add()]);
  expect(project().name).toBe("My launch video!!!");
});

test("typing is one edit after 400 ms of quiet", async () => {
  await editor.openProject(LAUNCH);
  const sent = vi.spyOn(app, "applyEdit");
  editor.stop();
  editor = new Editor(app);
  await editor.start();
  await editor.openProject(LAUNCH);
  const clipId = clips(1)[0]?.id ?? "";
  for (const text of ["H", "He", "Hey"]) {
    editor.setValue(clipId, "headline", text);
    await wait(300);
  }
  expect(sent).not.toHaveBeenCalled();
  expect(editor.valueOf(clipId, "headline")).toBe("Hey");
  await wait(100);
  expect(sent).toHaveBeenCalledOnce();
  expect(graphicOf(clipId)?.values.headline).toBe("Hey");
  expect(editor.state.open?.undo).toBe("Change headline");
  expect(editor.state.typed).toEqual({});
});

test("leaving the field sends what was typed at once, and undo comes after it", async () => {
  await editor.openProject(LAUNCH);
  const clipId = clips(1)[0]?.id ?? "";
  editor.setValue(clipId, "headline", "Hey");
  await editor.settle();
  expect(graphicOf(clipId)?.values.headline).toBe("Hey");
  editor.setValue(clipId, "headline", "Hey you");
  await editor.undo();
  expect(graphicOf(clipId)?.values.headline).toBe("Hey");
  await editor.redo();
  expect(graphicOf(clipId)?.values.headline).toBe("Hey you");
  // What is there already is no step.
  editor.setValue(clipId, "headline", "Hey you");
  await editor.settle();
  await editor.undo();
  expect(graphicOf(clipId)?.values.headline).toBe("Hey");
});

/** Opens the launch video and splits its title. Answers with the ids of both parts. */
async function splitTitle(): Promise<[string, string]> {
  await editor.openProject(LAUNCH);
  const first = clips(1)[0]?.id ?? "";
  const second = crypto.randomUUID();
  await editor.edit(() => ({
    label: "Split clip",
    edits: [{ type: "splitClip", clipId: first, at: 40, newClipId: second }],
  }));
  return [first, second];
}

test("changing one of two clips that show a graphic changes that one, and one undo ends it", async () => {
  await begin({ makePace: 1000 });
  const [first, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  await wait(400);
  expect(editor.state.copying).toEqual([second]);
  expect(editor.valueOf(second, "headline")).toBe("Only here");
  await wait(1000);
  expect(editor.state.copying).toEqual([]);
  expect(graphicOf(second)?.values.headline).toBe("Only here");
  expect(graphicOf(first)?.values.headline).toBe("Meet MotionWright");

  await editor.undo();
  expect(graphicOf(second)?.id).toBe(graphicOf(first)?.id);
  expect(editor.state.open?.undo).toBe("Split clip");
});

test("two changes while the copy is made use one copy", async () => {
  await begin({ makePace: 1000 });
  const copies = vi.spyOn(app, "copyGraphic");
  const [first, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  editor.setValue(second, "size", 60);
  await wait(400);
  editor.setValue(second, "headline", "Only here, too");
  await wait(5000);
  expect(graphicOf(second)?.values).toMatchObject({ headline: "Only here, too", size: 60 });
  expect(graphicOf(first)?.values).toMatchObject({ headline: "Meet MotionWright", size: 120 });
  expect(copies.mock.calls.length).toBeLessThanOrEqual(1);
});

test("undo while the copy is made takes back the change that waits for it", async () => {
  await begin({ makePace: 1000 });
  const [, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  await wait(400);
  await editor.undo();
  expect(editor.valueOf(second, "headline")).toBe("Meet MotionWright");
  // A change after that gets a copy of its own.
  editor.setValue(second, "headline", "Once more");
  await wait(5000);
  expect(graphicOf(second)?.values.headline).toBe("Once more");
  await editor.undo();
  expect(editor.state.open?.undo).toBe("Split clip");
  expect(graphicOf(second)?.values.headline).toBe("Meet MotionWright");
});

test("puts a new graphic at the playhead, or on a new track above when there is no room", async () => {
  await begin({ makePace: 1000 });
  await editor.createProject("Spring", "wide");
  const [title] = await app.graphicTemplates();
  if (!title) throw new Error("There are no templates.");
  const adding = editor.addGraphic(title);
  await wait(0);
  expect(editor.state.making).toMatchObject([{ name: "Opening title", start: 0, length: 120 }]);
  // The first is still being made, so its place is taken.
  const second = editor.addGraphic(title);
  await wait(0);
  expect(project().tracks.map(({ name }) => name)).toEqual([
    ...["Music", "Voice", "Footage", "Graphics", "Graphics 2"],
  ]);
  await wait(2000);
  await Promise.all([adding, second]);
  expect(editor.state.making).toEqual([]);
  expect([clips(3).length, clips(4).length]).toEqual([1, 1]);
  expect(editor.state.selection).toHaveLength(1);
});

test("a graphic that cannot be made says why, and leaves no empty track", async () => {
  await begin(
    {},
    {
      addGraphic: async () => {
        throw new Error("The video engine has stopped.");
      },
    },
  );
  await editor.openProject(LAUNCH);
  const tracks = project().tracks.length;
  const [title] = await app.graphicTemplates();
  if (title) await editor.addGraphic(title);
  expect(words()).toEqual(["The video engine has stopped."]);
  expect(project().tracks).toHaveLength(tracks);
  expect(editor.state.making).toEqual([]);
});

test("puts a file at the playhead if there is room, and after the last clip if not", async () => {
  await editor.createProject("Spring", "wide");
  await app.importMedia(["film.mp4", "song.mp3", "photo.png"]);
  await wait(100);
  const [film, song, photo] = project().media;
  if (!film || !song || !photo) throw new Error("The files are not there.");
  await editor.addMedia(film);
  await editor.addMedia(photo);
  await editor.addMedia(song);
  expect(clips(2).map(({ start, length }) => [start, length])).toEqual([
    [0, 120],
    [120, 150],
  ]);
  expect(clips(1).map(({ length }) => length)).toEqual([300]);
  expect(editor.state.selection).toEqual([clips(1)[0]?.id]);
  await editor.undo();
  expect(clips(1)).toEqual([]);
  expect(editor.state.selection).toEqual([]);
});

test("follows each import, and forgets those that are done", async () => {
  await begin({ pace: 100 });
  await editor.createProject("Spring", "wide");
  editor.importFiles(["C:\\Videos\\film.mp4", "C:\\Videos\\notes.txt"]);
  await wait(50);
  expect(editor.state.imports).toMatchObject([{ name: "film.mp4", state: "copying", share: 0 }]);
  await wait(200);
  expect(editor.state.imports).toMatchObject([{ state: "preparing" }]);
  await wait(500);
  expect(editor.state.imports).toMatchObject([
    { name: "notes.txt", state: "failed", reason: "MotionWright cannot read this kind of file." },
  ]);
  expect(editor.state.added).toEqual([project().media[0]?.id]);
  editor.forgetImport(editor.state.imports[0]?.importId ?? "");
  expect(editor.state.imports).toEqual([]);
});

test("asks for the view of each file, and again when it is told to", async () => {
  await begin({ pace: 100 });
  await editor.openProject(LAUNCH);
  await wait(0);
  const film = project().media[0]?.id ?? "";
  expect(editor.state.views[film]).toMatchObject({ preparing: true, strip: null });
  await wait(100);
  expect(editor.state.views[film]).toMatchObject({ preparing: false, strip: { everyFrames: 30 } });
});

test("asks once more if a view changes while it waits for the answer", async () => {
  const fake = createFakeApp({ pace: 0 });
  const answers: (() => void)[] = [];
  const view = { preparing: false, videoUrl: null, pictureUrl: null, strip: null, peaksUrl: null };
  const mediaView = vi.fn(
    () => new Promise<typeof view>((resolve) => answers.push(() => resolve(view))),
  );
  editor = new Editor({ ...fake, mediaView });
  await editor.start();
  await editor.openProject(LAUNCH);
  expect(mediaView).toHaveBeenCalledTimes(3);
  const mediaId = project().media[0]?.id ?? "";
  fake.send("mediaViewChanged", { mediaId });
  fake.send("mediaViewChanged", { mediaId });
  expect(mediaView).toHaveBeenCalledTimes(3);
  answers[0]?.();
  await wait(0);
  expect(mediaView).toHaveBeenCalledTimes(4);
  expect(mediaView).toHaveBeenLastCalledWith(mediaId);
});

test("shows why a graphic could not be drawn, unless it has changed since", async () => {
  await editor.openProject(LAUNCH);
  const graphicId = editor.state.open?.graphics[0]?.id ?? "";
  const { key } = await editor.app.prepareGraphic(graphicId);
  app.send("graphicFailed", { graphicId, key: "old", reason: "Out of date." });
  expect(editor.state.failures).toEqual({});
  app.send("graphicFailed", { graphicId, key, reason: "The font is missing." });
  expect(editor.state.failures).toEqual({ [graphicId]: "The font is missing." });
  // Asking again for the same picture keeps it until there is an answer.
  await editor.app.prepareGraphic(graphicId);
  expect(editor.state.failures).toEqual({ [graphicId]: "The font is missing." });
  app.send("graphicRendered", { graphicId, key, url: "x.webm" });
  expect(editor.state.failures).toEqual({});
});

test("a failure that comes before the answer to its question is kept until then", async () => {
  await editor.openProject(LAUNCH);
  const graphicId = editor.state.open?.graphics[0]?.id ?? "";
  const { key } = await app.prepareGraphic(graphicId);
  app.send("graphicFailed", { graphicId, key, reason: "The font is missing." });
  expect(editor.state.failures).toEqual({});
  await editor.app.prepareGraphic(graphicId);
  expect(editor.state.failures).toEqual({ [graphicId]: "The font is missing." });
});

test("says so when a command does not answer in 15 seconds, until it does", async () => {
  let answer = () => {};
  const fake = createFakeApp({ pace: 0 });
  editor = new Editor({
    ...fake,
    undo: () =>
      new Promise((resolve) => {
        answer = () => void fake.undo().then(resolve);
      }),
    addGraphic: () => new Promise(() => {}),
  });
  await editor.start();
  await editor.openProject(LAUNCH);
  const [title] = await fake.graphicTemplates();
  if (title) void editor.addGraphic(title);
  const undone = editor.undo();
  await wait(14_900);
  expect(editor.state.late).toBe(0);
  await wait(200);
  expect(editor.state.late).toBe(1);
  // What comes after it is not held up any longer.
  await editor.edit(() => ({ label: "Rename", edits: [{ type: "renameProject", name: "New" }] }));
  expect(project().name).toBe("New");
  answer();
  await undone;
  expect(editor.state.late).toBe(0);
});

test("a project that cannot be saved is not left without asking", async () => {
  await editor.openProject(LAUNCH);
  app.send("saveChanged", { state: "failed", reason: "The disk is full." });
  await editor.leave();
  expect(editor.state.open).toBeDefined();
  expect(editor.state.question).toMatchObject({ leaving: "project", reason: "The disk is full." });
  editor.goOnWorking();
  expect(editor.state.question).toBeUndefined();
  await editor.leave();
  await editor.leaveWithoutSaving();
  expect(editor.state).toMatchObject({ open: undefined, question: undefined });
});

test("asks what to do when the app cannot close, each time it is told", async () => {
  await editor.openProject(LAUNCH);
  const quit = vi.spyOn(app, "quitWithoutSaving");
  editor.stop();
  editor = new Editor(app);
  await editor.start();
  await editor.openProject(LAUNCH);
  app.send("saveChanged", { state: "failed", reason: "The disk is full." });
  app.send("quitBlocked", { reason: "The disk is full." });
  const first = editor.state.question;
  app.send("quitBlocked", { reason: "The disk is still full." });
  const second = editor.state.question;
  expect(second).toMatchObject({ leaving: "app", reason: "The disk is still full." });
  expect(second?.times).toBe((first?.times ?? 0) + 1);

  await editor.tryLeavingAgain();
  expect(editor.state.question).toMatchObject({ leaving: "app", reason: "The disk is full." });
  expect(quit).not.toHaveBeenCalled();
  app.send("saveChanged", { state: "saved" });
  await editor.tryLeavingAgain();
  expect(quit).toHaveBeenCalledOnce();
});

test("follows an export to its end, and starts again after a failure", async () => {
  await begin({ pace: 100 });
  await editor.openProject(LAUNCH);
  void editor.startExport(2);
  expect(editor.state.export).toEqual({ state: "choosing" });
  await wait(150);
  expect(editor.state.export).toMatchObject({ state: "rendering" });
  await editor.startExport(1);
  expect(editor.state.export).toMatchObject({ state: "rendering" });
  await editor.cancelExport();
  await wait(200);
  expect(editor.state.export).toEqual({ state: "cancelled" });
  await editor.startExport(1);
  await wait(2000);
  expect(editor.state.export).toMatchObject({ state: "done" });
});

test("hears nothing any more once it has stopped", async () => {
  await editor.openProject(LAUNCH);
  editor.stop();
  await wait(0);
  await app.applyEdit({ label: "Rename", edits: [{ type: "renameProject", name: "New" }] });
  expect(project().name).toBe("My launch video");
});

test("what is dragged is kept back until it is let go, however long that takes", async () => {
  await editor.openProject(LAUNCH);
  const [clip] = clips(2);
  if (!clip) throw new Error("There is no clip.");
  const fade = (value: number) =>
    editor.later(
      `${clip.id}/fade`,
      value,
      async (last) => {
        await editor.edit(() => ({
          label: "Change fade in",
          edits: [{ type: "updateClip", clipId: clip.id, fadeIn: Number(last) }],
        }));
      },
      true,
    );
  fade(3);
  await wait(5000);
  fade(6);
  expect(editor.state.open?.undo).toBeNull();
  editor.release(`${clip.id}/fade`);
  await wait(0);
  expect(clips(2)[0]?.fadeIn).toBe(6);
  await editor.undo();
  expect(clips(2)[0]?.fadeIn).toBe(clip.fadeIn);
  expect(editor.state.open?.undo).toBeNull();
});

test("undo says what it took back, and nothing when there was nothing", async () => {
  await editor.openProject(LAUNCH);
  await editor.undo();
  expect(editor.state.said.text).toBe("");
  // The change was still waiting to be sent when undo was asked for.
  editor.later("name", "New", () =>
    editor.edit(() => ({
      label: "Rename project",
      edits: [{ type: "renameProject", name: "New" }],
    })),
  );
  await editor.undo();
  expect(editor.state.said.text).toBe("Undone: Rename project");
  expect(project().name).toBe("My launch video");
});

test("tells once of a problem that is about the whole project, and leaves those of clips", async () => {
  await editor.openProject(LAUNCH);
  const { open } = editor.state;
  if (!open) throw new Error("No project is open.");
  const problems = [
    { path: "motionwright.json", message: "Another version was kept as a copy." },
    { path: "tracks[0].clips[0].source", message: "The video clip.mp4 is missing." },
  ];
  app.send("projectChanged", { ...open, revision: open.revision + 1, problems });
  expect(words()).toEqual(["Another version was kept as a copy."]);
  editor.closeNotice(editor.state.notices[0]?.id ?? "");
  app.send("projectChanged", { ...open, revision: open.revision + 2, problems });
  expect(words()).toEqual([]);
});
