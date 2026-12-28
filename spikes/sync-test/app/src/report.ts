// The report: what a pass is, the verdict, and how to say it in plain words.

import type { SoundClicks } from "./clicks.ts";
import {
  FRAMES_ALLOWED,
  LAYERS,
  type LayerName,
  type Markers,
  type Measured,
  type OffStretches,
  RUN_WORDS,
  type Reason,
  type RunKind,
  type Trouble,
  invalidReasons,
} from "./measure.ts";

/** How long the version is played again for pictures, after the run that is measured. */
export const REPLAY_SECONDS = 15;

export interface Machine {
  cpu: string;
  gpu: string;
  memoryGb: number;
  os: string;
  webview: string;
  /** Whether there is anywhere to play sound; null when the app cannot tell. */
  soundOutput: boolean | null;
  /** Muted or at zero volume; null when the app cannot tell. */
  soundMuted: boolean | null;
  /** On battery and not plugged in; null when the app cannot tell. */
  onBattery: boolean | null;
}

/** What the test ran in. */
export interface Setting {
  /** The commit the app was built from, or "local". */
  build: string;
  /** Date and time in UTC. */
  startedAt: string;
  /** The window in the page's own pixels, and Windows' display scaling: 1.25 is 125%. */
  window: { width: number; height: number; scaling: number };
  /** The size the 1920×1080 picture had on the screen, in screen pixels. */
  shownAt: { width: number; height: number };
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
  /** The clock's frame when the picture was asked for and when it had come. */
  clock: { asked: number; answered: number };
}

export interface RunResult extends Measured {
  /** Null when the run had no sound to follow. */
  soundDriftMs: number | null;
  /** Clicks found on the way to the sound output. Null without sound. */
  soundClicks: SoundClicks | null;
  pictureChecks: PictureCheck[];
  playingChecks: PlayingCheck[];
  /** What broke, in words. Any entry fails the run. */
  problems: string[];
  pass: boolean;
}

export type Verdict = "pass" | "pass-prerendered-only" | "fail" | "not-valid";

export interface Report extends Setting {
  version: 1;
  machine: Machine;
  refreshHz: number;
  valid: boolean;
  invalidReasons: Reason[];
  runs: Record<RunKind, RunResult>;
  verdict: Verdict;
}

export const DIFFERENT_SHARE_ALLOWED = 0.01;
/** Of the frames a run covers, the share that every layer must have shown. */
const FRAMES_WANTED = 0.95;

export const emptyRun = (problems: string[] = []): RunResult => ({
  samples: 0,
  drawnHz: 0,
  samplesExpected: 0,
  worstGapFrames: { footage: 0, hyperframes: 0, remotion: 0 },
  worstBetweenLayers: 0,
  samplesOverOneFrame: 0,
  measuredFrom: 0,
  framesShown: 0,
  framesExpected: 0,
  offStretches: { count: 0, longestMs: 0, afterLateRefresh: 0, allTogether: 0, first: [] },
  soundDriftMs: null,
  soundClicks: null,
  pictureChecks: [],
  playingChecks: [],
  problems,
  pass: false,
});

/** How far a layer may be from the asked frame while paused: nothing for videos, one frame for live pages. */
const PAUSED_ALLOWED: Record<RunKind, number> = { live: FRAMES_ALLOWED, swapped: 0 };

const pausedWrong = (kind: RunKind, { frame, markers }: PictureCheck): boolean =>
  LAYERS.some((layer) => markers[layer] === null || Math.abs(markers[layer] - frame) > PAUSED_ALLOWED[kind]);

const playingWrong = ({ spread }: PlayingCheck): boolean => spread === null || spread > FRAMES_ALLOWED;

/** What a measured run's numbers show to be broken, apart from layers that were off. */
export function problemsIn({ framesShown, framesExpected }: Pick<Measured, "framesShown" | "framesExpected">): string[] {
  if (framesShown >= framesExpected * FRAMES_WANTED) return [];
  return [`too many frames were skipped: only ${framesShown} of ${framesExpected} were shown.`];
}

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

export function judge(reasons: unknown[], live: RunResult, swapped: RunResult): Verdict {
  if (reasons.length > 0) return "not-valid";
  if (!swapped.pass) return "fail";
  return live.pass ? "pass" : "pass-prerendered-only";
}

