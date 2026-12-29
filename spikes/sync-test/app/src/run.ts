// The whole test: prepare, play both versions while measuring, photograph the
// window while playing and while paused, and put the report together.

import { type SoundClicks, checkClicks } from "./clicks.ts";
import { FRAME_RATE, PlayClock, audibleTime, frameAt, reportsTime } from "./clock.ts";
import { type Picture, type Rect, decodePng, differentShare, placeInPicture, readMarkers, tooSmallToRead } from "./compare.ts";
import type { FootageWatch } from "./footage-watch.ts";
import type { FileAnswer, Host } from "./host.ts";
import { type JumpTest, tryJumps } from "./jumps.ts";
import { type Layer, LayerError, LivePage, VideoLayer, until } from "./layers.ts";
import {
  LAYERS,
  type LayerName,
  LeadIn,
  type Markers,
  Measurement,
  NO_TROUBLE,
  type PerLayer,
  RUN_WORDS,
  type RunKind,
  type Trouble,
  refreshRate,
  spreadOf,
  watchWindow,
} from "./measure.ts";
import {
  type Machine,
  type PictureCheck,
  type PlayingCheck,
  REPLAY_SECONDS,
  type Report,
  type Reports,
  type RunResult,
  type Setting,
  type ThreadWaited,
  emptyRun,
  makeReport,
  picturesTaken,
  problemsIn,
  replayProblems,
  runPasses,
} from "./report.ts";
import { ClickCheckError, Sound, clicksInClip } from "./sound.ts";
import { Steering } from "./steer.ts";

const PICTURE_EVERY_MS = 500;
/** Videos start unevenly, and have settled into even playing by this frame. */
const SETTLED_AT_FRAME = 6;
/** Twice what the test takes, and less than the program itself waits in an automatic run. */
const WHOLE_TEST_LIMIT_MS = 8 * 60_000;

export interface Manifest {
  seconds: number;
  fps: number;
  frames: number;
  width: number;
  height: number;
  markers: PerLayer<Rect>;
  sampleFrames: number[];
}

export type Progress = (share: number, doing: string) => void;

export interface Test {
  host: Host;
  stage: HTMLElement;
  manifest: Manifest;
  sound: Sound | null;
  trouble: Trouble;
}

export const words = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The next refresh's time, or null after a second without one: a window that is not drawn gets none. */
function nextRefresh(): Promise<number | null> {
  return new Promise((resolve) => {
    const giveUp = setTimeout(() => resolve(null), 1000);
    requestAnimationFrame((time) => {
      clearTimeout(giveUp);
      resolve(time);
    });
  });
}

/** Never rejects, and always ends: whatever goes wrong or gets stuck ends up in the report. */
export function runTest(host: Host, stage: HTMLElement, progress: Progress): Promise<Report> {
  const state: State = {
    machine: { cpu: "", gpu: "unknown", memoryGb: 0, os: "", webview: "", soundOutput: null, soundMuted: null, onBattery: null },
    setting: { build: __BUILD__, startedAt: new Date().toISOString(), window: windowSize(), shownAt: { width: 0, height: 0 } },
    trouble: { ...NO_TROUBLE, drawn: [], pictures: [] },
    live: emptyRun(),
    swapped: emptyRun(),
    jumpTest: null,
    judged: false,
  };
  const report = () => makeReport(state.machine, state.setting, state.trouble, state.live, state.swapped, state.jumpTest);
  return new Promise((resolve) => {
    const giveUp = setTimeout(() => {
      if (!state.judged) state.trouble.brokeOff ??= "It took far too long.";
      else if (state.jumpTest) state.jumpTest.problem ??= "It took far too long.";
      resolve(report());
    }, WHOLE_TEST_LIMIT_MS);
    void fillReport(host, stage, progress, state).then(() => {
      clearTimeout(giveUp);
      resolve(report());
    });
  });
}

/** What the report is made of, filled in as the test goes along. */
interface State {
  machine: Machine;
  setting: Setting;
  trouble: Trouble;
  live: RunResult;
  swapped: RunResult;
  jumpTest: JumpTest | null;
  /** Both runs are over. Nothing after this may change what they showed. */
  judged: boolean;
}

