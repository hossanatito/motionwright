import { describe, expect, it } from "vitest";

import { ADVICE_FOR_BUSY_PC, FramesOnScreen, LeadIn, Measurement, NO_TROUBLE, invalidReasons as reasonsWithAdvice, refreshRate, spreadOf } from "./measure.ts";

const invalidReasons = (trouble: Parameters<typeof reasonsWithAdvice>[0]) => reasonsWithAdvice(trouble).map(({ reason }) => reason);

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
    run.add({ at: 16, clock: 5, shown: { footage: 5, hyperframes: 6, remotion: 5 } });
    expect(run.result().samplesOverOneFrame).toBe(1);
  });

  it("counts layers more than a frame apart, even when each is within a frame of the clock", () => {
    const run = new Measurement(0, 10);
    run.add({ at: 0, clock: 5, shown: { footage: 4, hyperframes: 6, remotion: 5 } });
    run.add({ at: 16, clock: 5, shown: { footage: 4, hyperframes: 5, remotion: 5 } });
    expect(run.result()).toMatchObject({ samplesOverOneFrame: 1, worstBetweenLayers: 2, worstGapFrames: { footage: 1, hyperframes: 1, remotion: 0 } });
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

  it("says at which frame it began", () => {
    expect(new Measurement(9, 1800).result().measuredFrom).toBe(9);
  });

  /** A run at 60 refreshes a second in which `off` says how the layers were off at a refresh, if at all. */
  function runAt60(refreshes: number, off: (index: number) => Partial<ReturnType<typeof together>> | undefined, late: number[] = []) {
    const run = new Measurement(0, refreshes / 2);
    let at = 0;
    for (let index = 0; index < refreshes; index++) {
      at += late.includes(index) ? 60 : 1000 / 60;
      const clock = Math.floor(index / 2);
      run.add({ at, clock, shown: { ...together(clock), ...off(index) } });
    }
    return run.result();
  }

  it("groups moments that were off into stretches", () => {
    // Off at refresh 100 alone, and from 200 for six refreshes. The second follows a late refresh.
    const { samplesOverOneFrame, offStretches } = runAt60(600, (index) => (index === 100 || (index >= 200 && index < 206) ? { footage: 40 } : undefined), [200]);
    expect(samplesOverOneFrame).toBe(7);
    expect(offStretches).toMatchObject({ count: 2, longestMs: 100, afterLateRefresh: 1, allTogether: 0 });
    expect(offStretches.first).toEqual([
      { second: 1.67, ms: 17, afterLateRefresh: false, allTogether: false, clock: 50, footage: 40, hyperframes: 50, remotion: 50, sinceLastRefreshMs: 17 },
      { second: 3.33, ms: 100, afterLateRefresh: true, allTogether: false, clock: 100, footage: 40, hyperframes: 100, remotion: 100, sinceLastRefreshMs: 60 },
    ]);
  });

  it("counts a stretch that lasts to the end of the run", () => {
    const { offStretches } = runAt60(600, (index) => (index >= 594 ? { footage: 40 } : undefined));
    expect(offStretches).toMatchObject({ count: 1, longestMs: 100 });
  });

  it("knows a stretch in which every layer was off by the same, which points at the clock", () => {
    const { offStretches } = runAt60(600, (index) => (index >= 200 && index < 206 ? together(90) : undefined));
    expect(offStretches).toMatchObject({ count: 1, allTogether: 1 });
  });

  it("does not blame the clock after a late refresh, when nothing was drawn and so everything is behind", () => {
    const { offStretches } = runAt60(600, (index) => (index === 200 ? together(98) : undefined), [200]);
    expect(offStretches).toMatchObject({ count: 1, afterLateRefresh: 1, allTogether: 0 });
  });

  it("still knows it when the layers then return to the clock one by one", () => {
    const { offStretches } = runAt60(600, (index) => (index >= 200 && index < 206 ? { ...together(90), ...(index > 201 ? { remotion: 101 } : {}) } : undefined));
    expect(offStretches).toMatchObject({ count: 1, allTogether: 1 });
  });

  it("does not blame the clock when one layer was close enough to it", () => {
    // The layers are together, but the footage is within its one frame.
    const { offStretches } = runAt60(600, (index) => (index === 200 ? { footage: 99, hyperframes: 98, remotion: 98 } : undefined));
    expect(offStretches).toMatchObject({ count: 1, allTogether: 0 });
  });

  it("does not blame the clock when every layer was off in its own way", () => {
    const { offStretches } = runAt60(600, (index) => (index === 200 ? { footage: 90, hyperframes: 95, remotion: 103 } : undefined));
    expect(offStretches).toMatchObject({ count: 1, allTogether: 0 });
  });

  it("counts every stretch but lists only the first 40", () => {
    const { offStretches } = runAt60(600, (index) => (index % 4 === 2 ? { remotion: 500 } : undefined));
    expect(offStretches.count).toBe(150);
    expect(offStretches.first).toHaveLength(40);
  });

  it("works out how often the window was drawn, and how many refreshes that should have made", () => {
    expect(runAt60(600, () => undefined)).toMatchObject({ samples: 600, drawnHz: 60, samplesExpected: 600 });
    const halved = new Measurement(0, 300);
    for (let frame = 0; frame < 300; frame++) halved.add({ at: frame * (1000 / 30), clock: frame, shown: together(frame) });
    expect(halved.result()).toMatchObject({ samples: 300, drawnHz: 30, samplesExpected: 300 });
    // 60 a second, but nothing at all for most of the run.
    const run = new Measurement(0, 1800);
    for (let index = 0; index < 60; index++) run.add({ at: index * (1000 / 60), clock: 0, shown: together(0) });
    expect(run.result()).toMatchObject({ samples: 60, drawnHz: 60, samplesExpected: 3600 });
  });
});

