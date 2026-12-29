import { describe, expect, it } from "vitest";

import { NO_TROUBLE, spreadOf } from "./measure.ts";
import { type Reports, type RunResult, type Verdict, describeResult, judge, makeReport, picturesTaken, problemsIn, replayProblems, resultText, runPasses } from "./report.ts";

const same = (frame: number) => ({ footage: frame, hyperframes: frame, remotion: frame });

const noStretches = { count: 0, longestMs: 0, afterLateRefresh: 0, allTogether: 0, first: [] };
const clock = { asked: 10, answered: 12 };
/** Reports in which all layers go from one frame to another together. */
const saying = (from: number, to = from) => Array.from({ length: to - from + 1 }, (_, index): Reports => [from + index, from + index, from + index]);
const steering = { footage: { averageOffsetFrames: -0.12, largestOffsetFrames: 0.8, seeks: 0, rateChanges: 2 } };

const good = (): Omit<RunResult, "pass"> => ({
  samples: 3600,
  worstGapFrames: { footage: 1, hyperframes: 1, remotion: 0 },
  worstBetweenLayers: 1,
  samplesOverOneFrame: 0,
  drawnHz: 60,
  samplesExpected: 3590,
  measuredFrom: 5,
  framesShown: 1795,
  framesExpected: 1795,
  soundDriftMs: 0.4,
  pictureChecks: [0, 45].map((frame) => ({ frame, markers: same(frame), differentShare: 0.001 })),
  playingChecks: [10, 25].map((frame) => ({ markers: same(frame), spread: 0, clock, reported: saying(frame) })),
  offStretches: noStretches,
  soundClicks: { expected: 59, heard: 59, worstOffMs: 0.1 },
  steering,
  stillCorrecting: false,
  leadInMs: 0,
  waitedFor: [],
  videos: {},
  files: [],
  windowThread: null,
  problems: [],
});
const run = (kind: "live" | "swapped", changes: Partial<RunResult> = {}): RunResult => {
  const result = { ...good(), ...changes };
  return { ...result, pass: runPasses(kind, result) };
};
const machine = { cpu: "A processor", gpu: "A chip", memoryGb: 16, os: "Windows 11", webview: "143", soundOutput: true, soundMuted: false, onBattery: false };
const setting = {
  build: "0123456789abcdef",
  startedAt: "2026-12-28T20:00:00.000Z",
  window: { width: 1920, height: 991, scaling: 1.25 },
  shownAt: { width: 1600, height: 900 },
};
const fine = { ...NO_TROUBLE, refreshHz: 60 };

describe("runPasses", () => {
  it("passes a run where everything stayed together", () => {
    expect(runPasses("live", good())).toBe(true);
    expect(runPasses("swapped", good())).toBe(true);
  });

  it.each(["live", "swapped"] as const)("fails a %s run", (kind) => {
    const fails = (changes: Partial<RunResult>) => expect(runPasses(kind, { ...good(), ...changes })).toBe(false);
    // One refresh over one frame, by the layers' own account.
    fails({ samplesOverOneFrame: 1, worstGapFrames: { footage: 2, hyperframes: 0, remotion: 0 } });
    // The layers say all is well, and the picture shows otherwise.
    fails({ playingChecks: [{ markers: { footage: 10, hyperframes: 12, remotion: 10 }, spread: 2, clock, reported: saying(10) }] });
    // Paused on frame 45 and showing something else.
    fails({ pictureChecks: [{ frame: 45, markers: { ...same(45), remotion: 41 }, differentShare: 0 }] });
    fails({ pictureChecks: [{ frame: 45, markers: { ...same(45), remotion: null }, differentShare: 0 }] });
    // Something broke, or nothing was measured.
    fails({ problems: ["The Remotion page did not start."] });
    fails({ samples: 0 });
    fails({ pictureChecks: [] });
    fails({ playingChecks: [] });
  });

  it("allows one frame between layers in a picture", () => {
    expect(runPasses("live", { ...good(), playingChecks: [{ markers: { footage: 10, hyperframes: 11, remotion: 10 }, spread: 1, clock, reported: saying(10) }] })).toBe(true);
  });

  it("holds only the swapped run to the exported picture", () => {
    const changed = { ...good(), pictureChecks: [{ frame: 45, markers: same(45), differentShare: 0.0101 }] };
    expect(runPasses("swapped", changed)).toBe(false);
    expect(runPasses("live", changed)).toBe(true);
    changed.pictureChecks[0]!.differentShare = 0.01;
    expect(runPasses("swapped", changed)).toBe(true);
  });

  it("wants the swapped run on exactly the asked frame when paused", () => {
    const next = { ...good(), pictureChecks: [{ frame: 45, markers: { ...same(45), hyperframes: 46 }, differentShare: 0 }] };
    expect(runPasses("swapped", next)).toBe(false);
    expect(runPasses("live", next)).toBe(true);
  });
});