const windowSize = () => ({ width: window.innerWidth, height: window.innerHeight, scaling: window.devicePixelRatio });

async function fillReport(host: Host, stage: HTMLElement, progress: Progress, state: State): Promise<void> {
  const { trouble } = state;
  let sound: Sound | null = null;
  let stopWatching = () => {};
  // Keeps the screen from switching itself off part-way. Not every machine offers it.
  let stopPulse = () => {};
  let awake: WakeLockSentinel | null = null;
  void navigator.wakeLock?.request("screen").then((lock) => (awake = lock), () => {});
  try {
    progress(0, "Getting ready");
    state.machine.gpu = graphicsChip();
    Object.assign(state.machine, await host.machineInfo());
    const manifest = await readManifest(host);
    await windowSettled();
    state.setting.window = windowSize();
    fitStage(stage, manifest);
    stopWatching = watchWindow(trouble);
    trouble.refreshHz = await measureRefresh();

    const clip = await load(host, "sound.wav");
    if (state.machine.soundOutput === false) {
      trouble.noSoundOutput = true;
      trouble.clickCheckFailed = await clickCheckProblem(clip).catch(words);
    } else {
      sound = await Sound.open(clip).catch((error) => {
        trouble[error instanceof ClickCheckError ? "clickCheckFailed" : "soundNeverStarted"] = words(error);
        return null;
      });
    }

    stopPulse = keepFullRefresh();
    const test: Test = { host, stage, manifest, sound, trouble };
    const picture = await photograph(test);
    if (picture) {
      const place = stagePlace(stage, picture);
      state.setting.shownAt = { width: Math.round(place.width), height: Math.round(place.height) };
      trouble.smallMarkers = tooSmallToRead(place, manifest.width);
    }

    state.live = await playRun(test, "live", (share, doing) => progress(0.47 * share, doing));
    state.swapped = await playRun(test, "swapped", (share, doing) => progress(0.47 + 0.47 * share, doing));
    state.judged = true;
    stopWatching();
    state.jumpTest = { jumps: [], footage: null, files: null, windowThread: null, problem: null };
    await jumpAbout(state.jumpTest, test, (share) => progress(0.94 + 0.06 * share, "Extra check: jumping about in the footage"));
  } catch (error) {
    if (!state.judged) trouble.brokeOff = words(error);
  }
  stopWatching();
  stopPulse();
  void sound?.close().catch(() => {});
  void (awake as WakeLockSentinel | null)?.release().catch(() => {});
}

export async function load(host: Host, name: string): Promise<ArrayBuffer> {
  const answer = await fetch(host.materialAddress + name).catch(() => null);
  if (!answer?.ok) throw new Error(`The file ${name} that belongs to the test is missing.`);
  return answer.arrayBuffer();
}

/** How the files were answered since this was last asked, or null when that cannot be known. That is no reason to stop a test. */
const fileAnswers = (host: Host) => host.fileAnswers().catch((): FileAnswer[] | null => null);

/** Starts to watch the thread of the program's window as playing begins. Returns how to stop and get the longest wait, or null when that cannot be known. */
async function watchWindowThread(host: Host): Promise<() => Promise<ThreadWaited | null>> {
  const watching = await host.watchWindowThread().then(() => true, () => false);
  const startedAt = Date.now();
  return async () => {
    const wait = watching ? await host.windowThreadWait().catch(() => null) : null;
    return wait && { longestMs: wait.longestMs, ms: wait.at - startedAt, count: wait.count };
  };
}

/** On a computer without a sound output, such as those that build the app, this is all of the click check that can run. */
async function clickCheckProblem(clip: ArrayBuffer): Promise<string | null> {
  const { clicks, seconds } = await clicksInClip(clip);
  const { problems } = checkClicks(clicks, 0, seconds);
  return problems.length > 0 ? problems.join(" ") : null;
}

