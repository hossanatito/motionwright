// @vitest-environment node
import { deleteClips, moveClips, trimEnd } from "@motionwright/timeline-ui";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type AppEvents, createFakeApp, type FakeApp } from "./fake-app.ts";
import type { EditRequest, Graphic, ProjectState } from "./real-app.ts";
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

test("a graphic and its new track are one step back", async () => {
  await editor.openProject(LAUNCH);
  const before = project().tracks.length;
  const add = vi.spyOn(app, "addGraphic");
  const edit = vi.spyOn(app, "applyEdit");
  const [title] = await app.graphicTemplates();
  if (!title) throw new Error("There are no templates.");
  await editor.addGraphic(title);
  const [, trackId, , made] = add.mock.calls[0] ?? [];
  expect(made?.track.id).toBe(trackId);
  expect(edit).not.toHaveBeenCalled();
  expect(project().tracks).toHaveLength(before + 1);
  await editor.undo();
  expect(project().tracks).toHaveLength(before);
});

/** Adds two graphics, the second on the track that is made for the first. */
async function addTwoGraphics() {
  await editor.openProject(LAUNCH);
  const [title] = await app.graphicTemplates();
  if (!title) throw new Error("There are no templates.");
  void editor.addGraphic(title);
  await wait(0);
  const [first] = editor.state.making;
  void editor.addGraphic(title, { trackId: first?.trackId ?? "", start: 3000 });
  expect(editor.state.making.map(({ trackId }) => trackId)).toEqual([
    first?.trackId,
    first?.trackId,
  ]);
  return () => project().tracks.find(({ id }) => id === first?.trackId);
}

test("a graphic for a track that is still being made waits for that track", async () => {
  await begin({ makePace: 4000 });
  await editor.openProject(LAUNCH);
  const before = project().tracks.length;
  const track = await addTwoGraphics();
  await wait(9000);
  expect(words()).toEqual([]);
  expect(editor.state.making).toEqual([]);
  expect(project().tracks).toHaveLength(before + 1);
  expect(track()?.clips).toHaveLength(2);
});