describe("judge", () => {
  const late = { samplesOverOneFrame: 9, worstGapFrames: { footage: 0, hyperframes: 3, remotion: 0 } };

  it("passes when both runs pass", () => {
    expect(judge([], run("live"), run("swapped"))).toBe("pass");
  });
  it("keeps rendered graphics when only the swapped run passes", () => {
    expect(judge([], run("live", late), run("swapped"))).toBe("pass-prerendered-only");
  });
  it("fails when the swapped run fails", () => {
    expect(judge([], run("live"), run("swapped", late))).toBe("fail");
    expect(judge([], run("live", late), run("swapped", late))).toBe("fail");
  });
  it("gives neither a pass nor a fail when the run is not valid", () => {
    expect(judge(["The window was minimised."], run("live"), run("swapped"))).toBe("not-valid");
    expect(judge(["The window was minimised."], run("live", late), run("swapped", late))).toBe("not-valid");
  });
});

describe("makeReport", () => {
  it("has the agreed shape", () => {
    const report = makeReport(machine, setting, fine, run("live"), run("swapped"));
    expect(report).toMatchObject({ version: 1, machine, refreshHz: 60, valid: true, invalidReasons: [], verdict: "pass", ...setting });
    expect(Object.keys(report.runs)).toEqual(["live", "swapped"]);
  });

  it("is not valid on a 30 Hz screen, whatever the numbers", () => {
    expect(makeReport(machine, setting, { ...fine, refreshHz: 30 }, run("live"), run("swapped"))).toMatchObject({ valid: false, verdict: "not-valid" });
  });
});