/** Reads the manifest, and makes sure that a file missing from the app is not mistaken for a failed test. */
export async function readManifest(host: Host): Promise<Manifest> {
  const manifest: Manifest = JSON.parse(new TextDecoder().decode(await load(host, "manifest.json")));
  if (manifest.fps !== FRAME_RATE) throw new Error(`The test's files run at ${manifest.fps} frames a second, not ${FRAME_RATE}.`);
  const files = ["footage.mp4", "hyperframes.webm", "remotion.webm"].map((name) => host.materialAddress + name);
  const pages = ["hyperframes", "remotion"].map((name) => `${host.graphicAddress}${name}/index.html`);
  for (const address of [...files, ...pages]) {
    const answer = await fetch(address, { headers: { range: "bytes=0-99" } }).catch(() => null);
    if (!answer?.ok) throw new Error(`The file ${address} that belongs to the test is missing.`);
    await answer.arrayBuffer();
  }
  return manifest;
}

/** Waits until the window has kept its size for a second: it may still be opening. */
export async function windowSettled(): Promise<void> {
  let size = "";
  let since = 0;
  await until(
    () => {
      const now = `${window.innerWidth}x${window.innerHeight}`;
      if (now !== size) [size, since] = [now, performance.now()];
      return performance.now() - since > 1000;
    },
    15_000,
    () => "The window did not settle to one size.",
  );
}

/** Makes the whole picture fit above the bar, on whole screen pixels, and never larger than 1080p. */
export function fitStage(stage: HTMLElement, { width, height }: Manifest): void {
  const room = stage.parentElement!.getBoundingClientRect();
  const pixel = 1 / window.devicePixelRatio;
  const scale = Math.min(room.width / width, room.height / height, pixel);
  const shownWidth = Math.floor((width * scale) / pixel) * pixel;
  const finalScale = shownWidth / width;
  const left = Math.floor((room.width - shownWidth) / 2 / pixel) * pixel;
  const top = Math.floor((room.height - height * finalScale) / 2 / pixel) * pixel;
  stage.style.cssText = `width:${width}px;height:${height}px;left:${left}px;top:${top}px;transform:scale(${finalScale})`;
}

const stagePlace = (stage: HTMLElement, picture: Picture): Rect => placeInPicture(picture, windowSize(), stage.getBoundingClientRect());

/** On a quiet page, so that a computer too busy to keep up is not taken for a slow screen. */
export async function measureRefresh(): Promise<number> {
  await wait(300);
  const times: number[] = [];
  const stopAt = performance.now() + 2000;
  while (performance.now() < stopAt) {
    const time = await nextRefresh();
    if (time !== null) times.push(time);
  }
  return refreshRate(times);
}

/**
 * Chrome draws a window that shows two or more videos of the same frame rate only as often as
 * those videos change: here 30 times a second, on any screen. A tiny video of another rate
 * prevents that. Without it the clock would be compared with the layers only once a frame, and a
 * browser's account of when a frame is seen, which is out by up to one refresh, would be out by a
 * whole frame. Returns how to stop.
 */
export function keepFullRefresh(): () => void {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 16;
  const context = canvas.getContext("2d")!;
  let drawn = 0;
  let going = true;
  const draw = () => {
    context.fillStyle = drawn++ % 2 ? "#26282c" : "#17181a";
    context.fillRect(0, 0, 16, 16);
    if (going) requestAnimationFrame(draw);
  };
  draw();
  const video = document.querySelector<HTMLVideoElement>("#pulse")!;
  video.srcObject = canvas.captureStream();
  void video.play().catch(() => {}); // Without it the test still runs, and the report shows the lower rate.
  return () => {
    going = false;
    video.srcObject = null;
  };
}

/** The picture, or null with the reason noted. */
async function photograph({ host, trouble }: Test): Promise<Picture | null> {
  try {
    return await decodePng(await host.capture());
  } catch (error) {
    trouble.noPictures ??= words(error);
    return null;
  }
}

export function makeLayers(kind: RunKind, { host, trouble }: Pick<Test, "host" | "trouble">, onProblem: (problem: string) => void): Layer[] {
  const refreshHz = trouble.refreshHz || 60;
  const graphic = (name: "hyperframes" | "remotion", title: string) =>
    kind === "live"
      ? new LivePage(name, `${host.graphicAddress}${name}/index.html`, title, onProblem)
      : new VideoLayer(name, `${host.materialAddress}${name}.webm`, title, refreshHz);
  return [
    new VideoLayer("footage", `${host.materialAddress}footage.mp4`, "footage", refreshHz),
    graphic("hyperframes", "HyperFrames"),
    graphic("remotion", "Remotion"),
  ];
}

