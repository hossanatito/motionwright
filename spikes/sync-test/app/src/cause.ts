// "Find the cause": what is played in which order, what the freezes point to, and how to say it.

import { type FootageAccount, LONGEST_GAP_MS } from "./footage-watch.ts";
import type { Decoder } from "./players.ts";
import { type Machine, withoutPaths } from "./report.ts";
import type { VideoEvent } from "./video-log.ts";

export const KINDS = ["live", "live-software", "rendered"] as const;
export type Kind = (typeof KINDS)[number];

export const KIND_WORDS: Record<Kind, string> = {
  live: "live graphics, decoder as now",
  "live-software": "live graphics, software decoding",
  rendered: "rendered graphics, decoder as now",
};

/** Each kind goes first, and follows each of the others, about as often. */
const ROUNDS: Kind[][] = [
  ["live", "live-software", "rendered"],
  ["live-software", "rendered", "live"],
  ["rendered", "live", "live-software"],
  ["live", "rendered", "live-software"],
  ["live-software", "live", "rendered"],
];

export const makeOrder = (rounds: number): { kind: Kind; round: number }[] =>
  Array.from({ length: rounds }, (_, index) => ROUNDS[index % ROUNDS.length]!.map((kind) => ({ kind, round: index + 1 }))).flat();

/** Loading, warming up and changing windows, for each run. */
const AROUND_A_RUN_SECONDS = 8;

export const minutesLeft = (runs: number, seconds: number, played = 0) => Math.max(1, Math.round((runs * (seconds + AROUND_A_RUN_SECONDS) - played) / 60));

export interface CauseRun {
  kind: Kind;
  round: number;
  startedAt: string;
  /** "stopped" had a long stop, of half a second or more, that was over before it became a freeze. A clean one can have had short ones. */
  outcome: "clean" | "stopped" | "frozen" | "unusable";
  /** Why it is not usable. */
  problem: string | null;
  footage: FootageAccount | null;
  /** What decoded the footage. */
  decoder: Decoder | null;
  /** What the footage went through. Empty when it played without any stop. */
  events: VideoEvent[];
}

/** What a window's browser does with the footage, found out before the runs. */
export interface DecoderCheck {
  /** Whether the browser's own process was started with the argument for software decoding. Null when that cannot be seen. */
  argument: boolean | null;
  /** From `mediaCapabilities.decodingInfo`. */
  powerEfficient: boolean | null;
  decoder: Decoder | null;
  decodeMs: number | null;
}

export interface CauseReport {
  version: 1;
  build: string;
  startedAt: string;
  machine: Machine;
  refreshHz: number;
  /** Whether Windows agreed to keep the computer awake and its screen on. */
  keptAwake: boolean;
  rounds: number;
  /** How long each run is. */
  seconds: number;
  checks: Record<"now" | "software", DecoderCheck> | null;
  runs: CauseRun[];
  /** Why it ended before all runs were made. */
  stopped: string | null;
}

type InUse = "chip" | "software" | "not known";

/** What a video began with. A browser may give the computer's own decoder up on the way, and then for good. */
function beganWith(decoder: Decoder | null): InUse {
  if (decoder === null) return "not known";
  if (decoder.hardware === true || decoder.earlier.length > 0) return "chip";
  return decoder.hardware === false ? "software" : "not known";
}

/** The argument alone does not show that it was heeded, nor the decoder alone that it was the argument. */
export const softwareShown = ({ argument, decoder }: DecoderCheck) => argument === true && beganWith(decoder) === "software";

/** A run begins up to this far into the clip, so it is watched for a little less than its length. */
const BEGINS_WITHIN_SECONDS = 2;

/** What is known of a run once it is over. */
export interface RunFacts {
  kind: Kind;
  /** How long it should have been. */
  seconds: number;
  footage: FootageAccount;
  decoder: Decoder | null;
  /** The window was covered, made small or no longer drawn. */
  windowTrouble: boolean;
  /** What a page of the graphics reported. */
  graphicsProblem: string | null;
  /** Why the run broke off. */
  error: string | null;
  /** It broke off because the footage was ready and then did not begin to play. */
  footageNeverStarted: boolean;
}

/** What a run counts as. Nothing is frozen or clean only because the run went wrong. */
export function judgeRun({ kind, seconds, footage: seen, decoder, windowTrouble, graphicsProblem, error, footageNeverStarted }: RunFacts): Pick<CauseRun, "outcome" | "problem" | "footage"> {
  const footage = footageNeverStarted ? { ...seen, frozen: true, frozeAtSecond: 0 } : seen;
  let problem: string | null = null;
  if (windowTrouble) problem = "The window was covered, made small or no longer drawn.";
  else if (seen.longestGapMs > LONGEST_GAP_MS) problem = `The window was not drawn for ${Math.round(seen.longestGapMs / 100) / 10} seconds. The computer may have slept, or something covered the window.`;
  else if (graphicsProblem !== null) problem = graphicsProblem;
  else if (kind === "live-software" && beganWith(decoder) === "chip") problem = "The footage was not decoded in software.";
  else if (!footage.frozen && error !== null) problem = error;
  else if (!footage.frozen && seen.watchedSeconds < seconds - BEGINS_WITHIN_SECONDS) problem = `The run ended after ${seen.watchedSeconds} of ${seconds} seconds.`;
  return { outcome: problem !== null ? "unusable" : footage.frozen ? "frozen" : footage.longStops > 0 ? "stopped" : "clean", problem, footage };
}