describe("the replay's pictures", () => {
  const picture = (markers: RunResult["playingChecks"][number]["markers"], reported = saying(10)) => ({ markers, spread: spreadOf(markers), clock, reported });
  const honest = picture({ footage: 10, hyperframes: 11, remotion: 10 });

  it("fails a layer that shows another frame than it reported, by name, though all the reports agree", () => {
    const checks = [honest, picture({ footage: 8, hyperframes: 10, remotion: 10 }), picture({ footage: 12, hyperframes: 10, remotion: 10 })];
    expect(replayProblems(checks)).toEqual([expect.stringMatching(/^Footage.*2 of 3 pictures/)]);
    expect(runPasses("live", { ...good(), playingChecks: checks })).toBe(false);
  });

  it("fails layers that lie together", () => {
    expect(replayProblems([picture(same(7))])).toHaveLength(3);
  });

  it("allows one frame around what was reported while the picture was taken", () => {
    expect(replayProblems([picture(same(9), saying(10, 14)), picture(same(15), saying(10, 14)), picture(same(12), saying(10, 14))])).toEqual([]);
    expect(replayProblems([picture(same(8), saying(10, 14))])).toHaveLength(3);
    expect(replayProblems([picture(same(16), saying(10, 14))])).toHaveLength(3);
  });

  it("finds a lie even when a picture takes so long that the layer reported that frame at another moment", () => {
    const footageAt = (frame: number) => [picture({ footage: frame, hyperframes: 14, remotion: 14 }, saying(10, 20))];
    expect(replayProblems(footageAt(11))).toEqual([expect.stringMatching(/^Footage/)]);
    expect(replayProblems(footageAt(17))).toEqual([expect.stringMatching(/^Footage/)]);
    expect(replayProblems(footageAt(13))).toEqual([]);
  });

  it("does not call it a lie when the window was not drawn for a while, and the frame was between two reports", () => {
    const reports: Reports[] = [[10, 10, 10], [16, 11, 11]];
    expect(replayProblems([picture({ footage: 13, hyperframes: 10, remotion: 10 }, reports)])).toEqual([]);
  });

  const apart = picture({ footage: 13, hyperframes: 10, remotion: 10 }, [[13, 10, 10]]);

  it("does not fail layers that were apart and said so", () => {
    expect(replayProblems([apart])).toEqual([]);
    expect(runPasses("live", { ...good(), playingChecks: [honest, apart] })).toBe(true);
  });

  it("fails layers that were apart in a picture and at no moment said so, though each is within a frame of its reports", () => {
    const quiet = picture({ footage: 11, hyperframes: 9, remotion: 10 });
    expect(replayProblems([honest, quiet])).toEqual([expect.stringMatching(/^layers were more than one frame apart in 1 of 2 pictures.*none of them reported it/)]);
    expect(runPasses("live", { ...good(), playingChecks: [honest, quiet] })).toBe(false);
    // One frame apart by their own account is not an excuse for two; two is.
    expect(replayProblems([picture({ footage: 11, hyperframes: 9, remotion: 10 }, [[10, 10, 10], [11, 10, 10]])])).toHaveLength(1);
    expect(replayProblems([picture({ footage: 11, hyperframes: 9, remotion: 10 }, [[10, 10, 10], [11, 9, 10]])])).toEqual([]);
  });

  const unread = picture({ footage: 10, hyperframes: null, remotion: 10 });
  const blank = picture({ footage: null, hyperframes: null, remotion: null });

  it("fails a layer that could not be read while another could, by name", () => {
    expect(replayProblems([honest, unread])).toEqual([expect.stringMatching(/^HyperFrames could not be read in 1 of 2 pictures/)]);
    expect(runPasses("live", { ...good(), playingChecks: [honest, unread] })).toBe(false);
    expect(replayProblems([honest, blank])).toEqual([]);
  });

  it("counts pictures of slowed moments and those without any number as of no use, and not those that show a fault", () => {
    const fault = [picture({ footage: 13, hyperframes: 10, remotion: 10 }), picture({ footage: 11, hyperframes: 9, remotion: 10 }), unread];
    expect(picturesTaken("live", good(), [honest, apart, blank, ...fault], 4)).toEqual([{ run: "live", taken: 6, wanted: 4, unusable: 2 }]);
  });

  it("keeps a failed minute failed, however little its pictures prove", () => {
    const verdict = (minute: Partial<RunResult>, playingChecks: RunResult["playingChecks"], wanted: number) => {
      const live = run("live", { ...minute, playingChecks });
      return makeReport(machine, setting, { ...fine, pictures: picturesTaken("live", live, playingChecks, wanted) }, live, run("swapped")).verdict;
    };
    expect(verdict({}, [honest, honest], 2)).toBe("pass");
    for (const [checks, wanted] of [[[apart, apart, honest], 2], [[honest], 2], [[], 2]] as const) {
      expect(verdict({}, [...checks], wanted)).toBe("not-valid");
      expect(verdict({ samplesOverOneFrame: 1 }, [...checks], wanted)).toBe("pass-prerendered-only");
      expect(verdict({ problems: ["too many frames were skipped"] }, [...checks], wanted)).toBe("pass-prerendered-only");
    }
  });

  it("are described in plain words", () => {
    const text = (checks: RunResult["playingChecks"]) =>
      describeResult(makeReport(machine, setting, fine, run("live", { playingChecks: checks, problems: replayProblems(checks) }), run("swapped"))).measurements.join("\n");
    expect(text([honest, honest])).toMatch(/Live graphics: 2 pictures from a separate 15-second replay show the frames that the layers reported/);
    const slowed = text([honest, apart]);
    expect(slowed).toMatch(/in 1 of the 2 pictures layers were up to 3 frames apart, and said so.*taking pictures slowed.*not count against/);
    expect(slowed).toMatch(/show the frames that the layers reported/);
    const lying = text([honest, picture({ footage: 7, hyperframes: 10, remotion: 10 })]);
    expect(lying).toMatch(/Live graphics: Footage showed another frame than it reported/);
    expect(lying).not.toMatch(/Live graphics: \d+ pictures.*show the frames/);
    expect(text([honest, unread])).toMatch(/Live graphics: HyperFrames could not be read in 1 of 2 pictures/);
    expect(text([honest, blank])).toMatch(/no frame number could be read in 1 of the 2 pictures/);
    const alsoOff = describeResult(makeReport(machine, setting, fine, run("live", { samplesOverOneFrame: 3600, playingChecks: [apart] }), run("swapped"))).measurements.join("\n");
    expect(alsoOff).toMatch(/in 1 of the 1 pictures layers were up to 3 frames apart, and said so, as in the measured minute/);
    expect(alsoOff).not.toMatch(/slowed|not count against/);
  });
});