async function playRun(test: Test, kind: RunKind, progress: Progress): Promise<RunResult> {
  const { stage, manifest, trouble } = test;
  const name = RUN_WORDS[kind];
  const result = emptyRun();
  const addProblem = (problem: string) => {
    if (!result.problems.includes(problem) && result.problems.length < 20) result.problems.push(problem);
  };

  const layers = makeLayers(kind, test, addProblem);
  stage.replaceChildren(...layers.map((layer) => layer.element));
  try {
    // Loading, first frames and warm-up are all over before any clock starts.
    progress(0, `Loading ${name}`);
    const prepared = await Promise.allSettled(layers.map((layer) => layer.prepare()));
    for (const layer of prepared) if (layer.status === "rejected") addProblem(words(layer.reason));

    if (prepared.every((layer) => layer.status === "fulfilled")) {
      const share = (from: number, to: number) => (position: number) =>
        progress(from + (to - from) * position, `Playing ${name}`);
      const { measured, problems, lostSound } = await play(test, layers, manifest.frames, share(0.08, 0.72));
      Object.assign(result, measured);
      for (const problem of [...problems, ...problemsIn(measured)]) addProblem(problem);
      if (measured.samples > 0) {
        const { drawnHz, samples, samplesExpected } = measured;
        trouble.drawn.push({ run: kind, drawnHz, samples, samplesExpected });
      }
      // Sound is judged here only. Taking pictures, below, can itself make it skip.
      if (lostSound) trouble.lostSound = true;

      const minute = { ...result, problems: [...result.problems] };
      const checked = Math.min(REPLAY_SECONDS * FRAME_RATE, manifest.frames);
      result.playingChecks = await photographWhilePlaying(test, layers, checked, share(0.72, 0.88));
      // When none can be taken at all, that is the reason, and is noted already.
      const wanted = trouble.noPictures === null ? checked / FRAME_RATE / 2 : 0;
      trouble.pictures.push(...picturesTaken(kind, minute, result.playingChecks, wanted));
      for (const problem of replayProblems(result.playingChecks)) addProblem(problem);
      progress(0.88, `Checking ${name} against the exported video`);
      result.pictureChecks = await photographPaused(test, layers, addProblem);
    }
  } catch (error) {
    if (error instanceof LayerError) addProblem(words(error));
    else trouble.brokeOff ??= words(error);
  }
  stage.replaceChildren();
  return { ...result, pass: runPasses(kind, result) };
}

/** The extra part after the test. Whatever goes wrong in it is only noted, and apart from the test's own trouble. */
async function jumpAbout(result: JumpTest, test: Test, progress: (share: number) => void): Promise<void> {
  const { host, stage, manifest } = test;
  const trouble: Trouble = { ...NO_TROUBLE };
  let threadWait: Awaited<ReturnType<typeof watchWindowThread>> | null = null;
  const stopWatching = watchWindow(trouble);
  try {
    progress(0);
    const layers = makeLayers("live", test, () => {});
    stage.replaceChildren(...layers.map((layer) => layer.element));
    await Promise.all(layers.map((layer) => layer.prepare()));
    await fileAnswers(host); // Those until now belong to the loading.
    threadWait = await watchWindowThread(host);
    await tryJumps(result, layers.find(isVideo)!, layers, manifest.frames, progress);
  } catch (error) {
    result.problem = words(error);
  }
  stopWatching();
  stage.replaceChildren();
  result.files = await fileAnswers(host);
  result.windowThread = (await threadWait?.()) ?? null;
  // Without this the jumps would look slow when nobody was drawing the window.
  if (trouble.hidden || trouble.minimised || trouble.stoppedDrawing) result.problem = "The window was covered or made small, so these times say nothing.";
}

export const isVideo = (layer: Layer): layer is VideoLayer => layer instanceof VideoLayer;

/** Videos that were ready did not begin to play. */
export class NotStarted extends LayerError {
  constructor(
    message: string,
    readonly videos: LayerName[],
  ) {
    super(message);
  }
}