describe("LeadIn", () => {
  /**
   * Plays a lead-in from frame 6 at 60 refreshes a second. The videos are moving already; a live page
   * still shows frame 0, and first answers after `answersAfterMs`, from then on one frame late.
   */
  function play(answersAfterMs: number) {
    const leadIn = new LeadIn();
    for (let refresh = 0; refresh < 600; refresh++) {
      const at = 5000 + refresh * (1000 / 60);
      const clock = 6 + Math.floor(refresh / 2);
      const shown = { footage: clock, hyperframes: at - 5000 < answersAfterMs ? 0 : clock - 1, remotion: clock };
      if (leadIn.isOver({ at, clock, shown }, [])) return { clock, late: leadIn.late, waitedFor: leadIn.waitedFor, ms: Math.round(leadIn.ms) };
    }
    throw new Error("The lead-in never ended.");
  }

  it("ends at once when every layer is moving with the clock", () => {
    expect(play(0)).toEqual({ clock: 6, late: [], waitedFor: [], ms: 0 });
  });

  it("waits for a live page that answers its first moving frame late", () => {
    expect(play(10)).toEqual({ clock: 6, late: [], waitedFor: ["hyperframes"], ms: 17 });
    expect(play(300)).toEqual({ clock: 15, late: [], waitedFor: ["hyperframes"], ms: 300 });
  });

  it("waits four seconds at most, and names the layer that did not get there", () => {
    expect(play(3900)).toMatchObject({ clock: 123, late: [], ms: 3900 });
    expect(play(9000)).toMatchObject({ clock: 126, late: ["hyperframes"], ms: 4000 });
  });

  it("waits for layers that are each close to the clock but not to each other, as measuring would count them as off", () => {
    const leadIn = new LeadIn();
    expect(leadIn.isOver({ at: 0, clock: 6, shown: { footage: 7, hyperframes: 5, remotion: 6 } }, [])).toBe(false);
    expect(leadIn.isOver({ at: 16, clock: 6, shown: { footage: 7, hyperframes: 6, remotion: 6 } }, [])).toBe(true);
    expect(leadIn.late).toEqual([]);
  });

  it("waits until no video is being corrected, and begins anyway after four seconds without blaming a layer", () => {
    const begin = (settledAfterMs: number) => {
      const leadIn = new LeadIn();
      let at = 0;
      while (!leadIn.isOver({ at, clock: 6, shown: together(6) }, at >= settledAfterMs ? [] : ["footage"])) at += 20;
      return { at, late: leadIn.late, waitedFor: leadIn.waitedFor, stillCorrecting: leadIn.stillCorrecting };
    };
    expect(begin(0)).toEqual({ at: 0, late: [], waitedFor: [], stillCorrecting: false });
    expect(begin(600)).toEqual({ at: 600, late: [], waitedFor: ["footage"], stillCorrecting: false });
    expect(begin(Infinity)).toEqual({ at: 4000, late: [], waitedFor: ["footage"], stillCorrecting: true });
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
    ["the sound never started", { soundNeverStarted: "It is in use." }, /did not start.*It is in use/],
    ["the click check does not work", { clickCheckFailed: "It did not load." }, /click check.*It did not load/],
    ["the screen is too slow", { refreshHz: 49.9 }, /49\.9/],
    ["the screen's rate is unknown", { refreshHz: 0 }, /refresh/],
    ["markers are too small", { smallMarkers: true }, /small/],
    ["there are no pictures", { noPictures: "it is not available here" }, /not available here/],
    ["some pictures could not be read", { unreadablePictures: 3 }, /3 /],
    ["too few pictures were taken while playing", { pictures: [{ run: "live" as const, taken: 14, wanted: 15, unusable: 0 }] }, /With live graphics, too few pictures/],
    ["the test broke off", { brokeOff: "The disk is full." }, /The disk is full/],
  ])("says so when %s", (_, trouble, words) => {
    const reasons = invalidReasons({ ...fine, ...trouble });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(words);
  });

  const drawn = (changes: object) => ({ ...fine, drawn: [{ run: "live" as const, drawnHz: 60, samples: 3580, samplesExpected: 3580, ...changes }] });

  it("wants the window drawn at least 50 times a second in each run", () => {
    expect(invalidReasons(drawn({}))).toEqual([]);
    expect(invalidReasons(drawn({ drawnHz: 50 }))).toEqual([]);
    const [reason, ...others] = invalidReasons(drawn({ drawnHz: 49.9 }));
    expect(others).toEqual([]);
    expect(reason).toMatch(/live graphics.*49\.9 times a second.*too busy/);
    expect(invalidReasons(drawn({ run: "swapped", drawnHz: 30 }))[0]).toMatch(/rendered graphics.*30 times/);
  });

  it("wants about as many refreshes as that rate makes, so a few good ones cannot pass", () => {
    expect(invalidReasons(drawn({ samples: 3402 }))).toEqual([]);
    expect(invalidReasons(drawn({ samples: 3400 }))).toHaveLength(1);
    expect(invalidReasons(drawn({ samples: 60 }))[0]).toMatch(/live graphics.*60 of about 3580.*too busy/);
  });

  it("wants at least half of a run's pictures to be of use", () => {
    const pictures = (unusable: number) => ({ ...fine, pictures: [{ run: "swapped" as const, unusable, taken: 28, wanted: 15 }] });
    expect(invalidReasons(pictures(14))).toEqual([]);
    const [found, ...others] = reasonsWithAdvice(pictures(15));
    expect(others).toEqual([]);
    expect(found!.reason).toMatch(/rendered graphics, 15 of the 28 pictures/);
    expect(found!.advice).toBe(ADVICE_FOR_BUSY_PC);
  });

  it("gives advice with every reason", () => {
    for (const { advice } of reasonsWithAdvice({ ...drawn({ drawnHz: 20 }), hidden: true, lostSound: true, refreshHz: 30 })) expect(advice.length).toBeGreaterThan(10);
    expect(reasonsWithAdvice({ ...fine, lostSound: true })[0]!.advice).toMatch(/Bluetooth/);
    expect(reasonsWithAdvice({ ...fine, clickCheckFailed: "It did not load." })[0]!.advice).not.toMatch(/speakers|Bluetooth/);
    expect(reasonsWithAdvice(drawn({ drawnHz: 20 }))[0]!.advice).toBe(ADVICE_FOR_BUSY_PC);
    expect(ADVICE_FOR_BUSY_PC).toMatch(/charger/);
  });

  it("does not blame the screen when the test broke off before looking at it", () => {
    expect(invalidReasons({ ...NO_TROUBLE, brokeOff: "A file is missing." })).toHaveLength(1);
  });

  it("lists every reason", () => {
    expect(invalidReasons({ ...fine, hidden: true, resized: true, refreshHz: 30 })).toHaveLength(3);
  });
});