const usable = (runs: CauseRun[]) => runs.filter(({ outcome }) => outcome !== "unusable");
const hadTrouble = ({ outcome }: CauseRun) => outcome === "frozen" || outcome === "stopped";

/** With fewer runs of a kind, two kinds are not compared. */
const RUNS_WANTED = 4;
/** With trouble in this many of its four or five runs, and in none of the other kind, a kind is pointed to. */
const TROUBLE_WANTED = 4;

/** Compares two kinds that differ in one thing. `names` and `causes` say what each has. */
function compare(runs: [CauseRun[], CauseRun[]], names: string, causes: [string, string]): string[] {
  const [a, b] = runs.map((all) => all.filter(hadTrouble).length) as [number, number];
  const counts = `${names}, the footage froze or had a long stop in ${a} of ${runs[0].length} beside ${b} of ${runs[1].length} runs.`;
  if (runs.some((all) => all.length < RUNS_WANTED)) return [counts, "Those are too few runs to compare; please run it once more."];
  if (a > 0 && b > 0) return [counts, "It happened with both, so this alone does not explain it.", ...(Math.abs(a - b) > 1 ? ["Whether it is worse with one of them is not certain; please run it once more."] : [])];
  if (a + b === 0) return [counts];
  const cause = causes[a > 0 ? 0 : 1];
  if (a + b < TROUBLE_WANTED) return [counts, `It may be ${cause}, but this session is not enough to say; please run it once more.`];
  return [counts, `This points to ${cause}. That is a strong hint and not a proof.`];
}

const ON_THE_CHIP = "decoding on the graphics chip";

/** What the runs point to, in sentences no stronger than the numbers. */
export function conclude({ runs, checks, stopped }: CauseReport): string[] {
  const sentences = stopped ? [`This ended early. ${stopped}`] : [];
  const used = usable(runs);
  if (used.length === 0) return [...sentences, "No run could be used, so this says nothing about the cause."];

  const frozen = used.filter(({ outcome }) => outcome === "frozen").length;
  const long = used.filter(({ outcome }) => outcome === "stopped").length;
  if (frozen + long === 0) {
    return [
      ...sentences,
      `The footage never froze nor stood still for half a second or longer in ${used.length} ${used.length === 1 ? "run" : "runs"}, so this session could not tell what stops it. It may do so another time; please run it once more.`,
    ];
  }
  sentences.push(`The footage froze in ${frozen} of ${used.length} runs, and stood still for half a second or longer in ${long} more.`);

  // A run whose decoder is not known could be of either kind.
  const known = used.filter(({ decoder }) => beganWith(decoder) !== "not known");
  const leftOut = used.length - known.length;
  if (leftOut > 0) sentences.push(`${leftOut} ${leftOut === 1 ? "run is" : "runs are"} left out below, because the decoder is not known.`);
  const [live, software, rendered] = KINDS.map((kind) => known.filter((run) => run.kind === kind)) as [CauseRun[], CauseRun[], CauseRun[]];
  const asNow = new Set([...live, ...rendered].map(({ decoder }) => beganWith(decoder)));
  if (asNow.size > 1) return [...sentences, 'The browser did not use the same decoder in all runs "as now", so they cannot be compared with the others.'];

  if (asNow.has("software")) {
    sentences.push("On this computer the footage is decoded in software anyway, so the test cannot tell the two decoders apart and says nothing about them.");
  } else if (checks !== null && softwareShown(checks.software)) {
    const found = compare([live, software], "With decoding on the graphics chip and with that turned off", [ON_THE_CHIP, "decoding in software"]);
    sentences.push(...found);
    if (found.some((sentence) => sentence.includes(`points to ${ON_THE_CHIP}`))) sentences.push("Decoding there is what was turned off, which does not mean that the chip is at fault.");
  }
  sentences.push(...compare([live, rendered], "With live graphics and with rendered ones", ["the live graphics playing a part", "the rendered graphics playing a part"]));
  return sentences;
}

/** The table. */
export function causeRows({ runs }: CauseReport): string[][] {
  return KINDS.map((kind) => {
    const all = runs.filter((run) => run.kind === kind);
    const used = usable(all);
    const frozen = used.filter(({ outcome }) => outcome === "frozen");
    const seen = used.flatMap(({ footage }) => footage ?? []);
    const longest = Math.max(0, ...seen.map(({ longestStopMs }) => longestStopMs));
    const watched = seen.reduce((sum, { watchedSeconds }) => sum + watchedSeconds, 0);
    const decoded = seen.reduce((sum, { decodedPerSecond, watchedSeconds }) => sum + decodedPerSecond * watchedSeconds, 0);
    return [
      sentence(KIND_WORDS[kind]),
      all.length > used.length ? `${used.length} (and ${all.length - used.length} not usable)` : String(used.length),
      frozen.length > 0 ? `${frozen.length} (at ${frozen.map(({ footage }) => `${footage?.frozeAtSecond ?? 0} s`).join(", ")})` : "0",
      String(used.filter(({ outcome }) => outcome === "stopped").length),
      longest > 0 ? `${longest} ms` : "none",
      watched > 0 ? String(Math.round((decoded / watched) * 10) / 10) : "not known",
    ];
  });
}