/** Where the clock is, for whoever is not on it. Null until measuring begins. */
interface Reached {
  frame: number | null;
  /** While a picture is being taken: what the layers have reported at each refresh since. */
  reports: Reports[];
}

const reportsOf = (layers: Layer[]) => layers.map((layer) => layer.shown) as Reports;

/**
 * Plays from the first frame up to `frames` with every layer following the clock,
 * and measures on every refresh. Pressing play takes a video a moment, so the
 * sound joins the footage where it then is. Measuring starts once the sound has,
 * every layer moves with it and no video is being corrected: usually less than half a second in.
 * With a `watch`, used only for finding the cause of a freeze, no video is corrected after the
 * footage first stops, and a freeze ends it.
 */
export async function play(test: Test, layers: Layer[], frames: number, progress: (share: number) => void, now: Reached = { frame: null, reports: [] }, watch: FootageWatch | null = null) {
  const { sound, manifest, trouble } = test;
  await Promise.all(layers.map((layer) => layer.show(0)));
  const videos = layers.filter(isVideo);
  await fileAnswers(test.host); // Those until now belong to the loading.
  const threadWait = await watchWindowThread(test.host);
  for (const video of videos) video.beginLog();
  Steering.together(videos.map(({ steering }) => steering));
  await Promise.all(videos.map((video) => video.element.play()));
  const waiting = () => videos.filter((video) => video.shown < SETTLED_AT_FRAME).map(({ name }) => name);
  await until(
    () => waiting().length === 0,
    5000,
    () => "a video did not start playing.",
  ).catch((error) => {
    throw new NotStarted(words(error), waiting());
  });

  const clock = new PlayClock(sound?.read ?? null);
  const startedAt = performance.now();
  const position = videos[0]!.position;
  let from = position;
  if (sound) {
    const reading = sound.read();
    const startAt = sound.nextStart();
    from = position + startAt - audibleTime(reading, startedAt, reportsTime(reading));
    sound.play(startAt, from);
    clock.startAt(startedAt, from, startAt);
  } else {
    clock.startAt(startedAt, position, 0);
  }

  for (const { steering } of videos) steering.begin(startedAt);
  watch?.begin(startedAt);

  const firstFrame = Math.ceil(from * FRAME_RATE);
  const leadIn = new LeadIn();
  let measurement: Measurement | null = null;
  const refreshSeconds = 1 / (trouble.refreshHz || 60);
  let nextProgress = 0;
  while (true) {
    const refreshed = (await nextRefresh()) !== null;
    const at = performance.now();
    const reached = clock.position(at);
    if (reached * FRAME_RATE >= frames) break;
    const frame = frameAt(reached, FRAME_RATE, manifest.frames);
    if (refreshed && frame >= firstFrame) {
      const [footage, hyperframes, remotion] = reportsOf(layers);
      const sample = { at, clock: frame, shown: { footage, hyperframes, remotion } };
      now.reports.push([footage, hyperframes, remotion]);
      if (measurement === null && leadIn.isOver(sample, videos.filter(({ steering }) => !steering.settled).map(({ name }) => name))) {
        measurement = new Measurement(frame, frames);
        for (const { steering } of videos) steering.startCounting();
      }
      measurement?.add(sample);
      if (measurement) now.frame = frame;
    }
    if (watch) {
      if (refreshed) watch.refresh({ now: at, clock: frame, shown: videos[0]!.shown, decoded: videos[0]!.decoded });
      if (watch.stalled) for (const video of videos) video.hold();
      if (watch.frozen || watch.interrupted || trouble.hidden || trouble.minimised || trouble.stoppedDrawing) break;
    }
    // What is asked for now reaches the screen at the next refresh at the earliest.
    const due = frameAt(reached + refreshSeconds, FRAME_RATE, manifest.frames);
    for (const layer of layers) layer.follow(reached, due);
    if (at > nextProgress) {
      nextProgress = at + 500;
      progress((reached * FRAME_RATE) / frames);
    }
  }
  sound?.stop();
  for (const video of videos) video.element.pause();
  const soundDriftMs = sound ? Math.round(clock.driftMs * 10) / 10 : null;
  const problems = layers
    .filter(({ name }) => leadIn.late.includes(name))
    .map(({ title }) => `${title} was not moving with the clock four seconds after it started.`);
  let soundClicks: SoundClicks | null = null;
  if (sound) {
    const { problems: wrong, ...clicks } = checkClicks(sound.clicks.map((at) => clock.clipSecondAt(at)), from, frames / FRAME_RATE);
    soundClicks = clicks;
    problems.push(...wrong);
  }
  const logs = Object.fromEntries(videos.map((video) => [video.name, video.endLog()]));
  const files = await fileAnswers(test.host);
  const windowThread = await threadWait();
  const steering = Object.fromEntries(videos.map((video) => [video.name, video.steering.result()]));
  const measured = (measurement ?? new Measurement(firstFrame, frames)).result();
  const { stillCorrecting, waitedFor } = leadIn;
  const start = { stillCorrecting, leadInMs: Math.round(leadIn.ms), waitedFor };
  return { measured: { ...measured, soundDriftMs, soundClicks, steering, ...start, videos: logs, files, windowThread }, problems, lostSound: clock.lostSound };
}