test("a graphic gets a track of its own if the one it was meant for is not made", async () => {
  await editor.openProject(LAUNCH);
  const before = project().tracks.length;
  const answer = Promise.withResolvers<never>();
  vi.spyOn(app, "addGraphic").mockReturnValueOnce(answer.promise);
  const track = await addTwoGraphics();
  answer.reject(new Error("The disk is full."));
  await wait(100);
  expect(words()).toEqual(["The disk is full."]);
  expect(project().tracks).toHaveLength(before + 1);
  expect(track()).toBeUndefined();
  expect(project().tracks.flatMap(({ clips }) => clips)).toContainEqual(
    expect.objectContaining({ start: 3000 }),
  );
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

/** Opens the example with one of its clips chosen, and has a file and a graphic to add. */
async function withOneChosen() {
  await editor.openProject(LAUNCH);
  const film = project().media.find(({ kind }) => kind === "video");
  const old = clips(0)[0] ?? clips(1)[0] ?? clips(2)[0];
  const other = allClips().find(({ id }) => id !== old?.id);
  const [title] = await app.graphicTemplates();
  if (!film || !old || !other || !title) throw new Error("The example has too little in it.");
  editor.select([old.id]);
  return { film, title, old, other };
}
const allClips = () => project().tracks.flatMap(({ clips }) => clips);
const isShown = (clipId: string) => allClips().some(({ id }) => id === clipId);
/** What the Delete key does. */
const deleteChosen = () => {
  const { selection } = editor.state;
  return editor.edit(({ project }) => deleteClips(project, selection));
};

test("a file that is added is chosen as soon as it is shown, so Delete takes that one", async () => {
  const { film, old } = await withOneChosen();
  const before = allClips().map(({ id }) => id);
  const free = Math.max(...allClips().map(({ start, length }) => start + length));
  const track = project().tracks.find(({ name }) => name === "Footage");
  // By its button, and dragged to a place.
  for (const place of [undefined, { trackId: track?.id ?? "", start: free }]) {
    editor.select([old.id]);
    const adding = editor.addMedia(film, place);
    // The app has not answered yet.
    const made = allClips().find(({ id }) => !before.includes(id));
    expect(editor.state.selection).toEqual([made?.id]);
    const deleting = deleteChosen();
    await wait(0);
    await Promise.all([adding, deleting]);
    expect(allClips().map(({ id }) => id)).toEqual(before);
  }
});

test("no clip is chosen while a graphic is made, so Delete takes none, and then it is", async () => {
  await begin({ makePace: 1000 });
  const { title, old } = await withOneChosen();
  const before = allClips().map(({ id }) => id);
  const end = Math.max(...allClips().map(({ start, length }) => start + length));
  const track = project().tracks.find(({ kind }) => kind === "graphics");
  for (const place of [undefined, { trackId: track?.id ?? "", start: end }]) {
    editor.select([old.id]);
    const adding = editor.addGraphic(title, place);
    expect(editor.state.making).toHaveLength(1);
    expect(editor.state.selection).toEqual([]);
    void deleteChosen();
    await wait(2000);
    await adding;
    expect(isShown(old.id)).toBe(true);
    const made = allClips().filter(({ id }) => !before.includes(id));
    expect(editor.state.selection).toEqual([made.at(-1)?.id]);
    await editor.undo();
  }
});

test("what is added does not take the place of a clip that was chosen meanwhile", async () => {
  const { film, title, other } = await withOneChosen();
  for (const add of [() => editor.addMedia(film), () => editor.addGraphic(title)]) {
    const adding = add();
    editor.select([other.id]);
    await wait(0);
    await adding;
    expect(editor.state.selection).toEqual([other.id]);
  }
  // Also if it is the choice of no clip at all.
  const adding = editor.addGraphic(title);
  editor.select([]);
  await adding;
  expect(editor.state.selection).toEqual([]);
});

test("the choice goes back if what was to be added is refused", async () => {
  const { film, title, old, other } = await withOneChosen();
  const no = async () => {
    throw new Error("The disk is full.");
  };
  vi.spyOn(app, "applyEdit").mockImplementation(no);
  vi.spyOn(app, "addGraphic").mockImplementation(no);
  for (const add of [() => editor.addMedia(film), () => editor.addGraphic(title)]) {
    editor.select([old.id]);
    const adding = add();
    expect(editor.state.selection).not.toEqual([old.id]);
    await adding;
    expect(editor.state.selection).toEqual([old.id]);
    // But not over a choice that was made meanwhile.
    const again = add();
    editor.select([other.id]);
    await again;
    expect(editor.state.selection).toEqual([other.id]);
  }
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
  await editor.edit(() => ({ label: "Rename", edits: [{ type: "renameProject", name: "Old" }] }));
  const undone = editor.undo();
  await wait(14_900);
  expect(editor.state.late).toBe(0);
  await wait(200);
  expect(editor.state.late).toBe(1);
  // What comes after it waits for it, and is shown.
  const renamed = rename("New");
  expect(project().name).toBe("New");
  await wait(30_000);
  expect(editor.state.answered?.project.name).toBe("Old");
  expect(editor.state.late).toBe(1);
  answer();
  await undone;
  await renamed;
  expect(editor.state.answered?.project.name).toBe("New");
  expect(editor.state).toMatchObject({ late: 0, isHeldUp: false });
  // Making a graphic may take as long as it needs, until something else waits for it.
  const [title] = await fake.graphicTemplates();
  if (title) void editor.addGraphic(title);
  await wait(30_000);
  expect(editor.state).toMatchObject({ late: 0, isHeldUp: false });
  void rename("Newer");
  expect(editor.state).toMatchObject({ late: 0, isHeldUp: true });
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
  quitBlocked("The disk is full.", false);
  const first = editor.state.question;
  quitBlocked("The disk is still full.", false);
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
  const seen: (typeof editor.state.export)[] = [];
  const stop = editor.subscribe(() => seen.push(editor.state.export));
  void editor.startExport(2);
  stop();
  expect(seen[0]).toEqual({ state: "choosing" });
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
      (_, last) => ({
        label: "Change fade in",
        edits: [{ type: "updateClip", clipId: clip.id, fadeIn: Number(last) }],
      }),
      true,
    );
  fade(3);
  await wait(5000);
  fade(6);
  expect(editor.state.answered?.undo).toBeNull();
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
  editor.later("name", "New", () => ({
    label: "Rename project",
    edits: [{ type: "renameProject", name: "New" }],
  }));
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

// ---- Answers that are slow, refused or missing ----

/** Holds the answers to a command back. Each call to `next` lets one of them come. */
function holdBack(name: "applyEdit" | "undo" | "closeProject" | "copyGraphic" | "addGraphic") {
  const real = app[name] as (...args: unknown[]) => Promise<unknown>;
  const waiting: (() => void)[] = [];
  const call = vi.fn(
    (...args: unknown[]) =>
      new Promise((resolve, reject) => {
        waiting.push(() => real(...args).then(resolve, reject));
      }),
  );
  Object.assign(app, { [name]: call });
  return {
    call,
    next: async () => {
      waiting.shift()?.();
      await wait(0);
    },
  };
}
const quitBlocked = (reason: string, stillSaving: boolean) =>
  app.send("quitBlocked", { reason, stillSaving });
/** Only the first call of a command takes this long. */
function delayFirst(name: "applyEdit" | "copyGraphic", time: number) {
  const real = app[name] as (...args: unknown[]) => Promise<never>;
  vi.spyOn(app, name).mockImplementationOnce(async (...args: unknown[]) => {
    await new Promise((resolve) => setTimeout(resolve, time));
    return real(...args);
  });
}
const rename = (name: string) =>
  editor.edit(() => ({ label: "Rename project", edits: [{ type: "renameProject", name }] }));
/** Lets what has been held back so far be refused. */
const refuseNext = (reason: string) =>
  vi.spyOn(app, "applyEdit").mockRejectedValueOnce(new Error(reason));

test("shows a change at once, and what it was before if it is refused", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const made = rename("New");
  expect(project().name).toBe("New");
  expect(editor.state.answered?.project.name).toBe("My launch video");
  expect(editor.state.open?.undo).toBe("Rename project");
  await next();
  expect(await made).toBe(true);
  expect(editor.state.answered?.project.name).toBe("New");

  refuseNext("The disk is full.");
  const refused = rename("Newer");
  expect(project().name).toBe("Newer");
  expect(await refused).toBe(false);
  expect(project().name).toBe("New");
  expect(words()).toEqual(["The disk is full."]);
});

test("going back to the old value while the new one is under way changes it back", async () => {
  await editor.openProject(LAUNCH);
  const clipId = clips(1)[0]?.id ?? "";
  const { next } = holdBack("applyEdit");
  const choose = (font: string) => {
    editor.setValue(clipId, "font", font);
    editor.release(`${clipId}/font`);
  };
  const before = String(editor.valueOf(clipId, "font"));
  choose("Unbounded");
  choose(before);
  expect(editor.valueOf(clipId, "font")).toBe(before);
  await next();
  await next();
  expect(graphicOf(clipId)?.values.font).toBe(before);
  expect(editor.state.typed).toEqual({});
});

test("typing the old words back while a copy is made leaves the old words", async () => {
  await begin({ makePace: 1000 });
  const [first, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  await wait(400);
  editor.setValue(second, "headline", "Meet MotionWright");
  await wait(5000);
  expect(graphicOf(second)?.values.headline).toBe("Meet MotionWright");
  expect(graphicOf(first)?.values.headline).toBe("Meet MotionWright");
});

test("works a change out from what the user sees, not from the last answer", async () => {
  await editor.openProject(LAUNCH);
  const clip = clips(1)[0];
  if (!clip) throw new Error("There is no clip.");
  const { call, next } = holdBack("applyEdit");
  void editor.edit(({ project }) => moveClips(project, [clip.id], 300));
  const end = clip.start + 300 + clip.length;
  void editor.edit(({ project }) => trimEnd(project, clip.id, end - 15));
  expect(clips(1)[0]).toMatchObject({ start: clip.start + 300, length: clip.length - 15 });
  expect(call).toHaveBeenCalledTimes(1);
  await next();
  await next();
  expect(clips(1)[0]).toMatchObject({ start: clip.start + 300, length: clip.length - 15 });
  expect(editor.state.answered?.project).toEqual(project());
});

test("an event that comes before the answer to its change does it no second time", async () => {
  await editor.openProject(LAUNCH);
  const [clip] = clips(1);
  if (!clip) throw new Error("There is no clip.");
  const answer = Promise.withResolvers<void>();
  const real = app.applyEdit;
  app.applyEdit = async (request) => {
    const state = await real(request);
    await answer.promise;
    return state;
  };
  const edits: EditRequest["edits"] = [
    { type: "splitClip", clipId: clip.id, at: 40, newClipId: crypto.randomUUID() },
  ];
  const made = editor.edit(() => ({ label: "Split clip", edits }));
  await wait(0);
  expect(editor.state.answered?.undo).toBe("Split clip");
  expect(clips(1)).toHaveLength(2);
  answer.resolve();
  await made;
  expect(clips(1)).toHaveLength(2);
});

test("nothing overtakes a change that gets no answer, and all of it is shown", async () => {
  await editor.openProject(LAUNCH);
  const { call, next } = holdBack("applyEdit");
  void rename("New");
  void editor.edit(() => ({
    label: "Hide track",
    edits: [{ type: "updateTrack", trackId: project().tracks[0]?.id ?? "", hidden: true }],
  }));
  await wait(60_000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(project().name).toBe("New");
  expect(project().tracks[0]?.hidden).toBe(true);
  expect(editor.state).toMatchObject({ isWaiting: true });
  expect(editor.state.late).toBe(1);
  await next();
  await next();
  expect(editor.state.answered?.project).toEqual(project());
  expect(editor.state).toMatchObject({ isWaiting: false, late: 0 });
});

test("a clip that is moved twice stays where it was put last, however late the answer", async () => {
  await editor.openProject(LAUNCH);
  const clip = clips(1).at(-1);
  if (!clip) throw new Error("There is no clip.");
  delayFirst("applyEdit", 17_500);
  const move = (by: number) => editor.edit(({ project }) => moveClips(project, [clip.id], by));
  const starts = new Set<number | undefined>();
  void move(40);
  void move(60);
  editor.subscribe(() => starts.add(clips(1).at(-1)?.start));
  await wait(20_000);
  expect([...starts]).toEqual([clip.start + 100]);
  expect(editor.state.answered?.project).toEqual(project());
});

test("the words typed last win over those that wait for a slow copy", async () => {
  const [first, second] = await splitTitle();
  delayFirst("copyGraphic", 4000);
  editor.setValue(second, "headline", "First words");
  await wait(400);
  const seen = new Set<unknown>();
  editor.setValue(second, "headline", "Second words");
  editor.subscribe(() => seen.add(editor.valueOf(second, "headline")));
  await wait(10_000);
  expect([...seen]).toEqual(["Second words"]);
  expect(graphicOf(second)?.values.headline).toBe("Second words");
  expect(graphicOf(first)?.values.headline).toBe("Meet MotionWright");
  expect(editor.state.isWaiting).toBe(false);
});

test("typing the old value back wins over a copy that takes 3.5 seconds", async () => {
  await begin({ makePace: 3500 });
  const [, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  await wait(3300);
  editor.setValue(second, "headline", "Meet MotionWright");
  await wait(10_000);
  expect(graphicOf(second)?.values.headline).toBe("Meet MotionWright");
});

test("a slow copy holds up what comes after it, and the window says so after 15 seconds", async () => {
  await begin({ makePace: 20_000 });
  const [, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  await wait(400);
  void rename("New");
  expect(project().name).toBe("New");
  await wait(14_900);
  expect(editor.state.answered?.project.name).toBe("My launch video");
  expect(editor.state.isHeldUp).toBe(false);
  await wait(200);
  expect(editor.state.isHeldUp).toBe(true);
  await wait(5000);
  expect(editor.state.isHeldUp).toBe(false);
  expect(editor.state.answered?.project.name).toBe("New");
  expect(graphicOf(second)?.values.headline).toBe("Only here");
});

// ---- Undo while something waits ----

test("undo takes back what was done last, not the words that wait for a copy", async () => {
  await begin({ makePace: 1000 });
  const [, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  await wait(400);
  void rename("New");
  await editor.undo();
  expect(project().name).toBe("My launch video");
  expect(editor.valueOf(second, "headline")).toBe("Only here");
  await wait(5000);
  expect(graphicOf(second)?.values.headline).toBe("Only here");
  expect(project().name).toBe("My launch video");
  await editor.undo();
  expect(editor.valueOf(second, "headline")).toBe("Meet MotionWright");
});

test("undo of a change that is then refused takes back nothing older", async () => {
  await editor.openProject(LAUNCH);
  await rename("New");
  const clipId = clips(1)[0]?.id ?? "";
  const answer = Promise.withResolvers<ProjectState>();
  vi.spyOn(app, "applyEdit").mockReturnValueOnce(answer.promise);
  editor.setValue(clipId, "headline", "Hey");
  await wait(400);
  const undone = editor.undo();
  expect(editor.valueOf(clipId, "headline")).toBe("Meet MotionWright");
  answer.reject(new Error("The words are too long."));
  await undone;
  expect(project().name).toBe("New");
  expect(editor.state.open?.undo).toBe("Rename project");
  expect(words()).toEqual(["The words are too long."]);
});

test("undo of a change that has been sent waits for it, and shows it no more", async () => {
  await editor.openProject(LAUNCH);
  await rename("New");
  const { next } = holdBack("applyEdit");
  void rename("Newer");
  const names: string[] = [];
  const undone = editor.undo();
  const stop = editor.subscribe(() => names.push(project().name));
  await next();
  await undone;
  stop();
  expect(new Set(names)).toEqual(new Set(["New"]));
  expect(editor.state.answered?.project.name).toBe("New");
  expect(editor.state.said.text).toBe("Undone: Rename project");
  await editor.redo();
  expect(project().name).toBe("Newer");
});

test("redo brings back what was undone before it was sent, in the right order", async () => {
  await begin({ makePace: 1000 });
  const [, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  await wait(400);
  await editor.undo();
  await editor.undo();
  expect(clips(1)).toHaveLength(1);
  expect(editor.state.open?.redo).toBe("Split clip");
  await editor.redo();
  expect(clips(1)).toHaveLength(2);
  expect(editor.state.open?.redo).toBe("Change headline");
  void editor.redo();
  await wait(5000);
  expect(graphicOf(second)?.values.headline).toBe("Only here");
  expect(editor.state.open?.redo).toBeNull();
});

test("a new change ends what could be redone, also before it is sent", async () => {
  await begin({ makePace: 1000 });
  const [, second] = await splitTitle();
  editor.setValue(second, "headline", "Only here");
  await wait(400);
  await editor.undo();
  await rename("New");
  await editor.redo();
  expect(editor.valueOf(second, "headline")).toBe("Meet MotionWright");
  expect(editor.state.open?.redo).toBeNull();
});

test("undo while a graphic is made takes back that graphic", async () => {
  await begin({ makePace: 1000 });
  await editor.openProject(LAUNCH);
  await rename("New");
  const count = () => project().tracks.flatMap((track) => track.clips).length;
  const before = count();
  const [title] = await app.graphicTemplates();
  if (!title) throw new Error("There are no templates.");
  void editor.addGraphic(title, { trackId: project().tracks[1]?.id ?? "", start: 2000 });
  await wait(100);
  void editor.undo();
  expect(editor.state.making).toEqual([]);
  await wait(5000);
  expect(count()).toBe(before);
  expect(project().name).toBe("New");
});

test("a change made while an undo waits is shown at once, and has its name", async () => {
  await editor.openProject(LAUNCH);
  await rename("New");
  const [clip] = clips(1);
  if (!clip) throw new Error("There is no clip.");
  const { next } = holdBack("undo");
  void editor.undo();
  void editor.edit(({ project }) => moveClips(project, [clip.id], 300));
  expect(clips(1)[0]?.start).toBe(clip.start + 300);
  expect(editor.state.open?.undo).toBe("Move clip");
  await editor.undo();
  expect(editor.state.said.text).toBe("Undone: Move clip");
  expect(clips(1)[0]?.start).toBe(clip.start);
  void editor.edit(({ project }) => moveClips(project, [clip.id], 200));
  await next();
  expect(clips(1)[0]?.start).toBe(clip.start + 200);
  expect(project().name).toBe("My launch video");
  expect(editor.state.answered?.project).toEqual(project());
});

test("a change whose clip is gone when its turn comes tells the user", async () => {
  const [, second] = await splitTitle();
  const { next } = holdBack("undo");
  void editor.undo();
  editor.setValue(second, "headline", "Too late");
  editor.release(`${second}/headline`);
  await next();
  expect(clips(1).map(({ id }) => id)).not.toContain(second);
  expect(words()).toEqual([
    "“Change headline” could not be made, because its clip is not there any more.",
  ]);
  expect(editor.state.isWaiting).toBe(false);
});

// ---- Whether all is saved ----

test("knows of everything that is not in the project yet", async () => {
  await editor.openProject(LAUNCH);
  expect(editor.state.isWaiting).toBe(false);
  const { next } = holdBack("applyEdit");
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  expect(editor.state.isWaiting).toBe(true);
  await wait(400);
  expect(editor.state.isWaiting).toBe(true);
  await next();
  expect(editor.state.isWaiting).toBe(false);
  editor.setHolding(true);
  expect(editor.state.isWaiting).toBe(true);
  editor.setHolding(false);
  expect(editor.state.isWaiting).toBe(false);
});

// ---- Leaving, while something waits ----

test("leaving sends what is typed first", async () => {
  await editor.openProject(LAUNCH);
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  await editor.leave();
  expect(editor.state.open).toBeUndefined();
  await editor.openProject(LAUNCH);
  expect(graphicOf(clips(1)[0]?.id ?? "")?.values.headline).toBe("Hey");
});

const WAYS_OUT = [
  { way: "leaving the project", command: "closeProject", go: () => void editor.leave() },
  {
    way: "closing the app",
    command: "readyToClose",
    go: () => app.send("closing", { attempt: 1 }),
  },
] as const;

test.each(WAYS_OUT)("$way sends a nudge that is made while it waits", async ({ command, go }) => {
  await editor.openProject(LAUNCH);
  const [clip] = clips(1);
  if (!clip) throw new Error("There is no clip.");
  delayFirst("applyEdit", 700);
  const starts: number[] = [];
  const real = app[command] as (...args: unknown[]) => Promise<void>;
  const close = vi.fn(async (...args: unknown[]) => {
    starts.push((await app.openProject(LAUNCH)).project.tracks[1]?.clips[0]?.start ?? -1);
    return real(...args);
  });
  Object.assign(app, { [command]: close });
  // The timeline keeps a nudge to itself until it is asked for it.
  let nudge: (() => void) | undefined;
  editor.onSettle(() => {
    const send = nudge;
    nudge = undefined;
    send?.();
  });
  void rename("New");
  go();
  await wait(690);
  nudge = () => void editor.edit(({ project }) => moveClips(project, [clip.id], 1));
  await wait(1000);
  expect(close).toHaveBeenCalledOnce();
  expect(starts).toEqual([clip.start + 1]);
});

test.each(WAYS_OUT)("$way sends words that are typed while it waits", async ({ command, go }) => {
  await editor.openProject(LAUNCH);
  const clipId = clips(1)[0]?.id ?? "";
  delayFirst("applyEdit", 700);
  const words: unknown[] = [];
  const real = app[command] as (...args: unknown[]) => Promise<void>;
  const close = vi.fn(async (...args: unknown[]) => {
    words.push((await app.openProject(LAUNCH)).graphics[0]?.values.headline);
    return real(...args);
  });
  Object.assign(app, { [command]: close });
  void rename("New");
  go();
  await wait(690);
  editor.setValue(clipId, "headline", "At the last moment");
  await wait(1000);
  expect(close).toHaveBeenCalledOnce();
  expect(words).toEqual(["At the last moment"]);
});

test("the 3 seconds count for all that is waited for, not for each change anew", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  let nudges = 0;
  editor.onSettle(() => {
    nudges += 1;
    if (nudges === 2) void rename("Newer");
  });
  void rename("New");
  nudges = 0;
  void editor.leave();
  await wait(2000);
  await next();
  await wait(900);
  expect(editor.state.question).toBeUndefined();
  await wait(200);
  expect(editor.state.question?.reason).toMatch(/still working on this/);
});

test("leaving asks after 3 seconds if a change gets no answer", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const close = vi.spyOn(app, "closeProject");
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  void editor.leave();
  await wait(2900);
  expect(editor.state.question).toBeUndefined();
  await wait(200);
  expect(editor.state.question).toMatchObject({
    leaving: "project",
    reason: "MotionWright is still working on this: Change headline.",
  });
  expect(editor.state.isMoving).toBe(false);
  expect(close).not.toHaveBeenCalled();

  // Trying again waits again, and works once the answer is there.
  void editor.tryLeavingAgain();
  expect(editor.state.question?.isTrying).toBe(true);
  await wait(3100);
  expect(editor.state.question?.isTrying).toBe(false);
  await next();
  await editor.tryLeavingAgain();
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
  expect(editor.state.open).toBeUndefined();
});

test("a project whose change gets no answer can be closed without it", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const close = vi.spyOn(app, "closeProject");
  void rename("New");
  void editor.leave();
  await wait(3100);
  await editor.leaveWithoutSaving();
  expect(close).toHaveBeenCalledExactlyOnceWith(true);
  expect(editor.state).toMatchObject({ open: undefined, isWaiting: false, question: undefined });
  // An answer that comes after all opens nothing.
  await next();
  expect(editor.state.open).toBeUndefined();
  expect(words()).toEqual([]);
});

test("a project that is being closed takes no more changes, and says so after 3 seconds", async () => {
  await editor.openProject(LAUNCH);
  const clipId = clips(1)[0]?.id ?? "";
  const { next } = holdBack("closeProject");
  const edit = vi.spyOn(app, "applyEdit");
  void editor.leave();
  await wait(0);
  expect(editor.state).toMatchObject({ isClosing: true, question: undefined });
  editor.setValue(clipId, "headline", "Cut off");
  expect(await rename("New")).toBe(false);
  await editor.undo();
  expect(editor.state).toMatchObject({ typed: {}, isWaiting: false });
  expect(project().name).toBe("My launch video");
  await wait(3000);
  expect(editor.state.question).toMatchObject({
    leaving: "project",
    reason: "The project closes as soon as it is saved.",
    canGoOn: false,
  });
  // That cannot be kept, so it does nothing.
  editor.goOnWorking();
  expect(editor.state.question).toBeDefined();
  await next();
  expect(edit).not.toHaveBeenCalled();
  expect(editor.state).toMatchObject({ open: undefined, question: undefined, isClosing: false });
});

test("a closing that is refused late gives the project back", async () => {
  await editor.openProject(LAUNCH);
  const answer = Promise.withResolvers<null>();
  vi.spyOn(app, "closeProject").mockReturnValueOnce(answer.promise as never);
  void editor.leave();
  await wait(5000);
  answer.reject(new Error("The disk is full."));
  await wait(0);
  expect(editor.state).toMatchObject({
    isClosing: false,
    question: { reason: "The disk is full.", canGoOn: true },
  });
  editor.goOnWorking();
  expect(await rename("New")).toBe(true);
});

test("an answer to a closing that was given up closes no other project", async () => {
  await editor.openProject(LAUNCH);
  const answer = Promise.withResolvers<null>();
  vi.spyOn(app, "closeProject").mockReturnValueOnce(answer.promise as never);
  void editor.leave();
  await wait(3100);
  await editor.leaveWithoutSaving();
  expect(editor.state.open).toBeUndefined();
  await editor.openProject(LAUNCH);
  answer.resolve(null);
  await wait(0);
  expect(editor.state.open).toBeDefined();
  expect(await rename("New")).toBe(true);
});

test("going on working while a change is waited for stops the leaving", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const close = vi.spyOn(app, "closeProject");
  void rename("New");
  void editor.leave();
  await wait(3100);
  void editor.tryLeavingAgain();
  await wait(100);
  expect(editor.state.question?.canGoOn).toBe(true);
  editor.goOnWorking();
  await next();
  await wait(5000);
  expect(close).not.toHaveBeenCalled();
  expect(editor.state).toMatchObject({ question: undefined, isClosing: false });
  const renamed = rename("Newer");
  await next();
  expect(await renamed).toBe(true);
});

test("closing without saving that fails still leaves a project that is saved after all", async () => {
  await editor.openProject(LAUNCH);
  const saved = Promise.withResolvers<null>();
  const unsaved = Promise.withResolvers<null>();
  vi.spyOn(app, "closeProject")
    .mockReturnValueOnce(saved.promise as never)
    .mockReturnValueOnce(unsaved.promise as never);
  void editor.leave();
  await wait(3100);
  void editor.leaveWithoutSaving();
  expect(editor.state.question).toMatchObject({ canGoOn: false, isTrying: true });
  unsaved.reject(new Error("The folder is in use."));
  await wait(0);
  expect(editor.state).toMatchObject({
    isClosing: true,
    question: { reason: "The folder is in use.", canGoOn: false, isTrying: false },
  });
  saved.resolve(null);
  await wait(0);
  expect(editor.state).toMatchObject({ open: undefined, isClosing: false });
});

test("a change that is refused while leaving stops the leaving", async () => {
  await editor.openProject(LAUNCH);
  const close = vi.spyOn(app, "closeProject");
  refuseNext("The words are too long.");
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  await editor.leave();
  expect(close).not.toHaveBeenCalled();
  expect(editor.state.question).toBeUndefined();
  expect(editor.state.open).toBeDefined();
  expect(words()).toEqual(["The words are too long."]);
  await editor.leave();
  expect(editor.state.open).toBeUndefined();
});

test("trying again to close the app sends what is held back first", async () => {
  await editor.openProject(LAUNCH);
  quitBlocked("The disk is full.", false);
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  const order: string[] = [];
  for (const name of ["applyEdit", "closeProject", "quitWithoutSaving"] as const) {
    const real = app[name] as (...args: unknown[]) => Promise<never>;
    vi.spyOn(app, name).mockImplementation((...args: unknown[]) => {
      order.push(name);
      return real(...args);
    });
  }
  await editor.tryLeavingAgain();
  expect(order).toEqual(["applyEdit", "closeProject", "quitWithoutSaving"]);
});

test("a state of the project that comes after it was left does not open it again", async () => {
  await editor.openProject(LAUNCH);
  const { open } = editor.state;
  if (!open) throw new Error("No project is open.");
  await editor.leave();
  app.send("projectChanged", { ...open, revision: open.revision + 10 });
  expect(editor.state.open).toBeUndefined();
  await editor.openProject(LAUNCH);
  expect(editor.state.open).toBeDefined();
});

// ---- Closing the app ----

test("closing the app sends what is held back, and then says that all is in the project", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const ready = vi.spyOn(app, "readyToClose");
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  app.send("closing", { attempt: 7 });
  await wait(100);
  expect(ready).not.toHaveBeenCalled();
  await next();
  expect(ready).toHaveBeenCalledExactlyOnceWith(7, null);
  expect(editor.state.question).toBeUndefined();
});

test("closing the app is answered within 2.5 seconds, also if a change is not", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const ready = vi.spyOn(app, "readyToClose");
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  app.send("closing", { attempt: 1 });
  await wait(2400);
  expect(ready).not.toHaveBeenCalled();
  await wait(100);
  const reason = "MotionWright is still working on this: Change headline.";
  expect(ready).toHaveBeenCalledExactlyOnceWith(1, reason);
  expect(editor.state.question).toMatchObject({ leaving: "app", reason });
  // Once the change is made, the next attempt goes through.
  await next();
  app.send("closing", { attempt: 2 });
  await wait(0);
  expect(ready).toHaveBeenLastCalledWith(2, null);
});

test("a change that is refused while the app closes keeps it open, and says why", async () => {
  await editor.openProject(LAUNCH);
  refuseNext("The words are too long.");
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  app.send("closing", { attempt: 1 });
  await wait(0);
  expect(editor.state.question).toMatchObject({
    leaving: "app",
    reason: "The words are too long.",
  });
  expect(editor.state.open).toBeDefined();
});

test("closing the app waits for a graphic that is still being made", async () => {
  await begin({ makePace: 60_000 });
  await editor.openProject(LAUNCH);
  const [title] = await app.graphicTemplates();
  if (title) void editor.addGraphic(title);
  app.send("closing", { attempt: 1 });
  await wait(2500);
  expect(editor.state.question?.reason).toBe(
    "MotionWright is still working on this: Add opening title.",
  );
});

test("nothing can be changed once the app may close, until it says why it cannot", async () => {
  await editor.openProject(LAUNCH);
  vi.spyOn(app, "readyToClose").mockResolvedValue(null as never);
  app.send("closing", { attempt: 1 });
  await wait(0);
  expect(editor.state).toMatchObject({ isClosing: true, question: undefined });
  expect(await rename("New")).toBe(false);
  await wait(3000);
  expect(editor.state.question).toMatchObject({
    leaving: "app",
    reason: "MotionWright closes as soon as the project is saved.",
    canGoOn: false,
    times: 0,
  });
  const reason = "The project is still being saved.";
  quitBlocked(reason, true);
  editor.goOnWorking();
  expect(editor.state.question).toMatchObject({ reason, canGoOn: false, times: 1 });
  expect(editor.state.isClosing).toBe(true);
  quitBlocked("The disk is full.", false);
  expect(editor.state.question).toMatchObject({ reason: "The disk is full.", canGoOn: true });
  editor.goOnWorking();
  expect(editor.state).toMatchObject({ question: undefined, isClosing: false });
  expect(await rename("New")).toBe(true);
});

test("an answer that comes after the app has refused to close locks nothing", async () => {
  await editor.openProject(LAUNCH);
  vi.spyOn(app, "readyToClose").mockResolvedValue(null as never);
  const { next } = holdBack("applyEdit");
  void rename("New");
  app.send("closing", { attempt: 1 });
  await wait(100);
  quitBlocked("The disk is full.", false);
  await next();
  expect(editor.state).toMatchObject({ isClosing: false, question: { canGoOn: true } });
});

test("trying again to close the app offers to go on only until the project is closing", async () => {
  await editor.openProject(LAUNCH);
  quitBlocked("The disk is full.", false);
  const { next } = holdBack("closeProject");
  const quit = vi.spyOn(app, "quitWithoutSaving");
  void editor.tryLeavingAgain();
  await wait(0);
  expect(editor.state.question).toMatchObject({ canGoOn: false, isTrying: true });
  await wait(3000);
  expect(editor.state.question).toMatchObject({
    ...{ leaving: "app", canGoOn: false, isTrying: false },
    reason: "MotionWright closes as soon as the project is saved.",
  });
  await next();
  expect(quit).toHaveBeenCalledOnce();
});

// ---- Leaving while an export or an import is under way ----

const WORK = [
  // Each takes some seconds.
  { work: "an export", begin: () => void editor.startExport(1) },
  { work: "an import", begin: () => void editor.importFiles(["C:\\Videos\\harbour.mp4"]) },
] as const;
const [LEAVE_PROJECT, CLOSE_APP] = WAYS_OUT;
const [EXPORT] = WORK;
const LEAVING = [
  ...WORK.map((work) => ({ ...LEAVE_PROJECT, ...work, leaving: "project" })),
  ...WORK.map((work) => ({ ...CLOSE_APP, ...work, leaving: "app" })),
];
/** The work that is still under way, by what the window knows of it. */
const isAtWork = () =>
  editor.state.export?.state === "rendering" ||
  editor.state.export?.state === "combining" ||
  editor.state.imports.some(({ state }) => state === "copying" || state === "preparing");

/** Begins the work and then leaves, so that the question is there. */
async function leaveAtWork({ begin: work, go }: { begin: () => void; go: () => void }) {
  await begin({ pace: 1000 });
  await editor.openProject(LAUNCH);
  const calls = {
    close: vi.spyOn(app, "closeProject"),
    quit: vi.spyOn(app, "quitWithoutSaving"),
    ready: vi.spyOn(app, "readyToClose"),
    cancel: vi.spyOn(app, "cancelExport"),
  };
  work();
  await wait(100);
  expect(isAtWork()).toBe(true);
  go();
  await wait(0);
  return calls;
}

test.each(LEAVING)("$way asks first while $work is under way", async (one) => {
  const { close, quit, ready, cancel } = await leaveAtWork(one);
  expect(editor.state.question).toMatchObject({
    ...{ about: "work", leaving: one.leaving, canGoOn: true },
  });
  // The user can take their time. Nothing ends meanwhile.
  await wait(500);
  expect(isAtWork()).toBe(true);
  expect(editor.state).toMatchObject({ isClosing: false, open: {} });
  for (const call of [close, quit, cancel]) expect(call).not.toHaveBeenCalled();
  // The app has heard at once that it may not close.
  if (one.leaving === "app") {
    expect(ready).toHaveBeenCalledExactlyOnceWith(1, expect.stringContaining("not finished"));
  }
});

test.each(LEAVING)("$way can be given up for $work, which then goes on", async (one) => {
  const { close, quit, cancel } = await leaveAtWork(one);
  editor.goOnWorking();
  expect(editor.state.question).toBeUndefined();
  await wait(20_000);
  if (one.work === "an export") expect(editor.state.export?.state).toBe("done");
  else expect(project().media).toHaveLength(4);
  for (const call of [close, quit, cancel]) expect(call).not.toHaveBeenCalled();
  expect(await rename("New")).toBe(true);
});

test.each(LEAVING)("$way in spite of $work saves what was typed last", async (one) => {
  const { close, quit } = await leaveAtWork(one);
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  await editor.closeAnyway();
  expect(close).toHaveBeenCalledExactlyOnceWith(false);
  expect(quit).toHaveBeenCalledTimes(one.leaving === "app" ? 1 : 0);
  expect(editor.state.question).toBeUndefined();
  const again = await app.openProject(LAUNCH);
  expect(again.graphics[0]?.values.headline).toBe("Hey");
});

test.each(LEAVING)("$way in spite of $work asks once more if it cannot be saved", async (one) => {
  const { quit } = await leaveAtWork(one);
  app.send("saveChanged", { state: "failed", reason: "The disk is full." });
  await editor.closeAnyway();
  expect(editor.state.question).toMatchObject({
    ...{ about: "saving", leaving: one.leaving, reason: "The disk is full.", canGoOn: true },
  });
  // The user has said already that the work may end.
  app.send("closing", { attempt: 2 });
  await wait(0);
  expect(editor.state.question).toMatchObject({ about: "saving", leaving: "app" });
  // Who goes on after all is asked again the next time.
  editor.goOnWorking();
  one.go();
  await wait(0);
  expect(editor.state.question?.about).toBe("work");
  expect(quit).not.toHaveBeenCalled();
});

test.each(LEAVING)("$way is not asked about any more once $work has ended", async (one) => {
  const { close, quit } = await leaveAtWork(one);
  await wait(20_000);
  expect(isAtWork()).toBe(false);
  expect(editor.state).toMatchObject({ question: undefined, isClosing: false, open: {} });
  for (const call of [close, quit]) expect(call).not.toHaveBeenCalled();
});

test("closing the app a second time asks again, and the app hears that it is shown", async () => {
  const { ready, quit } = await leaveAtWork({ ...EXPORT, ...CLOSE_APP });
  expect(editor.state.question?.times).toBe(1);
  app.send("closing", { attempt: 2 });
  await wait(0);
  expect(ready).toHaveBeenLastCalledWith(2, expect.stringContaining("not finished"));
  expect(editor.state.question).toMatchObject({ about: "work", leaving: "app", times: 2 });
  expect(quit).not.toHaveBeenCalled();
});

test("closing the app while the question about the project is there asks about the app", async () => {
  const { quit } = await leaveAtWork({ ...EXPORT, ...LEAVE_PROJECT });
  app.send("closing", { attempt: 1 });
  await wait(0);
  expect(editor.state.question).toMatchObject({ about: "work", leaving: "app" });
  await editor.closeAnyway();
  expect(quit).toHaveBeenCalledOnce();
});

test("an app that closes all the same does not offer to go on working", async () => {
  await leaveAtWork({ ...EXPORT, ...CLOSE_APP });
  // As when the window was too slow to answer.
  quitBlocked("The project is still being saved.", true);
  expect(editor.state.question).toMatchObject({ about: "saving", canGoOn: false });
  // It cannot be saved, so the app stays after all, and the export with it.
  quitBlocked("The disk is full.", false);
  expect(editor.state.question).toMatchObject({ about: "work", canGoOn: true });
});

test("work that ends before the app has answered leaves no question behind", async () => {
  await begin({ pace: 1000 });
  await editor.openProject(LAUNCH);
  const shown = vi.spyOn(app, "quitBlockedShown");
  const ready = vi.spyOn(app, "readyToClose").mockResolvedValue(null as never);
  void editor.startExport(1);
  await wait(100);
  app.send("closing", { attempt: 1 });
  await wait(0);
  const reason = ready.mock.calls[0]?.[1] ?? "";
  app.send("exportChanged", { state: "done", file: "C:\\video.mp4" });
  quitBlocked(reason, false);
  expect(editor.state).toMatchObject({ question: undefined, isClosing: false, open: {} });
  // Without that, the app would take the window for broken.
  expect(shown).toHaveBeenCalledOnce();
});

test("work that begins while the project is about to be closed is asked about too", async () => {
  await begin({ pace: 1000 });
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const close = vi.spyOn(app, "closeProject");
  void rename("New");
  void editor.leave();
  await wait(100);
  app.send("filesDropped", ["C:\\Videos\\harbour.mp4"]);
  await wait(100);
  await next();
  expect(close).not.toHaveBeenCalled();
  expect(editor.state.question).toMatchObject({ about: "work", leaving: "project" });
});

test("an export that still waits for a change begins no more once the user has left", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const start = vi.spyOn(app, "startExport");
  void rename("New");
  void editor.startExport(1);
  void editor.leave();
  await wait(0);
  expect(editor.state.question?.about).toBe("work");
  void editor.closeAnyway();
  await next();
  await wait(100);
  expect(editor.state.open).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
});

// ---- Exporting, while something waits ----

test("an export waits for the changes before it, and says so after 3 seconds", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const start = vi.spyOn(app, "startExport");
  editor.setValue(clips(1)[0]?.id ?? "", "headline", "Hey");
  void editor.startExport(1);
  expect(editor.state.export).toEqual({ state: "settling", waitingFor: undefined });
  await wait(3100);
  expect(editor.state.export).toEqual({
    state: "settling",
    waitingFor: "MotionWright is still working on this: Change headline.",
  });
  expect(start).not.toHaveBeenCalled();
  await next();
  expect(start).toHaveBeenCalledOnce();
});

