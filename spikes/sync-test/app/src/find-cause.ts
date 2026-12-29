// "Find the cause": plays the same minute again and again, with the graphics or the decoder
// changed, and watches only for the footage to stop. The runs with software decoding happen in a
// second window, because a browser takes such an argument only when it starts.

import { type CauseReport, type CauseRun, type DecoderCheck, KIND_WORDS, type Kind, causeText, inSoftware, makeOrder, minutesLeft, softwareShown } from "./cause.ts";
import { FRAME_RATE } from "./clock.ts";
import { FootageWatch } from "./footage-watch.ts";
import type { CauseSize, Host } from "./host.ts";
import { VideoLayer } from "./layers.ts";
import { NO_TROUBLE, type Trouble, watchWindow } from "./measure.ts";
import { type Decoder, decoderOf } from "./players.ts";
import { type Manifest, type Progress, SETTLED_AT_FRAME, fitStage, graphicsChip, isVideo, keepFullRefresh, load, makeLayers, measureRefresh, play, readManifest, wait, windowSettled, words } from "./run.ts";
import { Sound } from "./sound.ts";
import type { VideoEvent } from "./video-log.ts";

const FOOTAGE = "footage.mp4";
/** Loading and warming up have limits of their own. This is for whatever else gets stuck. */
const LIMIT_AROUND_A_RUN_MS = 100_000;

/** What a window needs for all its runs. */
interface Room {
  host: Host;
  stage: HTMLElement;
  manifest: Manifest;
  sound: Sound | null;
  refreshHz: number;
}

export type Task =
  | { do: "check" }
  | { do: "run"; kind: Kind; round: number; seconds: number; /** Its place among all runs, for the person. */ number: number; of: number };

let room: Promise<Room> | null = null;

async function openRoom(host: Host, stage: HTMLElement): Promise<Room> {
  const manifest = await readManifest(host);
  await windowSettled();
  fitStage(stage, manifest);
  const refreshHz = await measureRefresh();
  // As in the test itself, but here nobody has to hear it.
  const sound = await Sound.open(await load(host, "sound.wav")).catch(() => null);
  return { host, stage, manifest, sound, refreshHz };
}

/** This window may just have been brought back in place of the other one. */
async function windowShown(): Promise<void> {
  const giveUp = performance.now() + 10_000;
  while (document.hidden && performance.now() < giveUp) await wait(50);
}

/** Does a task in this window. */
export async function doTask(host: Host, stage: HTMLElement, task: Task, progress: Progress): Promise<DecoderCheck | CauseRun> {
  await windowShown();
  room ??= openRoom(host, stage);
  const opened = await room.catch((error) => {
    room = null;
    throw error;
  });
  await windowSettled();
  fitStage(stage, opened.manifest);
  return task.do === "check" ? checkDecoder(opened) : playOnce(opened, task, progress);
}

const decoderInUse = async (host: Host): Promise<Decoder | null> => decoderOf(await host.playerEvents().catch(() => []), FOOTAGE);

async function checkDecoder({ host, stage, manifest, refreshHz }: Room): Promise<DecoderCheck> {
  await host.watchPlayers().catch(() => {});
  const footage = new VideoLayer("footage", host.materialAddress + FOOTAGE, "footage", refreshHz);
  let decodeMs: number | null = null;
  footage.onPicture = (ms) => {
    if (ms !== undefined) decodeMs = Math.max(decodeMs ?? 0, Math.round(ms));
  };
  stage.replaceChildren(footage.element);
  try {
    await footage.prepare();
    const { width, height, fps } = manifest;
    const video = { contentType: 'video/mp4; codecs="avc1.640028"', width, height, framerate: fps, bitrate: 1_500_000 };
    const powerEfficient = await navigator.mediaCapabilities.decodingInfo({ type: "file", video }).then((info) => info.powerEfficient, () => null);
    return { argument: await host.softwareArgument().catch(() => null), powerEfficient, decoder: await decoderInUse(host), decodeMs };
  } finally {
    footage.element.pause();
    stage.replaceChildren();
  }
}

const NOT_SOFTWARE = "The footage was not decoded in software, or that could not be shown.";