/** Plays again with a picture about twice a second. Kept apart from the measured run, which pictures could slow. */
async function photographWhilePlaying(test: Test, layers: Layer[], frames: number, progress: (share: number) => void): Promise<PlayingCheck[]> {
  const { host, trouble } = test;
  const pictures: ({ bytes: ArrayBuffer } & Pick<PlayingCheck, "clock" | "reported">)[] = [];
  let playing = true;
  const now: Reached = { frame: null, reports: [] };
  const taking = (async () => {
    while (playing && trouble.noPictures === null) {
      const started = performance.now();
      const asked = now.frame;
      if (asked !== null) {
        try {
          now.reports = [reportsOf(layers)];
          const bytes = await host.capture();
          const answered = now.frame ?? asked;
          // A page reports a frame just after drawing it, so the picture can be one report ahead.
          await nextRefresh();
          const reported = [...now.reports, reportsOf(layers)].filter((reports, index, all) => String(reports) !== String(all[index - 1]));
          if (playing) pictures.push({ bytes, clock: { asked, answered }, reported });
        } catch (error) {
          trouble.noPictures ??= words(error);
        }
      }
      await wait(Math.max(50, PICTURE_EVERY_MS - (performance.now() - started)));
    }
  })();
  try {
    await play(test, layers, frames, progress, now);
  } finally {
    playing = false;
    await taking;
  }

  const checks: PlayingCheck[] = [];
  for (const { bytes, ...when } of pictures) {
    const picture = await decodePng(bytes);
    const markers = readMarkers(picture, stagePlace(test.stage, picture), test.manifest.width, test.manifest.markers);
    checks.push({ markers, spread: spreadOf(markers), ...when });
  }
  return checks;
}

function markersIn({ manifest, trouble }: Test, picture: Picture, place: Rect): Markers {
  const markers = readMarkers(picture, place, manifest.width, manifest.markers);
  if (LAYERS.every((layer) => markers[layer] === null)) trouble.unreadablePictures++;
  return markers;
}

async function photographPaused(test: Test, layers: Layer[], addProblem: (problem: string) => void): Promise<PictureCheck[]> {
  const { host, stage, manifest } = test;
  const checks: PictureCheck[] = [];
  for (const frame of manifest.sampleFrames) {
    const shown = await Promise.allSettled(layers.map((layer) => layer.show(frame)));
    for (const layer of shown) if (layer.status === "rejected") addProblem(words(layer.reason));
    await wait(250);
    const picture = await photograph(test);
    if (!picture) break;
    const place = stagePlace(stage, picture);
    const markers = markersIn(test, picture, place);
    const exported = await decodePng(await load(host, `export-frames/${frame}.png`));
    checks.push({ frame, markers, differentShare: Math.round(differentShare(picture, place, exported) * 1e5) / 1e5 });
  }
  return checks;
}

export function graphicsChip(): string {
  const context = document.createElement("canvas").getContext("webgl");
  const names = context?.getExtension("WEBGL_debug_renderer_info");
  const chip = context && names ? String(context.getParameter(names.UNMASKED_RENDERER_WEBGL)) : "unknown";
  context?.getExtension("WEBGL_lose_context")?.loseContext();
  return chip;
}
