// Many random things done in a row, while the app answers late, refuses or says nothing.
import { deleteClips, moveClips, splitAt } from "@motionwright/timeline-ui";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFakeApp } from "./fake-app.ts";
import type { App, EditRequest, ProjectState } from "./real-app.ts";
import { Editor } from "./state.ts";

const LAUNCH = "C:\\Users\\You\\Documents\\MotionWright\\My launch video";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Numbers from 0 up to 1 that are the same each time for the same seed. */
function numbers(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/**
 * Lets commands take up to `slowest` milliseconds. With `refusals`, some are refused, and in some
 * runs one is left without an answer until `answerAll`.
 */
function makeSlow(app: App, next: () => number, slowest: number, refusals?: string[]) {
  let running = 0;
  const lost: (() => void)[] = [];
  let mayLose = refusals !== undefined && next() < 0.25;
  const slow =
    <Args extends unknown[], Answer>(real: (...args: Args) => Promise<Answer>, own = 1) =>
    async (...args: Args) => {
      running += own;
      expect(running, "the changes under way").toBeLessThan(2);
      if (mayLose && next() < 0.2) {
        mayLose = false;
        await new Promise<void>((resolve) => lost.push(resolve));
      } else await new Promise((resolve) => setTimeout(resolve, next() * slowest));
      running -= own;
      if (refusals && next() < 0.12) {
        const reason = `Refused, number ${refusals.length + 1}.`;
        refusals.push(reason);
        throw new Error(reason);
      }
      return real(...args);
    };
  Object.assign(app, {
    applyEdit: slow(app.applyEdit),
    undo: slow(app.undo),
    redo: slow(app.redo),
    // A copy that is no longer wanted may still be under way while the next change is sent.
    copyGraphic: slow(app.copyGraphic, 0),
    addGraphic: slow(app.addGraphic),
  });
  return () => {
    for (const answer of lost.splice(0)) answer();
  };
}

/** The clips of a track in the order in which they are played. The project keeps no order. */
const inOrder = (track: ProjectState["project"]["tracks"][number]) =>
  track.clips.toSorted((a, b) => a.start - b.start);
const clipsOf = (state: ProjectState | undefined) => state?.project.tracks.flatMap(inOrder) ?? [];

/** What was asked for: the edits that would change something, and the last words for each clip. */
interface Asked {
  edits: Promise<boolean>[];
  words: Map<string, string>;
}

/** One of the first `kinds` things that a user does. The last two are undo and redo. */
function act(editor: Editor, next: () => number, asked: Asked, kinds = 9) {
  const { open } = editor.state;
  if (!open) throw new Error("No project is open.");
  const clips = clipsOf(open);
  const pick = <T>(all: readonly T[]) => all[Math.floor(next() * all.length)];
  const words = `Words ${Math.floor(next() * 1000)}`;
  const graphics = clips.filter(({ source }) => source.type === "graphic");
  const clip = pick(clips);
  const edit = (make: (state: ProjectState) => EditRequest | undefined) => {
    let hasEffect = false;
    const isMade = editor.edit((state) => {
      const request = make(state);
      hasEffect = request !== undefined;
      return request;
    });
    if (hasEffect) asked.edits.push(isMade);
  };
  const what = Math.floor(next() * kinds);
  if (what <= 2) {
    const title = pick(graphics);
    if (!title) return;
    const typed = next() < 0.2 ? "Meet MotionWright" : words;
    editor.setValue(title.id, "headline", typed);
    asked.words.set(title.id, typed);
  } else if (what === 3 && clip) {
    const by = Math.round(next() * 200 - 60);
    edit(({ project }) => moveClips(project, [clip.id], by));
  } else if (what === 4 && clip && clip.length > 2) {
    const at = clip.start + 1 + Math.floor(next() * (clip.length - 1));
    edit(({ project }) => splitAt(project, [clip.id], at));
  } else if (what === 5) {
    edit(() => ({ label: "Rename project", edits: [{ type: "renameProject", name: words }] }));
  } else if (what === 6 && clip && clips.length > 4) {
    edit(({ project }) => deleteClips(project, [clip.id]));
  } else if (what === 7) void editor.undo();
  else if (what === 8) void editor.redo();
}

test("at rest, window and project agree, and nothing is gone without a word", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const next = numbers(seed);
    const app = createFakeApp({ pace: 0, renderPace: 0 });
    const editor = new Editor(app);
    await editor.start();
    await editor.openProject(LAUNCH);
    const refusals: string[] = [];
    const answerAll = makeSlow(app, next, seed % 3 === 0 ? 20_000 : 5000, refusals);
    const heard = new Map<string, string>();
    editor.subscribe(() => {
      for (const { id, text } of editor.state.notices) heard.set(id, text);
    });
    const asked: Asked = { edits: [], words: new Map() };
    const hasUndo = seed % 2 === 0;
    for (let n = 0; n < 14; n++) {
      act(editor, next, asked, hasUndo ? 9 : 7);
      await vi.advanceTimersByTimeAsync(next() < 0.5 ? 0 : next() * 2500);
    }
    // What gets no answer holds the rest up, and the window goes on saying so.
    await vi.advanceTimersByTimeAsync(400_000);
    answerAll();
    await vi.advanceTimersByTimeAsync(400_000);

    const { open, answered, isWaiting, typed, making, copying } = editor.state;
    const at = `seed ${seed}`;
    expect({ isWaiting, typed, making, copying }, at).toEqual({
      ...{ isWaiting: false, typed: {}, making: [], copying: [] },
    });
    // What was taken back before it was sent can only be brought back by the window.
    expect({ ...open, redo: null }, at).toEqual({ ...answered, redo: null });
    const now = await app.openProject(LAUNCH);
    expect(open?.project, at).toEqual(now.project);
    const messages = [...heard.values()];
    expect(messages, at).toEqual(expect.arrayContaining(refusals));
    const lost = (await Promise.all(asked.edits)).filter((isMade) => !isMade);
    if (!hasUndo) {
      expect(messages.length, at).toBeGreaterThanOrEqual(lost.length);
      if (messages.length === 0) expect(wordsOf(open), at).toMatchObject(shownOf(asked, open));
    }
    editor.stop();
  }
});

