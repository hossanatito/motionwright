// The report: what a pass is, the verdict, and how to say it in plain words.

import type { SoundClicks } from "./clicks.ts";
import type { FileAnswer } from "./host.ts";
import type { JumpTest } from "./jumps.ts";
import {
  FRAMES_ALLOWED,
  LAYERS,
  type LayerName,
  type Markers,
  type Measured,
  type OffStretches,
  RUN_WORDS,
  type Reason,
  type PerLayer,
  type RunKind,
  type TakenPictures,
  type Trouble,
  invalidReasons,
} from "./measure.ts";
import type { SteeringNumbers } from "./steer.ts";
import type { VideoAccount } from "./video-log.ts";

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
  /** What the layers reported at each refresh from just before the picture was asked for to just after it had come. */
  reported: Reports[];
}

/** The frames that the layers reported at one moment, in the order of `LAYERS`. Short, because there are many. */
export type Reports = [footage: number, hyperframes: number, remotion: number];

/** The longest that the thread of the program's window made a small task wait. */
export interface ThreadWaited {
  longestMs: number;
  /** When that wait began, in ms since playing began, as in the logs of the videos. */
  ms: number;
  /** How many tasks it was given, ten a second at most. */
  count: number;
}

export interface RunResult extends Measured {
  /** Null when the run had no sound to follow. */
  soundDriftMs: number | null;
  /** Clicks found on the way to the sound output. Null without sound. */
  soundClicks: SoundClicks | null;
  /** How the videos were kept on time while measuring. */
  steering: Partial<PerLayer<SteeringNumbers>>;
  /** Measuring had to begin while a video was still being corrected. */
  stillCorrecting: boolean;
  /** How long after the clock's start measuring began, and which layers it waited for last. */
  leadInMs: number;
  waitedFor: LayerName[];
  /** What each video went through in the measured minute, and how its files were answered meanwhile. */
  videos: Partial<PerLayer<VideoAccount>>;
  files: FileAnswer[] | null;
  windowThread: ThreadWaited | null;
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
  /** Made after both runs. Null when the test ended before. The verdict does not depend on it. */
  jumpTest: JumpTest | null;
  verdict: Verdict;
}

const LAYER_WORDS: Record<LayerName, string> = { footage: "Footage", hyperframes: "HyperFrames", remotion: "Remotion" };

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
  steering: {},
  stillCorrecting: false,
  leadInMs: 0,
  waitedFor: [],
  videos: {},
  files: null,
  windowThread: null,
  pictureChecks: [],
  playingChecks: [],
  problems,
  pass: false,
});

/** How far a layer may be from the asked frame while paused: nothing for videos, one frame for live pages. */
const PAUSED_ALLOWED: Record<RunKind, number> = { live: FRAMES_ALLOWED, swapped: 0 };

const pausedWrong = (kind: RunKind, { frame, markers }: PictureCheck): boolean =>
  LAYERS.some((layer) => markers[layer] === null || Math.abs(markers[layer] - frame) > PAUSED_ALLOWED[kind]);

/**
 * The layers whose number in the picture does not fit what they reported, give or take one frame.
 * A picture can take several frames' time to make, but it shows one moment of it. So all layers must
 * fit the same moment, and the best fitting one counts. Where reports jumped, because the window was
 * not drawn for a while, the picture may show anything between the two.
 */
function lyingIn({ markers, reported }: PlayingCheck): LayerName[] {
  const wrongAt = reported.map((reports, moment) => {
    const following = reported[moment + 1];
    const jumped = following?.some((frame, index) => Math.abs(frame - reports[index]!) > 1);
    const next = following && jumped ? following : reports;
    return LAYERS.filter((layer, index) => {
      const shown = markers[layer];
      const [from, to] = [Math.min(reports[index]!, next[index]!), Math.max(reports[index]!, next[index]!)];
      return shown !== null && (shown < from - FRAMES_ALLOWED || shown > to + FRAMES_ALLOWED);
    });
  });
  return wrongAt.sort((a, b) => a.length - b.length)[0] ?? [];
}

const nothingRead = ({ markers }: PlayingCheck): boolean => LAYERS.every((layer) => markers[layer] === null);

/** The layers were more than one frame apart in the picture. */
const apart = ({ spread }: PlayingCheck): boolean => spread !== null && spread > FRAMES_ALLOWED;

