// "Find the cause": what is played in which order, what the freezes point to, and how to say it.

import type { FootageAccount } from "./footage-watch.ts";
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
  /** "stopped" is a stop that was over before it became a freeze. */
  outcome: "clean" | "stopped" | "frozen" | "unusable";
  /** Why it is not usable. */
  problem: string | null;
  footage: FootageAccount | null;
  /** What decoded the footage. */
  decoder: Decoder | null;
  /** What the footage went through. Empty when it played without a stop. */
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

export const inSoftware = (decoder: Decoder | null) => decoder !== null && decoder.hardware === false && decoder.earlier.length === 0;

/** The argument alone does not show that it was heeded, nor the decoder alone that it was the argument. */
export const softwareShown = ({ argument, decoder }: DecoderCheck) => argument === true && inSoftware(decoder);

/** Whether a run began with the computer's own decoder. A browser may give that up, and then for good. */
const beganInHardware = ({ decoder }: CauseRun) => decoder && (decoder.hardware === true || decoder.earlier.length > 0);

/** So few runs of a kind can hide a freeze that comes now and then. */
const CLEAN_RUNS_WANTED = 5;
const FREEZES_WANTED = 2;

function count(runs: CauseRun[], kind: Kind) {
  const all = runs.filter((run) => run.kind === kind);
  const usable = all.filter(({ outcome }) => outcome !== "unusable");
  const frozen = usable.filter(({ outcome }) => outcome === "frozen");
  return { usable: usable.length, unusable: all.length - usable.length, frozen, clean: usable.length >= CLEAN_RUNS_WANTED && frozen.length === 0, bad: frozen.length >= FREEZES_WANTED };
}

/** What the runs point to, in sentences no stronger than the numbers. */
export function conclude({ runs, checks, stopped }: CauseReport): string[] {
  const sentences = stopped ? [`This ended early. ${stopped}`] : [];
  const [live, software, rendered] = KINDS.map((kind) => count(runs, kind)) as [ReturnType<typeof count>, ReturnType<typeof count>, ReturnType<typeof count>];
  const frozen = live.frozen.length + software.frozen.length + rendered.frozen.length;
  if (live.usable + software.usable + rendered.usable === 0) return [...sentences, "No run could be used, so this says nothing about the cause."];

  const asNow = new Set(runs.filter(({ kind, outcome }) => kind !== "live-software" && outcome !== "unusable").map(beganInHardware));
  const alike = asNow.size <= 1;
  const different = alike && !asNow.has(false) && !asNow.has(null) && checks !== null && checks.now.decoder?.hardware === true && softwareShown(checks.software);
  if (frozen === 0) {
    sentences.push("The footage never froze, so this session could not tell what stops it.");
  } else {
    const found = [];
    if (different) {
      if (live.bad && software.clean) found.push("This points to the graphics chip's video decoder: beside live graphics the footage froze with it, and never with software decoding.");
      if (software.bad && live.clean) found.push("This points to software decoding: beside live graphics the footage froze with it, and never with the graphics chip's decoder.");
      if (live.bad && software.bad) found.push("Beside live graphics the footage froze with either decoder, so the choice of decoder does not explain it.");
    }
    if (alike && live.bad && rendered.clean) found.push("This points to the live graphics playing a part: with rendered ones the footage never froze.");
    if (alike && rendered.bad && live.clean) found.push("This points to the rendered graphics playing a part: with live ones the footage never froze.");
    if (live.bad && rendered.bad) found.push("The footage froze with live graphics and with rendered ones, so the live graphics are not needed for it.");
    if (found.some((sentence) => sentence.startsWith("This points"))) found.push("That is a strong hint and not a proof.");
    sentences.push(...(found.length > 0 ? found : ["The footage froze, but there were too few freezes or too few clean runs of another kind to say which part stops it."]));
  }
  if (!alike) sentences.push('The browser did not use the same decoder in all runs "as now", so they cannot be compared with the others.');
  else if (!different) sentences.push("On this computer the test cannot tell the two decoders apart, so it says nothing about them.");
  return sentences;
}

/** The table: kind, runs, how many froze, and when. */
export function causeRows({ runs }: CauseReport): string[][] {
  return KINDS.map((kind) => {
    const { usable, unusable, frozen } = count(runs, kind);
    return [
      sentence(KIND_WORDS[kind]),
      unusable > 0 ? `${usable} (and ${unusable} not usable)` : String(usable),
      String(frozen.length),
      frozen.map(({ footage }) => `${footage?.frozeAtSecond ?? 0} s`).join(", "),
    ];
  });
}

export const CAUSE_HEADINGS = ["Kind", "Runs", "Froze", "When"];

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
    const { before, during, stopCount, stops } = footage;
    const longest = Math.max(...stops.map(({ ms }) => ms));
    const what =
      outcome === "frozen"
        ? `froze at ${footage.frozeAtSecond} s`
        : stopCount === 0
          ? "no stop"
          : `${stopCount} short ${stopCount === 1 ? "stop" : "stops"}, the longest ${longest} ms, at ${stops.map(({ second }) => `${second} s`).join(", ")}`;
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
