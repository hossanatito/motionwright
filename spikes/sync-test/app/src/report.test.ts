import { describe, expect, it } from "vitest";

import { NO_TROUBLE } from "./measure.ts";
import { type RunResult, describeResult, judge, makeReport, runPasses } from "./report.ts";

const same = (frame: number) => ({ footage: frame, hyperframes: frame, remotion: frame });

const good = (): Omit<RunResult, "pass"> => ({
  samples: 3600,
  worstGapFrames: { footage: 1, hyperframes: 1, remotion: 0 },
  samplesOverOneFrame: 0,
  framesShown: 1795,
  framesExpected: 1795,
  soundDriftMs: 0.4,
  pictureChecks: [0, 45].map((frame) => ({ frame, markers: same(frame), differentShare: 0.001 })),
  playingChecks: [10, 25].map((frame) => ({ markers: same(frame), spread: 0 })),
  offMoments: [],
  problems: [],
});
const run = (kind: "live" | "swapped", changes: Partial<RunResult> = {}): RunResult => {
  const result = { ...good(), ...changes };
  return { ...result, pass: runPasses(kind, result) };
};
const machine = { cpu: "A processor", gpu: "A chip", memoryGb: 16, os: "Windows 11", webview: "143", soundOutput: true };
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
    fails({ playingChecks: [{ markers: { footage: 10, hyperframes: 12, remotion: 10 }, spread: 2 }] });
    // A layer that is not in the picture at all.
    fails({ playingChecks: [{ markers: { footage: 10, hyperframes: null, remotion: 10 }, spread: null }] });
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
    expect(runPasses("live", { ...good(), playingChecks: [{ markers: { footage: 10, hyperframes: 11, remotion: 10 }, spread: 1 }] })).toBe(true);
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
    const report = makeReport(machine, fine, run("live"), run("swapped"));
    expect(report).toMatchObject({ version: 1, machine, refreshHz: 60, valid: true, invalidReasons: [], verdict: "pass" });
    expect(Object.keys(report.runs)).toEqual(["live", "swapped"]);
  });

  it("is not valid on a 30 Hz screen, whatever the numbers", () => {
    expect(makeReport(machine, { ...fine, refreshHz: 30 }, run("live"), run("swapped"))).toMatchObject({ valid: false, verdict: "not-valid" });
  });
});

describe("describeResult", () => {
  const words = (trouble: object, live: RunResult, swapped: RunResult) => {
    const { title, lines } = describeResult(makeReport(machine, { ...fine, ...trouble }, live, swapped));
    return [title, ...lines].join("\n");
  };

  it("says each verdict in plain words", () => {
    const late = { samplesOverOneFrame: 9, worstGapFrames: { footage: 0, hyperframes: 3, remotion: 0 } };
    expect(words({}, run("live"), run("swapped"))).toMatch(/^Passed/);
    expect(words({}, run("live", late), run("swapped"))).toMatch(/^Passed with rendered graphics only/);
    expect(words({}, run("live", late), run("swapped", late))).toMatch(/^Did not pass/);
    const unusable = words({ minimised: true }, run("live"), run("swapped", late));
    expect(unusable).toMatch(/^This run does not count/);
    expect(unusable).toMatch(/minimised/);
    expect(unusable).not.toMatch(/Did not pass|Passed/i);
  });

  it("names the layer that slipped and when the pictures disagree with the layers", () => {
    const late = { samplesOverOneFrame: 9, worstGapFrames: { footage: 0, hyperframes: 3, remotion: 0 } };
    expect(words({}, run("live", late), run("swapped"))).toMatch(/HyperFrames.*3 frames/);
    const seen = { playingChecks: [{ markers: { footage: 10, hyperframes: 14, remotion: 10 }, spread: 4 }] };
    expect(words({}, run("live"), run("swapped", seen))).toMatch(/picture.*4 frames apart/i);
  });

  it("says when the pictures do not bear out what the layers say, and still fails", () => {
    const late = { samplesOverOneFrame: 9, worstGapFrames: { footage: 2, hyperframes: 0, remotion: 0 } };
    expect(words({}, run("live"), run("swapped", late))).toMatch(/^Did not pass[^]*Rendered graphics: no picture shows this/);
    expect(words({}, run("live"), run("swapped"))).not.toMatch(/no picture shows this/);
  });

  it("says when the window was refreshed less often than the screen", () => {
    expect(words({}, run("live"), run("swapped", { samples: 1795 }))).toMatch(/Rendered graphics: the window was drawn only 30 times a second/);
    expect(words({}, run("live"), run("swapped", { samples: 3500 }))).not.toMatch(/drawn only/);
  });
});