/** At some moment while the picture was taken, the layers themselves reported that they were. */
const saidSo = ({ reported }: PlayingCheck): boolean => reported.some((reports) => Math.max(...reports) - Math.min(...reports) > FRAMES_ALLOWED);

/** Every layer reported its frame truly, and that they were apart. */
const trulyApart = (check: PlayingCheck): boolean => apart(check) && lyingIn(check).length === 0 && saidSo(check);

/**
 * A run is measured by what its layers report, and the pictures of the replay are there to show that such
 * reports are true. So a layer fails here that shows another frame than it reports, or none while others
 * can be read, and so do layers that are apart without a word of it.
 */
export function replayProblems(checks: PlayingCheck[]): string[] {
  const counted = (wrong: (check: PlayingCheck) => boolean, problem: (share: string) => string) => {
    const count = checks.filter(wrong).length;
    return count > 0 ? [problem(`in ${count} of ${checks.length} pictures of the replay`)] : [];
  };
  return [
    ...LAYERS.flatMap((layer) => [
      ...counted((check) => lyingIn(check).includes(layer), (share) => `${LAYER_WORDS[layer]} showed another frame than it reported ${share}.`),
      ...counted((check) => check.markers[layer] === null && !nothingRead(check), (share) => `${LAYER_WORDS[layer]} could not be read ${share}, while another layer could.`),
    ]),
    ...counted((check) => apart(check) && lyingIn(check).length === 0 && !saidSo(check), (share) => `layers were more than one frame apart ${share}, and none of them reported it.`),
  ];
}

/**
 * How many pictures were taken, and how many of them cannot show whether the layers report truly at the usual pace: without any number,
 * or slowed by the picture-taking. Nothing for a run whose measured minute, `minute`, has failed
 * already: that needs no pictures, and must not turn into a run that does not count.
 */
export function picturesTaken(
  run: RunKind,
  minute: Pick<RunResult, "samplesOverOneFrame" | "problems">,
  checks: PlayingCheck[],
  wanted: number,
): TakenPictures[] {
  if (minute.samplesOverOneFrame > 0 || minute.problems.length > 0) return [];
  return [{ run, taken: checks.length, wanted, unusable: checks.filter((check) => nothingRead(check) || trulyApart(check)).length }];
}

/** What a measured run's numbers show to be broken, apart from layers that were off. */
export function problemsIn({ framesShown, framesExpected }: Pick<Measured, "framesShown" | "framesExpected">): string[] {
  if (framesShown >= framesExpected * FRAMES_WANTED) return [];
  return [`too many frames were skipped: only ${framesShown} of ${framesExpected} were shown.`];
}

/**
 * The layers' own account must be good and the pictures must bear it out, so a layer
 * that says the right frame while showing another still fails. How a live page's edges and
 * shades differ from the export is listed but does not fail it.
 */
