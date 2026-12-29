// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import type { App, Clip, ProjectState } from "../../../apps/desktop/src/real-app.ts";
import { createStage, type PreviewSource, type Stage } from "./index.ts";

const clip = (start: number, length: number): Clip => ({
  id: `${start}`,
  source: { type: "media", mediaId: "missing" },
  ...{ start, length, trimStart: 0, speedPercent: 100, volumePercent: 100 },
  ...{ fadeIn: 0, fadeOut: 0, fit: "cover", transitionIn: null },
});
const state = (...clips: Clip[]) =>
  ({
    folder: "project",
    graphics: [],
    project: {
      ...{ frameRate: { num: 30, den: 1 }, sizes: [{ id: "16x9", width: 1920, height: 1080 }] },
      ...{ media: [], tracks: [{ kind: "footage", hidden: false, muted: false, clips }] },
    },
  }) as unknown as ProjectState;
/** Nothing ever comes from this one. */
const quiet = new Proxy({} as PreviewSource, { get: () => () => new Promise(() => {}) });

let stage: Stage;
let element: HTMLElement;
beforeEach(() => {
  vi.useFakeTimers();
  element = document.createElement("div");
  stage = createStage(element, quiet);
  stage.setProject(state(clip(60, 30), clip(0, 45)));
});
afterEach(() => {
  stage.close();
  vi.useRealTimers();
});

test("takes the whole app as its source", () => {
  expectTypeOf<App>().toExtend<PreviewSource>();
});

test("keeps time while it plays, and stops where the last clip ends", () => {
  const frames = vi.fn();
  const playing = vi.fn();
  stage.on("frame", frames);
  stage.on("playing", playing);
  expect([stage.frame, stage.playing]).toEqual([0, false]);

  stage.play();
  stage.play();
  expect(stage.playing).toBe(true);
  vi.advanceTimersByTime(1000);
  expect(stage.frame).toBeGreaterThanOrEqual(29);
  expect(stage.frame).toBeLessThanOrEqual(30);

  vi.advanceTimersByTime(3000);
  expect([stage.frame, stage.playing]).toEqual([89, false]);
  const heard = frames.mock.calls.map(([frame]) => frame);
  expect(heard).toEqual([...new Set(heard)].sort((a, b) => a - b));
  expect(heard.at(-1)).toBe(89);
  expect(playing.mock.calls).toEqual([[true], [false]]);
});

test("pauses, and goes on from there", () => {
  stage.play();
  vi.advanceTimersByTime(500);
  stage.pause();
  const { frame } = stage;
  vi.advanceTimersByTime(1000);
  expect(stage.frame).toBe(frame);
  stage.play();
  vi.advanceTimersByTime(200);
  expect(stage.frame).toBeGreaterThan(frame);
  expect(stage.frame).toBeLessThan(frame + 10);
});

test("goes to a frame, also while it plays, but not before the start", () => {
  stage.seek(50);
  expect([stage.frame, stage.playing]).toEqual([50, false]);
  stage.play();
  stage.seek(10);
  expect([stage.frame, stage.playing]).toEqual([10, true]);
  vi.advanceTimersByTime(200);
  expect(stage.frame).toBeLessThan(20);
  stage.seek(-5);
  expect(stage.frame).toBe(0);
});

test("plays from the start again when it is at the end", () => {
  stage.seek(89);
  stage.play();
  expect([stage.frame, stage.playing]).toEqual([0, true]);
});

test("has nothing to play in an empty project", () => {
  stage.setProject(state());
  stage.play();
  expect([stage.frame, stage.playing]).toEqual([0, false]);
});

test("pauses where the computer went to sleep", () => {
  stage.play();
  vi.advanceTimersByTime(500);
  const { frame } = stage;
  // No timer runs meanwhile, but the time has gone on.
  const now = performance.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now + 60_000);
  vi.advanceTimersByTime(20);
  clock.mockRestore();
  expect([stage.frame, stage.playing]).toEqual([frame, false]);
});

test("ends the problem of a clip that is deleted, so that it does not come back with it", () => {
  const told = vi.fn();
  stage.on("problem", told);
  vi.advanceTimersByTime(100);
  const message = "The file of this clip is missing.";
  expect(told.mock.calls).toContainEqual([{ clipId: "0", message }]);
  told.mockClear();
  stage.setProject(state(clip(60, 30)));
  expect(told.mock.calls).toEqual([[{ clipId: "0", message: null }]]);
});

describe("somebody who cannot see the stage", () => {
  const spoken = () => element.querySelector("[role=status]")?.textContent;
  const message = "The file of this clip is missing.";

  test("hears what is written on it", () => {
    vi.advanceTimersByTime(100);
    expect(element.querySelector("p")?.textContent).toBe(message);
    expect(spoken()).toBe(message);
  });

  test("does not hear the same words again and again", () => {
    vi.advanceTimersByTime(100);
    const said = vi.fn();
    const watching = new MutationObserver(said);
    const status = element.querySelector("[role=status]") as Element;
    watching.observe(status, { childList: true, subtree: true, characterData: true });
    // The playhead goes past the clip, and comes back to it.
    for (const frame of [50, 10, 50, 10]) {
      stage.seek(frame);
      vi.advanceTimersByTime(300);
      expect(element.querySelectorAll("p").length).toBe(frame === 10 ? 1 : 0);
    }
    expect(watching.takeRecords().flatMap(({ addedNodes }) => [...addedNodes])).toEqual([]);
    // After a minute it is news again.
    stage.seek(50);
    vi.advanceTimersByTime(60_000);
    stage.seek(10);
    vi.advanceTimersByTime(300);
    expect(watching.takeRecords().flatMap(({ addedNodes }) => [...addedNodes]).length).toBe(1);
  });
});

test("tells a listener nothing once it has stopped listening, or the stage is closed", () => {
  const stopped = vi.fn();
  const closed = vi.fn();
  stage.on("frame", stopped)();
  stage.on("frame", closed);
  stage.play();
  stage.close();
  vi.advanceTimersByTime(1000);
  expect(stopped).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
});