describe("problemsIn", () => {
  const measured = { ...good(), framesShown: 1706, framesExpected: 1795 };

  it("allows 5% of the frames to be missing and no more", () => {
    expect(problemsIn(measured)).toEqual([]);
    expect(problemsIn({ ...measured, framesShown: 1705 }).join()).toMatch(/1705 of 1795/);
  });
});

describe("describeResult", () => {
  const late: Partial<RunResult> = {
    samplesOverOneFrame: 9,
    worstGapFrames: { footage: 0, hyperframes: 3, remotion: 0 },
    offStretches: {
      ...{ count: 7, longestMs: 34, afterLateRefresh: 2, allTogether: 0 },
      first: [1.67, 3.33, 5, 7, 9, 11, 13].map((second) => ({ second, ms: 17, afterLateRefresh: false, allTogether: false, clock: 1, ...same(1), sinceLastRefreshMs: 17 })),
    },
  };
  const describeIt = (trouble: object, live: RunResult, swapped: RunResult) =>
    describeResult(makeReport(machine, setting, { ...fine, ...trouble }, live, swapped));
  const words = (...given: Parameters<typeof describeIt>) => {
    const { title, lead, reasons, measurements } = describeIt(...given);
    return [title, ...lead, ...reasons.flatMap(({ reason, advice }) => [reason, advice]), ...measurements].join("\n");
  };

  it("says each verdict in plain words", () => {
    expect(words({}, run("live"), run("swapped"))).toMatch(/^Passed\n/);
    expect(words({}, run("live", late), run("swapped"))).toMatch(/^Passed with rendered graphics only/);
    expect(words({}, run("live", late), run("swapped", late))).toMatch(/^Did not pass/);
    expect(words({ minimised: true }, run("live"), run("swapped", late))).toMatch(/^This run does not count/);
  });

  it("keeps why a run does not count apart from what it measured", () => {
    const { lead, reasons, measurements } = describeIt({ minimised: true, lostSound: true }, run("live"), run("swapped", late));
    expect(reasons).toHaveLength(2);
    expect(reasons[0]!.reason).toMatch(/minimised/);
    expect(reasons.every(({ advice }) => advice.length > 0)).toBe(true);
    expect(measurements.join()).not.toMatch(/minimised/);
    expect([...lead, ...measurements].join()).not.toMatch(/did not pass|passed/i);
  });

  it("asks for two more runs when a version failed, and only then", () => {
    expect(words({}, run("live", late), run("swapped"))).toMatch(/twice more and send every result/);
    expect(words({}, run("live"), run("swapped", late))).toMatch(/twice more and send every result/);
    expect(words({}, run("live"), run("swapped"))).not.toMatch(/twice more/);
  });

  it("asks about the click, because the test cannot hear the speakers", () => {
    expect(words({}, run("live"), run("swapped"))).toMatch(/cannot hear.*Did you hear a steady click, in time with the picture\?/);
    const silent = { soundClicks: null, soundDriftMs: null };
    expect(words({ noSoundOutput: true }, run("live", silent), run("swapped", silent))).not.toMatch(/Did you hear/);
  });

  it("says how long and how often layers were off, and when", () => {
    const text = words({}, run("live", late), run("swapped"));
    expect(text).toMatch(/HyperFrames.*3 frames/);
    expect(text).toMatch(/Live graphics: .*9 of 3600 screen refreshes, in 7 separate stretches/);
    expect(text).toMatch(/longest lasted 34 ms/);
    expect(text).toMatch(/2 of them followed a late refresh/);
    expect(text).toMatch(/began at 1\.67, 3\.33, 5, 7 and 9 seconds, and 2 more/);
  });

  it("says how far apart two layers were at worst", () => {
    expect(words({}, run("live"), run("swapped", { worstBetweenLayers: 2 }))).toMatch(/Rendered graphics: .*between two layers.*2 frames/);
  });

  it("says when all layers were off together", () => {
    const shifted = { ...late, offStretches: { ...late.offStretches!, allTogether: 4 } };
    expect(words({}, run("live"), run("swapped", shifted))).toMatch(/In 4 of them all layers were off together, which points at the sound's clock and not at a layer/);
    expect(words({}, run("live"), run("swapped", late))).not.toMatch(/off together/);
  });

  it("shows the sound's drift, the frames shown, where measuring began and how often the window was drawn", () => {
    const text = words({}, run("live", { measuredFrom: 21 }), run("swapped", { soundDriftMs: -25.9 }));
    expect(text).toMatch(/Rendered graphics: the sound's clock and the computer's were at most 25\.9 ms apart/);
    expect(text).toMatch(/Live graphics: 1795 of 1795 frames were shown.*60 times a second/);
    expect(text).toMatch(/Live graphics: .*began at frame 21/);
  });

  it("notes when measuring had to begin while a video was still being corrected, and does not fail the run for it", () => {
    const text = words({}, run("live", { stillCorrecting: true }), run("swapped"));
    expect(text).toMatch(/^Passed\n/);
    expect(text).toMatch(/Live graphics: a video was still being brought to its place when measuring began/);
    expect(words({}, run("live"), run("swapped"))).not.toMatch(/still being brought/);
  });

  it("says when measuring began late, for what, and does not fail the run for it", () => {
    const text = words({}, run("live", { leadInMs: 2340, waitedFor: ["footage"] }), run("swapped", { leadInMs: 1200, waitedFor: ["hyperframes", "remotion"] }));
    expect(text).toMatch(/^Passed\n/);
    expect(text).toMatch(/Live graphics: the footage needed 2\.3 seconds to get in step at the start\./i);
    expect(text).toMatch(/Rendered graphics: HyperFrames and Remotion needed 1\.2 seconds to get in step at the start\./);
    expect(words({}, run("live", { leadInMs: 1000, waitedFor: ["footage"] }), run("swapped"))).not.toMatch(/get in step/);
    // Then it never got in step, and that is said already.
    const tooLate = words({}, run("live", { leadInMs: 4000, waitedFor: ["footage"], stillCorrecting: true }), run("swapped"));
    expect(tooLate).toMatch(/still being brought to its place when measuring began, 4 seconds after the start/);
  });

  it("tells of the extra jumps, and never lets them change the verdict", () => {
    const jump = (ms: number | null) => ({ from: 1, to: 2, loaded: true, seekedMs: ms, firstFrameMs: ms, flowingMs: ms });
    const withJumps = (jumps: ReturnType<typeof jump>[], problem: string | null = null) =>
      makeReport(machine, setting, fine, run("live"), run("swapped"), { jumps, footage: null, files: [], windowThread: null, problem });
    const text = (report: ReturnType<typeof withJumps>) => describeResult(report).measurements.join("\n");
    expect(text(withJumps([jump(40), jump(7300)]))).toMatch(/does not count towards the result: 2 jumps.*at worst it took 7300 ms until the first picture/);
    expect(text(withJumps([jump(40), jump(null)]))).toMatch(/more than 10 seconds until the first picture/);
    expect(text(withJumps([], "It broke at C:\\Users\\someone\\x"))).toMatch(/towards the result: It broke at \(a file\)/);
    for (const report of [withJumps([jump(null)]), withJumps([], "It broke.")]) expect(report.verdict).toBe("pass");
    expect(text(makeReport(machine, setting, fine, run("live"), run("swapped")))).not.toMatch(/Extra check/);
  });

  it("says how each video was kept on time", () => {
    expect(words({}, run("live"), run("swapped"))).toMatch(/Live graphics: the Footage video was 0\.12 frames behind on average and 0\.8 off at most, with 2 changes of speed and 0 jumps/);
  });

  it("lists live pictures that were one frame off while paused, though they do not fail", () => {
    const live = run("live", { pictureChecks: [{ frame: 45, markers: { ...same(45), hyperframes: 46 }, differentShare: 0 }, { frame: 299, markers: same(299), differentShare: 0 }] });
    expect(live.pass).toBe(true);
    expect(words({}, live, run("swapped"))).toMatch(/Live graphics: one frame off in 1 of 2 paused pictures, which is allowed: frame 45/);
  });
});

describe("resultText", () => {
  const verdicts: [Verdict, object][] = [
    ["pass", {}],
    ["not-valid", { hidden: true }],
  ];

  it.each(verdicts)("holds the title, the plain lines and then the whole report (%s)", (verdict, trouble) => {
    const report = makeReport(machine, setting, { ...fine, ...trouble }, run("live"), run("swapped"));
    const text = resultText(report);
    const { title, lead, reasons, measurements } = describeResult(report);
    expect(text.startsWith(title)).toBe(true);
    let at = 0;
    for (const line of [...lead, ...reasons.flatMap(({ reason, advice }) => [reason, advice]), ...measurements, "A processor", "125%", "0123456", "\n{"]) {
      at = text.indexOf(line, at);
      expect(at, line).toBeGreaterThan(-1);
    }
    const json = JSON.parse(text.slice(text.indexOf("\n{") + 1));
    expect(json).toEqual(JSON.parse(JSON.stringify(report)));
    expect(json.verdict).toBe(verdict);
  });

  it("holds no user name or path, whatever went wrong", () => {
    const text = (brokeOff: string) => resultText(makeReport(machine, setting, { ...fine, brokeOff }, run("live"), run("swapped", { problems: [brokeOff] })));
    for (const path of ["C:\\Users\\Zoë Smith\\AppData\\Local\\x.png", "\\\\?\\C:\\Users\\Zoë Smith\\x.png", "/home/zoe/x.png", "file:///C:/Users/Zoë Smith/x.png"]) {
      expect(text(`Could not open ${path}`), path).not.toMatch(/Users|home|zo[eë]|Smith/i);
    }
    expect(text("The file http://material.localhost/sound.wav is missing.")).toMatch(/http:\/\/material\.localhost\/sound\.wav is missing/);
  });
});