/** The words of each title in the project. */
const wordsOf = (state: ProjectState | undefined) =>
  Object.fromEntries(
    clipsOf(state).flatMap(({ id, source }) => {
      if (source.type !== "graphic") return [];
      const graphic = state?.graphics.find((one) => one.id === source.graphicId);
      return [[id, graphic?.values.headline]];
    }),
  );

/** The last words that were asked for, for the clips that are still there. */
const shownOf = ({ words }: Asked, state: ProjectState | undefined) =>
  Object.fromEntries(
    clipsOf(state).flatMap(({ id }) => (words.has(id) ? [[id, words.get(id)]] : [])),
  );

/** The project without its ids, which are new in each run. */
const without = ({ project, graphics }: ProjectState) => ({
  name: project.name,
  tracks: project.tracks.map((track) =>
    inOrder(track).map(({ id, source, ...clip }) => ({
      ...clip,
      shows:
        source.type === "graphic"
          ? graphics.find((one) => one.id === source.graphicId)?.values
          : source.mediaId,
    })),
  ),
});

test("a slow app ends where a fast one does", async () => {
  for (let seed = 100; seed < 130; seed++) {
    const ends = [];
    for (const slowest of [0, 9000]) {
      const app = createFakeApp({ pace: 0, renderPace: 0 });
      const editor = new Editor(app);
      await editor.start();
      await editor.openProject(LAUNCH);
      makeSlow(app, numbers(-seed), slowest);
      const next = numbers(seed);
      for (let n = 0; n < 14; n++) {
        act(editor, next, { edits: [], words: new Map() }, 7);
        await vi.advanceTimersByTimeAsync(next() < 0.5 ? 0 : next() * 2500);
      }
      await vi.advanceTimersByTimeAsync(400_000);
      expect(editor.state.notices, `seed ${seed}`).toEqual([]);
      if (editor.state.open) ends.push(without(editor.state.open));
      editor.stop();
    }
    expect(ends[1], `seed ${seed}`).toEqual(ends[0]);
  }
});

test("whatever is done until the project closes is in it", async () => {
  let changedMeanwhile = 0;
  for (let seed = 200; seed < 240; seed++) {
    const next = numbers(seed);
    const app = createFakeApp({ pace: 0, renderPace: 0 });
    const editor = new Editor(app);
    await editor.start();
    await editor.openProject(LAUNCH);
    makeSlow(app, next, 700);
    // Like the timeline, this keeps a nudge to itself until it rests or is asked for it.
    let nudged: { clip: string; by: number; timer: ReturnType<typeof setTimeout> } | undefined;
    const send = () => {
      if (!nudged) return;
      const { clip, by, timer } = nudged;
      clearTimeout(timer);
      nudged = undefined;
      void editor.edit(({ project }) => moveClips(project, [clip], by));
    };
    editor.onSettle(send);
    const nudge = () => {
      const clip = clipsOf(editor.state.open).at(-1)?.id ?? "";
      clearTimeout(nudged?.timer);
      nudged = { clip, by: (nudged?.by ?? 0) + 1, timer: setTimeout(send, 400) };
    };
    const at = `seed ${seed}`;
    const closed = vi.fn(async (..._: unknown[]) => {
      // If it takes too long, the app is told what is missing, and stays open.
      if (closed.mock.lastCall?.[1]) return;
      expect({ nudged, isWaiting: editor.state.isWaiting }, at).toEqual({ isWaiting: false });
      const { project } = await app.openProject(LAUNCH);
      expect(editor.state.open?.project, at).toEqual(project);
    });
    Object.assign(app, { closeProject: closed, readyToClose: closed });

    const asked: Asked = { edits: [], words: new Map() };
    act(editor, next, asked, 7);
    if (seed % 2 === 0) void editor.leave();
    else app.send("closing", { attempt: 1 });
    await vi.advanceTimersByTimeAsync(0);
    for (let n = 0; n < 4 && closed.mock.calls.length === 0; n++) {
      changedMeanwhile += 1;
      if (next() < 0.6) nudge();
      else act(editor, next, asked, 7);
      await vi.advanceTimersByTimeAsync(next() * 400);
    }
    await vi.advanceTimersByTimeAsync(4000);
    if (!editor.state.question) expect(closed, at).toHaveBeenCalledOnce();
    editor.stop();
  }
  expect(changedMeanwhile).toBeGreaterThan(20);
});