test("an export can be cancelled while it waits", async () => {
  await editor.openProject(LAUNCH);
  const { next } = holdBack("applyEdit");
  const start = vi.spyOn(app, "startExport");
  void rename("New");
  void editor.startExport(1);
  await wait(3100);
  await editor.cancelExport();
  expect(editor.state.export).toEqual({ state: "cancelled" });
  await next();
  await wait(10_000);
  expect(start).not.toHaveBeenCalled();
  expect(editor.state.export).toEqual({ state: "cancelled" });
});

test("an export does not start without a change that was refused", async () => {
  await editor.openProject(LAUNCH);
  const start = vi.spyOn(app, "startExport");
  refuseNext("The words are too long.");
  void rename("New");
  await editor.startExport(1);
  expect(start).not.toHaveBeenCalled();
  expect(editor.state.export).toEqual({
    state: "failed",
    reason: "Your last change could not be made, so nothing was exported. The words are too long.",
  });
});

// ---- Files ----

test("asks for a view that cannot be read once, until it is told to ask again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const mediaView = vi.fn(async () => Promise.reject(new Error("The file is gone.")));
  await begin({}, { mediaView });
  await editor.openProject(LAUNCH);
  await wait(0);
  const count = project().media.length;
  expect(mediaView).toHaveBeenCalledTimes(count);
  for (const name of ["One", "Two", "Three"]) await rename(name);
  expect(mediaView).toHaveBeenCalledTimes(count);
  app.send("mediaViewChanged", { mediaId: project().media[0]?.id ?? "" });
  expect(mediaView).toHaveBeenCalledTimes(count + 1);
});