/** Error messages of the system can name files. The report is pasted into a chat, so it must not name the user's. */
const withoutPaths = (text: string) => text.replace(/(file:\/\/|\\\\|\b[a-z]:[\\/]|\/(home|users)\/).*/gi, "(a file)");

export function makeReport(machine: Machine, setting: Setting, trouble: Trouble, live: RunResult, swapped: RunResult): Report {
  const reasons = invalidReasons(trouble).map(({ reason, advice }) => ({ reason: withoutPaths(reason), advice }));
  const cleaned = (run: RunResult) => ({ ...run, problems: run.problems.map(withoutPaths) });
  return {
    version: 1,
    ...setting,
    machine,
    refreshHz: trouble.refreshHz,
    valid: reasons.length === 0,
    invalidReasons: reasons,
    runs: { live: cleaned(live), swapped: cleaned(swapped) },
    verdict: judge(reasons, live, swapped),
  };
}

const LAYER_WORDS: Record<LayerName, string> = { footage: "Footage", hyperframes: "HyperFrames", remotion: "Remotion" };
const frames = (count: number) => `${count} ${count === 1 ? "frame" : "frames"}`;
const BEGINNINGS_SHOWN = 5;

/** "1, 2 and 3" */
const list = (items: (string | number)[]) => (items.length < 2 ? items.join() : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

function describeStretches({ count, longestMs, afterLateRefresh, allTogether, first }: OffStretches): string {
  const beginnings = first.slice(0, BEGINNINGS_SHOWN).map(({ second }) => second);
  const more = count > beginnings.length ? `, and ${count - beginnings.length} more` : "";
  const clock = allTogether > 0 ? ` In ${allTogether} of them all layers were off together, which points at the sound's clock and not at a layer.` : "";
  return (
    `in ${count} separate ${count === 1 ? "stretch" : "stretches"}. The longest lasted ${longestMs} ms, and ` +
    `${afterLateRefresh} of them followed a late refresh. They began at ${list(beginnings)} seconds${more}.${clock}`
  );
}

function describeMeasured(run: RunResult): string[] {
  const gaps = LAYERS.map((layer) => `${LAYER_WORDS[layer]} ${frames(run.worstGapFrames[layer])}`).join(", ");
  const lines = [
    `furthest from the clock at any moment: ${gaps}. Furthest between two layers: ${frames(run.worstBetweenLayers)}.`,
    `${run.framesShown} of ${run.framesExpected} frames were shown, and the window was drawn ${run.drawnHz} times a second. Measuring began at frame ${run.measuredFrom}.`,
  ];
  if (run.samplesOverOneFrame > 0) {
    lines.push(`more than one frame off in ${run.samplesOverOneFrame} of ${run.samples} screen refreshes, ${describeStretches(run.offStretches)}`);
  }
  if (run.soundDriftMs !== null) lines.push(`the sound's clock and the computer's were at most ${Math.abs(run.soundDriftMs)} ms apart.`);
  if (run.soundClicks) lines.push(`${run.soundClicks.heard} of ${run.soundClicks.expected} clicks were sent to the sound output on time.`);
  return lines;
}

function describeReplay({ playingChecks, samplesOverOneFrame }: RunResult): string[] {
  if (playingChecks.length === 0) return [];
  if (samplesOverOneFrame > 0 && !playingChecks.some(playingWrong)) return [`pictures from a separate ${REPLAY_SECONDS}-second replay were fine.`];
  const spreads = playingChecks.map((check) => check.spread).filter((spread) => spread !== null);
  const unread = playingChecks.length - spreads.length;
  const lines = [];
  if (spreads.length > 0) {
    lines.push(`in ${playingChecks.length} pictures from a separate ${REPLAY_SECONDS}-second replay, layers were at most ${frames(Math.max(...spreads))} apart.`);
  }
  if (unread > 0) lines.push(`a layer could not be read in ${unread} of the ${playingChecks.length} pictures from the replay.`);
  return lines;
}

function describePaused(kind: RunKind, checks: PictureCheck[]): string[] {
  if (checks.length === 0) return [];
  const lines = [];
  const wrong = checks.filter((check) => pausedWrong(kind, check));
  if (wrong.length > 0) lines.push(`the wrong frame was showing in ${wrong.length} of ${checks.length} paused pictures.`);
  const nearly = checks
    .filter((check) => !wrong.includes(check))
    .map(({ frame, markers }) => ({ frame, off: LAYERS.filter((layer) => markers[layer] !== frame) }))
    .filter(({ off }) => off.length > 0);
  if (nearly.length > 0) {
    const which = nearly.map(({ frame, off }) => `frame ${frame} (${off.map((layer) => LAYER_WORDS[layer]).join(", ")})`);
    lines.push(`one frame off in ${nearly.length} of ${checks.length} paused pictures, which is allowed: ${list(which)}.`);
  }
  const most = Math.max(...checks.map((check) => check.differentShare));
  lines.push(`at most ${(most * 100).toFixed(2)}% of the picture differed from the exported video.`);
  return lines;
}

function describeRun(kind: RunKind, run: RunResult): string[] {
  const words = RUN_WORDS[kind];
  const name = words[0]!.toUpperCase() + words.slice(1);
  if (run.samples === 0 && run.problems.length === 0) return [`${name}: not measured.`];
  const lines = [...run.problems, ...(run.samples > 0 ? describeMeasured(run) : []), ...describeReplay(run), ...describePaused(kind, run.pictureChecks)];
  return lines.map((line) => `${name}: ${line}`);
}

const MORE_RUNS = "One hiccup is enough to cause this. Please run the test twice more and send every result.";

const VERDICTS: Record<Verdict, { title: string; lead: string[] }> = {
  pass: { title: "Passed", lead: ["Graphics, footage and sound stayed together for the whole test."] },
  "pass-prerendered-only": {
    title: "Passed with rendered graphics only",
    lead: ["Everything stayed together once the graphics had been rendered. Live graphics did not keep up.", MORE_RUNS],
  },
  fail: {
    title: "Did not pass",
    lead: ["Graphics, footage and sound did not stay together closely enough.", MORE_RUNS],
  },
  "not-valid": {
    title: "This run does not count",
    lead: ["Something disturbed the test, so its numbers prove nothing either way. Please do what is advised below and run it again."],
  },
};

export interface Description {
  title: string;
  lead: string[];
  /** Why the run does not count, if it does not. */
  reasons: Reason[];
  measurements: string[];
}

/** The result for the person who ran the test. */
export function describeResult({ verdict, invalidReasons, runs }: Report): Description {
  const { title, lead } = VERDICTS[verdict];
  const hadSound = Object.values(runs).some((run) => run.soundClicks !== null);
  const question =
    "The test cannot hear the speakers. Did you hear a steady click, in time with the picture? Please say so when you send the result.";
  return {
    title,
    lead: hadSound ? [...lead, question] : lead,
    reasons: invalidReasons,
    measurements: [...describeRun("live", runs.live), ...describeRun("swapped", runs.swapped)],
  };
}

/** The computer and what the test ran in, on one line. */
export function describeComputer({ machine, refreshHz, window, build, startedAt }: Report): string {
  const parts = [machine.cpu, machine.gpu, `${machine.memoryGb} GB of memory`, machine.os, `WebView ${machine.webview}`, `${refreshHz} Hz screen`];
  parts.push(`window ${window.width}×${window.height} at ${Math.round(window.scaling * 100)}% scaling`);
  if (machine.onBattery !== null) parts.push(machine.onBattery ? "on battery" : "plugged in");
  if (machine.soundMuted) parts.push("sound muted");
  parts.push(`build ${build.slice(0, 7)}`, `${startedAt.slice(0, 16).replace("T", " ")} UTC`);
  return parts.join(" · ");
}

/** Everything in one block of text to paste into a chat: plain lines first, then the whole report. */
export function resultText(report: Report): string {
  const { title, lead, reasons, measurements } = describeResult(report);
  return [
    title,
    ...lead,
    ...(reasons.length > 0 ? ["", "Why it does not count:", ...reasons.map(({ reason, advice }) => `- ${reason} ${advice}`)] : []),
    "",
    "Measurements:",
    ...measurements.map((line) => `- ${line}`),
    "",
    `Computer: ${describeComputer(report)}`,
    "",
    JSON.stringify(report),
  ].join("\n");
}
