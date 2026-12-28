import { describe, expect, it } from "vitest";

import { FramesOnScreen, Measurement, NO_TROUBLE, invalidReasons, refreshRate, spreadOf } from "./measure.ts";

const together = (frame: number) => ({ footage: frame, hyperframes: frame, remotion: frame });

describe("Measurement", () => {
  it("records how far each layer was from the clock, at worst", () => {
    const run = new Measurement(0, 10);
    run.add({ at: 0, clock: 5, shown: together(5) });
    run.add({ at: 16, clock: 6, shown: { footage: 6, hyperframes: 4, remotion: 7 } });
    run.add({ at: 33, clock: 6, shown: { footage: 5, hyperframes: 5, remotion: 6 } });
    expect(run.result()).toMatchObject({
      samples: 3,
      worstGapFrames: { footage: 1, hyperframes: 2, remotion: 1 },
      samplesOverOneFrame: 1,
    });
  });

  it("counts a refresh once however many layers were off", () => {
    const run = new Measurement(0, 10);
    run.add({ at: 0, clock: 5, shown: { footage: 1, hyperframes: 1, remotion: 9 } });
    run.add({ at: 16, clock: 5, shown: { footage: 4, hyperframes: 6, remotion: 5 } });
    expect(run.result().samplesOverOneFrame).toBe(1);
  });

  it("counts the frames shown by the layer that showed fewest", () => {
    const run = new Measurement(2, 6);
    for (const frame of [2, 3, 3, 4, 5]) run.add({ at: frame, clock: frame, shown: { ...together(frame), remotion: frame === 4 ? 3 : frame } });
    expect(run.result()).toMatchObject({ framesShown: 3, framesExpected: 4 });
  });

  it("does not count a frame shown before the measuring began", () => {
    const run = new Measurement(2, 4);
    run.add({ at: 0, clock: 2, shown: together(1) });
    run.add({ at: 1, clock: 3, shown: together(3) });
    expect(run.result().framesShown).toBe(1);
  });

  it("keeps details of the moments that were off, with the wait since the refresh before", () => {
    const run = new Measurement(0, 1800);
    run.add({ at: 1000, clock: 30, shown: together(30) });
    run.add({ at: 1200, clock: 36, shown: { ...together(36), remotion: 30 } });
    expect(run.result().offMoments).toEqual([{ clock: 36, footage: 36, hyperframes: 36, remotion: 30, sinceLastRefreshMs: 200 }]);
    for (let frame = 100; frame < 200; frame++) run.add({ at: frame * 33, clock: frame, shown: together(0) });
    expect(run.result().offMoments).toHaveLength(40);
    expect(run.result().samplesOverOneFrame).toBe(101);
  });
});

describe("FramesOnScreen", () => {
  it("counts a frame from when it reaches the screen, not from when it was announced", () => {
    const frames = new FramesOnScreen();
    expect(frames.at(0)).toBe(-1);
    frames.announce(7, 100);
    frames.announce(8, 133);
    expect(frames.at(99)).toBe(-1);
    expect(frames.at(100)).toBe(7);
    expect(frames.at(120)).toBe(7);
    expect(frames.at(133)).toBe(8);
    expect(frames.at(5000)).toBe(8);
  });

  it("follows a video that is moved backward", () => {
    const frames = new FramesOnScreen();
    frames.announce(900, 10);
    frames.announce(0, 20);
    expect(frames.at(30)).toBe(0);
  });
});

describe("spreadOf", () => {
  it("is the widest gap between two layers in one picture", () => {
    expect(spreadOf({ footage: 10, hyperframes: 11, remotion: 9 })).toBe(2);
    expect(spreadOf(together(4))).toBe(0);
  });

  it("is unknown when a marker could not be read", () => {
    expect(spreadOf({ footage: 10, hyperframes: null, remotion: 10 })).toBeNull();
  });
});

describe("refreshRate", () => {
  const ticks = (hz: number, count = 120) => Array.from({ length: count }, (_, index) => (index * 1000) / hz);

  it.each([59.94, 60, 75, 120, 144])("measures %d Hz", (hz) => {
    expect(refreshRate(ticks(hz))).toBeCloseTo(hz, 1);
  });

  it("is not fooled by a few late refreshes", () => {
    const times = ticks(60).map((time, index) => time + (index > 40 ? 100 : 0) + (index > 80 ? 250 : 0));
    expect(refreshRate(times)).toBeCloseTo(60, 1);
  });

  it("is 0 when nothing was drawn", () => {
    expect(refreshRate([])).toBe(0);
  });
});

describe("invalidReasons", () => {
  const fine = { ...NO_TROUBLE, refreshHz: 60 };

  it("has nothing to say about an undisturbed run", () => {
    expect(invalidReasons(fine)).toEqual([]);
  });

  it.each([50, 59.94, 75, 120, 144])("accepts a %d Hz screen", (refreshHz) => {
    expect(invalidReasons({ ...fine, refreshHz })).toEqual([]);
  });

  it.each([
    ["the window was hidden", { hidden: true }, /hidden/],
    ["the window was minimised", { minimised: true }, /minimised/],
    ["the window was resized", { resized: true }, /size/],
    ["the window stopped being drawn", { stoppedDrawing: true }, /stopped/],
    ["the sound was lost", { lostSound: true }, /sound/i],
    ["there is nowhere to play sound", { noSoundOutput: true }, /no sound output/],
    ["the sound never started", { soundNeverStarted: true }, /sound/i],
    ["the screen is too slow", { refreshHz: 49.9 }, /49\.9/],
    ["the screen's rate is unknown", { refreshHz: 0 }, /refresh/],
    ["markers are too small", { smallMarkers: true }, /small/],
    ["there are no pictures", { noPictures: "it is not available here" }, /not available here/],
    ["some pictures could not be read", { unreadablePictures: 3 }, /3 /],
    ["too few pictures were taken while playing", { tooFewPictures: true }, /few/],
    ["the test broke off", { brokeOff: "The disk is full." }, /The disk is full/],
  ])("says so when %s", (_, trouble, words) => {
    const reasons = invalidReasons({ ...fine, ...trouble });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(words);
  });

  it("does not blame the screen when the test broke off before looking at it", () => {
    expect(invalidReasons({ ...NO_TROUBLE, brokeOff: "A file is missing." })).toHaveLength(1);
  });

  it("lists every reason", () => {
    expect(invalidReasons({ ...fine, hidden: true, resized: true, refreshHz: 30 })).toHaveLength(3);
  });
});