export function runPasses(kind: RunKind, run: Omit<RunResult, "pass">): boolean {
  const measured = run.samples > 0 && run.pictureChecks.length > 0 && run.playingChecks.length > 0;
  const looksRight = kind === "live" || run.pictureChecks.every((check) => check.differentShare <= DIFFERENT_SHARE_ALLOWED);
  return (
    measured &&
    run.problems.length === 0 &&
    run.samplesOverOneFrame === 0 &&
    replayProblems(run.playingChecks).length === 0 &&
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
export const withoutPaths = (text: string) => text.replace(/(file:\/\/|\\\\|\b[a-z]:[\\/]|\/(home|users)\/).*/gi, "(a file)");

export function makeReport(machine: Machine, setting: Setting, trouble: Trouble, live: RunResult, swapped: RunResult, jumpTest: JumpTest | null = null): Report {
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
    // A copy: when the test took too long, the jumps can still be going on.
    jumpTest: jumpTest && { ...jumpTest, jumps: [...jumpTest.jumps], problem: jumpTest.problem && withoutPaths(jumpTest.problem) },
    verdict: judge(reasons, live, swapped),
  };
}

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

const SLOW_START_MS = 1000;
const seconds = (ms: number) => Math.round(ms / 100) / 10;

function describeMeasured(run: RunResult): string[] {
  const gaps = LAYERS.map((layer) => `${LAYER_WORDS[layer]} ${frames(run.worstGapFrames[layer])}`).join(", ");
  const lines = [
    `furthest from the clock at any moment: ${gaps}. Furthest between two layers: ${frames(run.worstBetweenLayers)}.`,
    `${run.framesShown} of ${run.framesExpected} frames were shown, and the window was drawn ${run.drawnHz} times a second. Measuring began at frame ${run.measuredFrom}.`,
  ];
  if (run.stillCorrecting) lines.push(`a video was still being brought to its place when measuring began, ${seconds(run.leadInMs)} seconds after the start.`);
  // The wait hides a slow start from the measurement, so it has to be said.
  else if (run.leadInMs > SLOW_START_MS && run.waitedFor.length > 0) {
    const names = list(run.waitedFor.map((layer) => (layer === "footage" ? "the footage" : LAYER_WORDS[layer])));
    lines.push(`${names} needed ${seconds(run.leadInMs)} seconds to get in step at the start.`);
  }
  if (run.samplesOverOneFrame > 0) {
    lines.push(`more than one frame off in ${run.samplesOverOneFrame} of ${run.samples} screen refreshes, ${describeStretches(run.offStretches)}`);
  }
  if (run.soundDriftMs !== null) lines.push(`the sound's clock and the computer's were at most ${Math.abs(run.soundDriftMs)} ms apart.`);
  if (run.soundClicks) lines.push(`${run.soundClicks.heard} of ${run.soundClicks.expected} clicks were sent to the sound output on time.`);
  for (const layer of LAYERS) {
    const video = run.steering[layer];
    if (!video) continue;
    const side = video.averageOffsetFrames < 0 ? "behind" : "ahead";
    lines.push(
      `the ${LAYER_WORDS[layer]} video was ${Math.abs(video.averageOffsetFrames)} frames ${side} on average and ` +
        `${video.largestOffsetFrames} off at most, with ${video.rateChanges} changes of speed and ${video.seeks} jumps.`,
    );
  }
  return lines;
}

function describeReplay({ playingChecks, samplesOverOneFrame }: RunResult): string[] {
  const taken = playingChecks.length;
  if (taken === 0) return [];
  const lines = [];
  // The layers that did not are named among the problems.
  if (replayProblems(playingChecks).length === 0) {
    lines.push(`${taken} pictures from a separate ${REPLAY_SECONDS}-second replay show the frames that the layers reported.`);
  }
  const listed = playingChecks.filter(trulyApart);
  if (listed.length > 0) {
    const widest = Math.max(...listed.map(({ spread }) => spread ?? 0));
    const why = samplesOverOneFrame > 0 ? "as in the measured minute" : "because taking pictures slowed the replay. This does not count against the run";
    lines.push(`in ${listed.length} of the ${taken} pictures layers were up to ${frames(widest)} apart, and said so, ${why}.`);
  }
  const unread = playingChecks.filter(nothingRead).length;
  if (unread > 0) lines.push(`no frame number could be read in ${unread} of the ${taken} pictures from the replay.`);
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

function describeJumps(test: JumpTest | null): string[] {
  if (!test) return [];
  const { jumps, problem } = test;
  const slowest = (times: (number | null)[]) => (times.includes(null) ? "more than 10 seconds" : `${Math.max(...(times as number[]))} ms`);
  const lines = [];
  if (jumps.length > 0) {
    lines.push(
      `${jumps.length} jumps in the footage while it played: at worst it took ${slowest(jumps.map((jump) => jump.firstFrameMs))} until the first picture, ` +
        `and ${slowest(jumps.map((jump) => jump.flowingMs))} until it ran evenly again.`,
    );
  }
  if (problem) lines.push(problem);
  return lines.map((line) => `Extra check, which does not count towards the result: ${line}`);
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
export function describeResult({ verdict, invalidReasons, runs, jumpTest }: Report): Description {
  const { title, lead } = VERDICTS[verdict];
  const hadSound = Object.values(runs).some((run) => run.soundClicks !== null);
  const question =
    "The test cannot hear the speakers. Did you hear a steady click, in time with the picture? Please say so when you send the result.";
  return {
    title,
    lead: hadSound ? [...lead, question] : lead,
    reasons: invalidReasons,
    measurements: [...describeRun("live", runs.live), ...describeRun("swapped", runs.swapped), ...describeJumps(jumpTest)],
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