async function playOnce({ host, stage, manifest, sound, refreshHz }: Room, task: Task & { do: "run" }, progress: Progress): Promise<CauseRun> {
  const { kind, round, seconds, number, of } = task;
  const startedAt = new Date().toISOString();
  const trouble: Trouble = { ...NO_TROUBLE, refreshHz, drawn: [], pictures: [] };
  const frames = Math.min(seconds * FRAME_RATE, manifest.frames);
  const watch = new FootageWatch(manifest.frames);
  const say = (share: number) =>
    progress((number - 1 + share) / of, `Run ${number} of ${of}: ${KIND_WORDS[kind]}. About ${minutesLeft(of - number + 1, seconds, share * seconds)} min left`);

  say(0);
  await host.watchPlayers().catch(() => {});
  const stopWatching = watchWindow(trouble);
  const stopPulse = keepFullRefresh();
  let pageProblem: string | null = null;
  const layers = makeLayers(kind === "rendered" ? "swapped" : "live", { host, trouble }, (problem) => (pageProblem ??= problem));
  const videos = layers.filter(isVideo);
  const footage = videos[0]!;
  footage.onPicture = (ms) => watch.pictureDecoded(performance.now(), ms);
  stage.replaceChildren(...layers.map((layer) => layer.element));

  let ready = false;
  let problem: string | null = null;
  let drawnHz = 0;
  let giveUp = 0;
  const playing = async () => {
    await Promise.all(layers.map((layer) => layer.prepare()));
    ready = true;
    const { measured } = await play({ host, stage, manifest, sound, trouble }, layers, frames, (share) => say(Math.min(share, 1)), undefined, watch);
    drawnHz = measured.drawnHz;
  };
  const stuck = new Promise<never>((_, reject) => {
    giveUp = window.setTimeout(() => reject(new Error("It got stuck.")), seconds * 1000 + LIMIT_AROUND_A_RUN_MS);
  });
  try {
    await Promise.race([playing(), stuck]);
  } catch (error) {
    problem = words(error);
  }
  clearTimeout(giveUp);
  // Footage that was ready and then never got going froze at the very start.
  const neverStarted = ready && problem !== null && footage.shown < SETTLED_AT_FRAME;
  sound?.stop();
  for (const video of videos) video.element.pause();
  stopWatching();
  stopPulse();
  const log: VideoEvent[] = ready ? footage.endLog().events : [];
  stage.replaceChildren();

  const decoder = await decoderInUse(host);
  const seen = watch.result();
  const account = neverStarted ? { ...seen, frozen: true, frozeAtSecond: 0 } : seen;
  if (trouble.hidden || trouble.minimised || trouble.stoppedDrawing) problem = "The window was covered, made small or no longer drawn.";
  else if (neverStarted) problem = null;
  else problem ??= pageProblem;
  if (problem === null && kind === "live-software" && !inSoftware(decoder)) problem = NOT_SOFTWARE;
  const outcome = problem !== null ? "unusable" : account.frozen ? "frozen" : account.stopCount > 0 ? "stopped" : "clean";
  return { kind, round, startedAt, outcome, problem, footage: account, decoder, drawnHz, events: outcome === "clean" ? [] : log };
}

/** What the second window answers: `doTask`'s result, or why there is none. */
export type Answer = { result: DecoderCheck | CauseRun } | { error: string };

async function inSoftwareWindow(host: Host, task: Task): Promise<DecoderCheck | CauseRun> {
  const answer: Answer = JSON.parse(await host.inSoftwareWindow(JSON.stringify(task)));
  if ("error" in answer) throw new Error(answer.error);
  return answer.result;
}

/** In the second window: does what the main one asks, for as long as the program runs. */
export async function serveTasks(host: Host, stage: HTMLElement, progress: Progress): Promise<never> {
  while (true) {
    const task: Task = JSON.parse(await host.nextTask());
    const answer: Answer = await doTask(host, stage, task, progress).then((result) => ({ result }), (error) => ({ error: words(error) }));
    await host.taskDone(JSON.stringify(answer));
  }
}

/** The whole of it, from the main window. Never rejects: whatever goes wrong is in the report. */
export async function findCause(host: Host, stage: HTMLElement, { rounds, seconds }: CauseSize, progress: Progress): Promise<{ report: CauseReport; savedTo: string | null }> {
  const report: CauseReport = {
    version: 1,
    build: __BUILD__,
    startedAt: new Date().toISOString(),
    machine: { cpu: "", gpu: "unknown", memoryGb: 0, os: "", webview: "", soundOutput: null, soundMuted: null, onBattery: null },
    refreshHz: 0,
    keptAwake: false,
    rounds,
    seconds,
    checks: null,
    runs: [],
    stopped: null,
  };
  let savedTo: string | null = null;
  const save = async () => {
    savedTo = await host.saveCause(report.startedAt, causeText(report)).catch(() => savedTo);
  };
  report.keptAwake = await host.keepAwake(true).then(() => true, () => false);
  try {
    progress(0, "Finding out how this computer decodes the footage");
    report.machine.gpu = graphicsChip();
    Object.assign(report.machine, await host.machineInfo());
    const now = (await doTask(host, stage, { do: "check" }, progress)) as DecoderCheck;
    report.refreshHz = (await room!).refreshHz;
    const software = (await inSoftwareWindow(host, { do: "check" })) as DecoderCheck;
    report.checks = { now, software };
    if (!softwareShown(software)) throw new Error("Software decoding could not be switched on, or could not be shown to be on, so there was nothing to compare.");

    const order = makeOrder(rounds);
    for (const [index, { kind, round }] of order.entries()) {
      const task: Task = { do: "run", kind, round, seconds, number: index + 1, of: order.length };
      const startedAt = new Date().toISOString();
      const run = kind === "live-software" ? inSoftwareWindow(host, task) : doTask(host, stage, task, progress);
      const failed = (error: unknown): CauseRun => ({ kind, round, startedAt, outcome: "unusable", problem: words(error), footage: null, decoder: null, drawnHz: 0, events: [] });
      report.runs.push((await run.catch(failed)) as CauseRun);
      await save();
    }
  } catch (error) {
    report.stopped = words(error);
    await save();
  }
  await host.keepAwake(false).catch(() => {});
  return { report, savedTo };
}