export const CAUSE_HEADINGS = ["Kind", "Runs", "Froze", "Long stops", "Longest stop", "Decoded a second"];
export const CAUSE_TABLE_NOTE = "A long stop lasts half a second or longer and ends by itself. The column counts the runs that had one without freezing.";

const sentence = (words: string) => words[0]!.toUpperCase() + words.slice(1);

const sayDecoder = (decoder: Decoder | null) =>
  decoder === null
    ? "decoder not known"
    : `${[...decoder.earlier, decoder.name].join(", then ")}, ${decoder.hardware === null ? "kind not known" : decoder.hardware ? "the graphics chip" : "software"}`;

/** One line for each run. */
export function causeLines({ runs }: CauseReport): string[] {
  return runs.map(({ kind, outcome, problem, footage, decoder }, index) => {
    const name = `Run ${index + 1}, ${KIND_WORDS[kind]} (${sayDecoder(decoder)})`;
    if (outcome === "unusable" || footage === null) return `${name}: not usable: ${withoutPaths(problem ?? "nothing was measured.")}`;
    const { before, during, stopCount, stops, longestStopMs } = footage;
    const what =
      outcome === "frozen"
        ? `froze at ${footage.frozeAtSecond} s`
        : stopCount === 0
          ? "no stop"
          : `${stopCount} ${stopCount === 1 ? "stop" : "stops"}, the longest ${longestStopMs} ms, ${stopCount > stops.length ? "first at" : "at"} ${stops.map(({ second }) => `${second} s`).join(", ")}`;
    const time = (ms: number | null) => (ms === null ? "not known" : `${ms} ms`);
    const errors = decoder && decoder.errors.length > 0 ? ` The browser reported: ${decoder.errors.join(", ")}.` : "";
    if (!during) return `${name}: ${what}. Decoded pictures a second: ${before.decodedPerSecond}. Longest decode: ${time(before.longestDecodeMs)}.${errors}`;
    const decodeDuring = during.longestDecodeMs === null ? "none came during" : `${during.longestDecodeMs} ms during`;
    return (
      `${name}: ${what}. Decoded pictures a second: ${before.decodedPerSecond} before, ${during.decodedPerSecond} during. ` +
      `Longest decode: ${time(before.longestDecodeMs)} before, ${decodeDuring}.${errors}`
    );
  });
}

const describeCheck = (name: string, { argument, powerEfficient, decoder }: DecoderCheck) => {
  const say = (value: boolean | null) => (value === null ? "not known" : value ? "yes" : "no");
  return `${name}: ${sayDecoder(decoder)}. Started with the argument for software decoding: ${say(argument)}. Called power efficient by the browser: ${say(powerEfficient)}.`;
};

const LARGEST_TEXT_BYTES = 39_000;

/** What is copied, and saved after every run. The numbers are at the end, with shorter logs when it would grow too long. */
export function causeText(report: CauseReport): string {
  const { checks, machine, runs, rounds } = report;
  const table = [CAUSE_HEADINGS, ...causeRows(report)];
  const widths = CAUSE_HEADINGS.map((_, column) => Math.max(...table.map((row) => row[column]!.length)));
  const words = [
    ...table.map((row) => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()),
    CAUSE_TABLE_NOTE,
    "",
    ...conclude(report).map(withoutPaths),
    `${runs.length} of ${rounds * KINDS.length} runs were made.`,
    ...(report.keptAwake ? [] : ["The computer could not be kept awake, so it may have slept or turned its screen off."]),
    "",
    ...causeLines(report),
    "",
    ...(checks ? [describeCheck("Decoder as now", checks.now), describeCheck("Software decoding", checks.software)] : []),
    `Computer: ${machine.cpu} · ${machine.gpu} · ${machine.memoryGb} GB of memory · ${machine.os} · WebView ${machine.webview} · plugged in: ${machine.onBattery === null ? "not known" : machine.onBattery ? "no" : "yes"}`,
    "",
  ].join("\n");
  let text = "";
  for (const kept of [60, 40, 25, 15, 8, 4, 0]) {
    const shorter = runs.map((run) => ({ ...run, problem: run.problem && withoutPaths(run.problem), events: run.events.slice(0, kept) }));
    text = `${words}\n${JSON.stringify({ ...report, stopped: report.stopped && withoutPaths(report.stopped), runs: shorter })}`;
    if (new TextEncoder().encode(text).length < LARGEST_TEXT_BYTES) break;
  }
  return text;
}
