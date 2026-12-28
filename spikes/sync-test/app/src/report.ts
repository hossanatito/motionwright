// The report: what a pass is, the verdict, and how to say it in plain words.

import { FRAME_RATE } from "./clock.ts";
import { FRAMES_ALLOWED, LAYERS, type LayerName, type Markers, type Measured, type Trouble, invalidReasons } from "./measure.ts";

export interface Machine {
  cpu: string;
  gpu: string;
  memoryGb: number;
  os: string;
  webview: string;
  /** Whether there is anywhere to play sound; null when the app cannot tell. */
  soundOutput: boolean | null;
}

export interface PictureCheck {
  frame: number;
  markers: Markers;
  differentShare: number;
}

export interface PlayingCheck {
  markers: Markers;
  /** Null when a layer could not be read. */
  spread: number | null;
}

export interface RunResult extends Measured {
  /** Null when the run had no sound to follow. */
  soundDriftMs: number | null;
  pictureChecks: PictureCheck[];
  playingChecks: PlayingCheck[];
  /** What broke, in words. Any entry fails the run. */
  problems: string[];
  pass: boolean;
}

export type Verdict = "pass" | "pass-prerendered-only" | "fail" | "not-valid";
export type RunKind = "live" | "swapped";

export interface Report {
  version: 1;
  machine: Machine;
  refreshHz: number;
  /** The size the 1920×1080 picture had on the screen, in screen pixels. */
  shownAt: { width: number; height: number };
  valid: boolean;
  invalidReasons: string[];
  runs: Record<RunKind, RunResult>;
  verdict: Verdict;
}

export const DIFFERENT_SHARE_ALLOWED = 0.01;

export const emptyRun = (problems: string[] = []): RunResult => ({
  samples: 0,
  worstGapFrames: { footage: 0, hyperframes: 0, remotion: 0 },
  samplesOverOneFrame: 0,
  framesShown: 0,
  framesExpected: 0,
  soundDriftMs: null,
  pictureChecks: [],
  playingChecks: [],
  offMoments: [],
  problems,
  pass: false,
});

/** How far a layer may be from the asked frame while paused: nothing for videos, one frame for live pages. */
const PAUSED_ALLOWED: Record<RunKind, number> = { live: FRAMES_ALLOWED, swapped: 0 };

const pausedWrong = (kind: RunKind, { frame, markers }: PictureCheck): boolean =>
  LAYERS.some((layer) => markers[layer] === null || Math.abs(markers[layer] - frame) > PAUSED_ALLOWED[kind]);

const playingWrong = ({ spread }: PlayingCheck): boolean => spread === null || spread > FRAMES_ALLOWED;

/**
 * The layers' own account and the pictures must both be good, so a layer that says
 * the right frame while showing another still fails. How a live page's edges and
 * shades differ from the export is listed but does not fail it.
 */
export function runPasses(kind: RunKind, run: Omit<RunResult, "pass">): boolean {
  const measured = run.samples > 0 && run.pictureChecks.length > 0 && run.playingChecks.length > 0;
  const looksRight = kind === "live" || run.pictureChecks.every((check) => check.differentShare <= DIFFERENT_SHARE_ALLOWED);
  return (
    measured &&
    run.problems.length === 0 &&
    run.samplesOverOneFrame === 0 &&
    !run.playingChecks.some(playingWrong) &&
    !run.pictureChecks.some((check) => pausedWrong(kind, check)) &&
    looksRight
  );
}

export function judge(reasons: string[], live: RunResult, swapped: RunResult): Verdict {
  if (reasons.length > 0) return "not-valid";
  if (!swapped.pass) return "fail";
  return live.pass ? "pass" : "pass-prerendered-only";
}

export function makeReport(
  machine: Machine,
  trouble: Trouble,
  live: RunResult,
  swapped: RunResult,
  shownAt = { width: 0, height: 0 },
): Report {
  const reasons = invalidReasons(trouble);
  return {
    version: 1,
    machine,
    refreshHz: trouble.refreshHz,
    shownAt,
    valid: reasons.length === 0,
    invalidReasons: reasons,
    runs: { live, swapped },
    verdict: judge(reasons, live, swapped),
  };
}

const LAYER_WORDS: Record<LayerName, string> = { footage: "Footage", hyperframes: "HyperFrames", remotion: "Remotion" };
const frames = (count: number) => `${count} ${count === 1 ? "frame" : "frames"}`;

function describeRun(kind: RunKind, run: RunResult, refreshHz: number): string[] {
  const name = kind === "live" ? "Live graphics" : "Rendered graphics";
  if (run.samples === 0 && run.problems.length === 0) return [`${name}: not measured.`];
  const gaps = LAYERS.map((layer) => `${LAYER_WORDS[layer]} ${frames(run.worstGapFrames[layer])}`).join(", ");
  const lines = run.samples > 0 ? [`${name}: furthest from the clock at any moment: ${gaps}.`] : [];
  if (run.samplesOverOneFrame > 0) {
    lines.push(`${name}: more than one frame off in ${run.samplesOverOneFrame} of ${run.samples} screen refreshes.`);
  }
  const spreads = run.playingChecks.map((check) => check.spread).filter((spread) => spread !== null);
  if (spreads.length > 0) {
    lines.push(`${name}: in ${run.playingChecks.length} pictures taken while playing, layers were at most ${frames(Math.max(...spreads))} apart.`);
  }
  if (run.samplesOverOneFrame > 0 && spreads.length > 0 && !run.playingChecks.some(playingWrong)) {
    lines.push(`${name}: no picture shows this, so it was either brief or a fault in how the layers report.`);
  }
  const drawnHz = Math.round((run.samples * FRAME_RATE) / (run.framesExpected || 1));
  if (run.samples > 0 && drawnHz < refreshHz * 0.75) lines.push(`${name}: the window was drawn only ${drawnHz} times a second.`);
  const missing = run.playingChecks.length - spreads.length;
  if (missing > 0) lines.push(`${name}: a layer could not be read in ${missing} pictures taken while playing.`);
  const wrong = run.pictureChecks.filter((check) => pausedWrong(kind, check)).length;
  if (wrong > 0) lines.push(`${name}: the wrong frame was showing in ${wrong} of ${run.pictureChecks.length} paused pictures.`);
  if (run.pictureChecks.length > 0) {
    const most = Math.max(...run.pictureChecks.map((check) => check.differentShare));
    lines.push(`${name}: at most ${(most * 100).toFixed(2)}% of the picture differed from the exported video.`);
  }
  return [...lines, ...run.problems.map((problem) => `${name}: ${problem}`)];
}

/** The result for the person who ran the test. */
export function describeResult(report: Report): { title: string; lines: string[] } {
  const details = [...describeRun("live", report.runs.live, report.refreshHz), ...describeRun("swapped", report.runs.swapped, report.refreshHz)];
  switch (report.verdict) {
    case "pass":
      return { title: "Passed", lines: ["Graphics, footage and sound stayed together for the whole test.", ...details] };
    case "pass-prerendered-only":
      return {
        title: "Passed with rendered graphics only",
        lines: ["Everything stayed together once the graphics had been rendered. Live graphics did not keep up.", ...details],
      };
    case "fail":
      return { title: "Did not pass", lines: ["Graphics, footage and sound did not stay together closely enough.", ...details] };
    case "not-valid":
      return {
        title: "This run does not count",
        lines: ["Something disturbed the test, so its numbers prove nothing either way. Please fix this and run it again:", ...report.invalidReasons, ...details],
      };
  }
}