test("says what to do with files that are dropped too early", async () => {
  await begin({ firstLaunch: true, pace: 1000 });
  app.send("filesDropped", ["C:\\film.mp4"]);
  expect(words()).toEqual([
    "MotionWright is still getting ready. Once it is, make or open a project, and drop your files on it.",
  ]);
  await wait(60_000);
  app.send("filesDropped", ["C:\\film.mp4"]);
  expect(words().at(-1)).toBe("Make or open a project first. Then drop your files on it.");
});

test("a problem that the stage tells of ends when the stage says so", async () => {
  await editor.openProject(LAUNCH);
  let tell: (problem: { clipId: string; message: string | null }) => void = () => {};
  const stage = {
    ...{ frame: 0, playing: false },
    on: (event: string, listener: typeof tell) => {
      if (event === "problem") tell = listener;
      return () => {};
    },
  } as unknown as Parameters<Editor["showOn"]>[0];
  editor.showOn(stage);
  const clipId = clips(2)[0]?.id ?? "";
  tell({ clipId, message: "The film cannot be played." });
  expect(editor.state.clipProblems).toEqual({ [clipId]: "The film cannot be played." });
  tell({ clipId, message: null });
  expect(editor.state.clipProblems).toEqual({});
});

test("what a change does not touch stays the very same, so it is not drawn again", async () => {
  await editor.openProject(LAUNCH);
  const before = editor.state.open;
  await rename("New");
  const after = editor.state.open;
  expect(after?.project.name).toBe("New");
  expect(after?.project).not.toBe(before?.project);
  expect(after?.project.tracks).toBe(before?.project.tracks);
  expect(after?.project.frameRate).toBe(before?.project.frameRate);
  expect(after?.graphics).toBe(before?.graphics);
  // Nor when the app answers with what is shown already.
  const [clip] = clips(1);
  if (!clip) throw new Error("There is no clip.");
  const { next } = holdBack("applyEdit");
  void editor.edit(({ project }) => moveClips(project, [clip.id], 300));
  const shown = project();
  expect(shown.tracks[0]).toBe(after?.project.tracks[0]);
  await next();
  expect(editor.state.isWaiting).toBe(false);
  expect(project()).toBe(shown);
});
