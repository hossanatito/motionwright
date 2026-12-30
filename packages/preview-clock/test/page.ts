// Runs in the browser. It holds a stage over an app that is acted out, and watches from outside
// which frame of every video and every graphic's page is on the screen.
import type {
  Clip,
  Graphic,
  GraphicPreview,
  MediaItem,
  MediaView,
  ProjectState,
  Track,
} from "../../../apps/desktop/src/real-app.ts";
import { GraphicPage } from "../src/page.ts";
import { rampsOf } from "../src/schedule.ts";
import { ClipSound, SoundFile } from "../src/sound.ts";
import { makeStage, type PreviewSource, type Stage } from "../src/stage.ts";

/** What the app answers with, by the id of the file or the graphic. */
export interface Answers {
  views: Record<string, Partial<MediaView> | "never" | { error: string }>;
  sounds: Record<string, string | { error: string }>;
  graphics: Record<string, GraphicPreview | { error: string }>;
}

/** What the user sees of the footage: its own strip, read from the video or what covers it. */
export interface Look {
  at: number;
  clock: number;
  /** Nothing if there is no picture. */
  seen: number | null;
  /** How many videos the stage has made by then. */
  made: number;
}

export interface Sample {
  at: number;
  clock: number;
  /** The frame on the screen of each file or page, by its name. */
  shown: Record<string, number>;
  /** The second of the sound output that is heard. */
  heard: number;
}

/** Which frame came on the screen, and when. */
const coming = new Map<string, { frame: number; at: number }[]>();
const nameOfUrl = (url: string) => new URL(url, location.href).pathname.slice(1);
const note = (name: string, frame: number, at: number) => {
  const frames = coming.get(name) ?? [];
  coming.set(name, [...frames.slice(-20), { frame, at }]);
};

/** What happened last to each video and each graphic's page, for a test that has to say why it failed. */
const past = new WeakMap<object, { what: string; at: number }[]>();
const remember = (one: object, what: string) => {
  past.set(one, [...(past.get(one) ?? []).slice(-11), { what, at: performance.now() }]);
};
const pastOf = (one: object, now: number) =>
  (past.get(one) ?? []).map(({ what, at }) => `${what} ${Math.round(now - at)} ms ago`);
const pages = new Set<GraphicPage>();
const { show } = GraphicPage.prototype;
GraphicPage.prototype.show = function (frame, now) {
  pages.add(this);
  const { lastWanted } = this as { lastWanted?: number };
  if (lastWanted !== frame) remember(this, `wanted ${frame}`);
  Object.assign(this, { lastWanted: frame });
  show.call(this, frame, now);
};

// Every video is watched beside what the stage itself does with it.
const videos = new Set<HTMLVideoElement>();
const { createElement } = Document.prototype;
let framesPerSecond = 30;
const inFrames = (second: number) => Math.round(second * framesPerSecond * 100) / 100;
Document.prototype.createElement = function (this: Document, ...args: [string]) {
  const element = createElement.apply(this, args);
  if (element instanceof HTMLVideoElement) {
    videos.add(element);
    // The tests read its pictures, and it is of another site.
    element.crossOrigin = "anonymous";
    for (const event of ["loadedmetadata", "seeking", "seeked", "play", "pause", "error"]) {
      element.addEventListener(event, () => {
        remember(element, `${event} at ${inFrames(element.currentTime)}`);
      });
    }
    element.addEventListener("loadstart", () => {
      if (element.src) named.push(nameOfUrl(element.src));
    });
    const onFrame = (_: number, { mediaTime, expectedDisplayTime }: VideoFrameCallbackMetadata) => {
      if (element.src) {
        remember(element, `told ${inFrames(mediaTime)}`);
        note(nameOfUrl(element.src), Math.round(mediaTime * framesPerSecond), expectedDisplayTime);
      }
      element.requestVideoFrameCallback(onFrame);
    };
    element.requestVideoFrameCallback(onFrame);
  }
  return element;
} as typeof Document.prototype.createElement;
addEventListener("message", ({ source, data }) => {
  const frame = [...document.querySelectorAll("iframe")].find(
    (one) => one.contentWindow === source,
  );
  if (!frame) return;
  // Only the tests' own pages say `heard`.
  const what = data?.heard === undefined ? data?.type : "heard";
  remember(frame, `${what} ${data?.heard ?? data?.frame ?? ""}`.trim());
  if (data?.type === "shown") note(nameOfUrl(frame.src), data.frame, performance.now());
});

// A video whose decoder has starved: it takes every order, and nothing moves.
const held = new Map<HTMLVideoElement, number>();
let areAllHeld = false;
const { play, pause } = HTMLMediaElement.prototype;
HTMLMediaElement.prototype.play = function (this: HTMLVideoElement) {
  // The one that keeps the window drawn has no address.
  const isHeld = this.src !== "" && (areAllHeld || held.has(this));
  return isHeld ? Promise.resolve() : play.call(this);
};
/**
 * Chrome does this now and then when a video is paused, and sent to a place, while its next frame is on its
 * way: that one stays on the screen, though the video says that it has gone where it was sent.
 */
const missing = new Map<HTMLVideoElement, number>();
const time = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime");
if (!time) throw new Error("A video has no time.");
Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
  ...time,
  set(this: HTMLVideoElement, second: number) {
    const count = missing.get(this) ?? 0;
    missing.set(this, count - 1);
    time.set?.call(this, count > 0 ? second + 1 / framesPerSecond : second);
  },
});
/** The names of all files that a video was made for. */
const named: string[] = [];

const handed = { started: 0, stopped: 0 };
const { stop } = AudioScheduledSourceNode.prototype;
AudioScheduledSourceNode.prototype.stop = function (...args) {
  handed.stopped++;
  return stop.apply(this, args);
};
const startBuffer = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function (...args) {
  handed.started++;
  return startBuffer.apply(this, args);
};

/** Where the strip is in a picture, and how many squares it has. */
interface Strip {
  x: number;
  y: number;
  square: number;
  width: number;
}
const reader = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
function readStrip(picture: HTMLVideoElement | HTMLCanvasElement, strip: Strip): number | null {
  if (!reader) return null;
  const { x, y, square, width } = strip;
  reader.canvas.width = width;
  reader.drawImage(picture, -x, -y - square / 2);
  const { data } = reader.getImageData(0, 0, width, 1);
  const bits = Array.from({ length: width / square }, (_, index) =>
    (data[Math.round((index + 0.5) * square) * 4] ?? 0) > 128 ? 1 : 0,
  );
  if (bits[0] !== 1 || bits.at(-1) !== 0) return null;
  return bits.slice(1, -1).reduce<number>((frame, bit) => frame * 2 + bit, 0);
}

/** The sound outputs that the stage has opened. */
const outputs: AudioContext[] = [];
const { resume } = AudioContext.prototype;
let isOutputStuck = false;
globalThis.AudioContext = class extends AudioContext {
  constructor(options?: AudioContextOptions) {
    super(options);
    outputs.push(this);
  }
  override resume(): Promise<void> {
    return isOutputStuck ? new Promise(() => {}) : resume.call(this);
  }
};
/** All that has been connected to a sound output, for the recording. */
const heardNodes = new Set<AudioNode>();
let recorder: AudioWorkletNode | undefined;
const connect = AudioNode.prototype.connect as (this: AudioNode, to: AudioNode) => AudioNode;
AudioNode.prototype.connect = function (this: AudioNode, ...args: [AudioNode]) {
  if (args[0] === outputs.at(-1)?.destination) {
    heardNodes.add(this);
    if (recorder) connect.call(this, recorder);
  }
  return connect.apply(this, args);
} as unknown as typeof AudioNode.prototype.connect;
/**
 * It sends a fifth of a second at a time, so that it takes next to nothing from what is measured.
 * It counts the blocks itself: on a busy computer Chrome now and then gives one the number of an
 * older block, though they all come, and in the right order.
 */
const RECORDED_AT_ONCE = 9600;
const RECORDER = `registerProcessor("recorder", class extends AudioWorkletProcessor {
  process([[left]]) {
    this.next ??= currentFrame;
    this.block ??= { frame: this.next, left: new Float32Array(${RECORDED_AT_ONCE}) };
    const at = this.next - this.block.frame;
    this.next += 128;
    if (left) this.block.left.set(left, at);
    if (at + 128 < ${RECORDED_AT_ONCE}) return true;
    this.port.postMessage(this.block, [this.block.left.buffer]);
    this.block = undefined;
    return true;
  }
});`;
/** What went to the output, and the time of its first sample there, in samples. */
let recorded: { frame: number; left: Float32Array }[] = [];

let stage: Stage;
let answers: Answers;
const events: { event: string; payload: unknown; at: number }[] = [];
const asked: string[] = [];
const senders: Record<string, (payload: never) => void> = {};
const listen = (event: string) => async (listener: (payload: never) => void) => {
  senders[event] = listener;
  return () => delete senders[event];
};
const orError = <Answer>(answer: Answer | { error: string }): Answer => {
  const { error } = answer as { error?: string };
  if (error !== undefined) throw new Error(error);
  return answer as Answer;
};

const app: PreviewSource = {
  async mediaView(mediaId) {
    asked.push(`view ${mediaId}`);
    if (api.lateMs.view > 0) await api.watchFor(api.lateMs.view);
    const view = answers.views[mediaId];
    if (view === "never") return new Promise(() => {});
    const empty = {
      preparing: false,
      videoUrl: null,
      pictureUrl: null,
      strip: null,
      peaksUrl: null,
    };
    return { ...empty, ...orError(view ?? { error: "There is no such file." }) } as MediaView;
  },
  async soundUrl(mediaId, speedPercent) {
    asked.push(`sound ${mediaId} ${speedPercent}`);
    return orError(answers.sounds[mediaId] ?? { error: "This file has no sound." });
  },
  async prepareGraphic(graphicId) {
    asked.push(`graphic ${graphicId}`);
    api.beforeAnswer?.();
    if (api.lateMs.graphic > 0) await api.watchFor(api.lateMs.graphic);
    return orError(answers.graphics[graphicId] ?? { error: "There is no such graphic." });
  },
  onGraphicRendered: listen("rendered"),
  onGraphicFailed: listen("failed"),
  onMediaViewChanged: listen("viewChanged"),
};

export const api = {
  events,
  asked,
  /** So long the app takes to answer where a file or a graphic is. */
  lateMs: { view: 0, graphic: 0 },
  /** Called while the stage waits for what `prepareGraphic` answers. */
  beforeAnswer: undefined as (() => void) | undefined,
  open(state: ProjectState, first: Answers, options: { liveGraphics: boolean }) {
    answers = first;
    framesPerSecond = state.project.frameRate.num / state.project.frameRate.den;
    const element = document.querySelector<HTMLElement>("#stage");
    if (!element) throw new Error("There is no stage.");
    stage = makeStage(element, app, options);
    for (const event of ["frame", "playing", "problem"] as const) {
      stage.on(event, (payload) => {
        if (event !== "frame") events.push({ event, payload, at: performance.now() });
      });
    }
    api.set(state);
  },
  state: undefined as unknown as ProjectState,
  set(state: ProjectState) {
    api.state = state;
    stage.setProject(state);
  },
  get answers() {
    return answers;
  },
  get stage() {
    return stage;
  },
  answer(changed: Partial<Answers>) {
    answers = { ...answers, ...changed };
  },
  send(event: string, payload: unknown) {
    senders[event]?.(payload as never);
  },
  /** The frame of each file and page that is on the screen, and visible. */
  shown(): Record<string, number> {
    const now = performance.now();
    const shown: Record<string, number> = {};
    for (const element of document.querySelectorAll("#stage video, #stage iframe")) {
      const { src } = element as HTMLVideoElement;
      // What is around it can hide it too.
      const isSeen = element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (!src || !isSeen) continue;
      const name = nameOfUrl(src);
      const frame = coming.get(name)?.findLast(({ at }) => at <= now)?.frame;
      shown[name] = frame ?? -1;
    }
    return shown;
  },
  /** All that can be known from outside of why the stage does not show what it should. */
  async report() {
    const asked = performance.now();
    const refresh = new Promise<string>((done) => {
      requestAnimationFrame(() => done(`after ${Math.round(performance.now() - asked)} ms`));
      setTimeout(() => done("none in 2 s"), 2000);
    });
    const isSeen = (one: Element) =>
      one.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const now = performance.now();
    const all = <One extends Element>(selector: string) => [
      ...document.querySelectorAll<One>(`#stage ${selector}`),
    ];
    return {
      ...{ clock: stage?.frame, isPlaying: stage?.playing, shown: api.shown(), words: api.words() },
      problems: events.filter(({ event }) => event === "problem").map(({ payload }) => payload),
      window: `${document.visibilityState}, opened ${Math.round(now)} ms ago`,
      videos: all<HTMLVideoElement>("video[src]").map((video) => ({
        ...{ name: nameOfUrl(video.src), isSeen: isSeen(video), at: inFrames(video.currentTime) },
        ...{ seeking: video.seeking, readyState: video.readyState, paused: video.paused },
        ...{ networkState: video.networkState, error: video.error?.code },
        past: pastOf(video, now),
      })),
      copies: all("canvas").map(isSeen),
      frames: all<HTMLIFrameElement>("iframe").map((frame) => ({
        ...{ name: nameOfUrl(frame.src), isSeen: isSeen(frame), past: pastOf(frame, now) },
      })),
      pages: [...pages]
        .filter(({ element }) => element.isConnected)
        .map((page) => ({
          ...{ name: nameOfUrl(page.url), isRunning: page.isRunning, isShown: page.isShown },
          ...{ problem: page.problem, past: pastOf(page, now) },
        })),
      nextRefresh: await refresh,
    };
  },
  /** Looks at the footage on every refresh until something is so, or the project stands still. */
  async lookAt(name: string, strip: Strip, until: (look: Look) => boolean): Promise<Look[]> {
    const looks: Look[] = [];
    while (stage.playing) {
      await new Promise(requestAnimationFrame);
      const pictures = [
        ...document.querySelectorAll<HTMLVideoElement>("#stage video[src], #stage canvas"),
      ];
      const top = pictures.findLast((one) => getComputedStyle(one).visibility !== "hidden");
      const seen = top ? readStrip(top, strip) : null;
      const look = { at: performance.now(), clock: stage.frame, seen, made: api.videosOf(name) };
      looks.push(look);
      if (until(look)) break;
    }
    return looks;
  },
  /** Holds up the page of a graphic for so long, by its host. Loaded again, it knows nothing of that. */
  holdUp(name: string, ms: number) {
    const frames = [...document.querySelectorAll<HTMLIFrameElement>("#stage iframe")];
    const frame = frames.find(({ src }) => new URL(src).hostname.startsWith(`${name}.`));
    if (!frame) throw new Error("There is no such page.");
    frame.contentWindow?.postMessage({ nap: ms }, "*");
  },
  /**
   * From now on: how often a graphic could be seen before its page had drawn what it was asked for, and for
   * how long its place was empty before there was a note.
   */
  watchComing() {
    const drawn = new Set<unknown>();
    addEventListener("message", ({ source, data }) => {
      if (data?.type === "shown") drawn.add(source);
    });
    const seen = { early: 0, looks: 0, emptyBeforeNote: [] as number[] };
    let emptySince: number | undefined;
    const old = new Set([...document.querySelectorAll("#stage iframe")]);
    const look = () => {
      const frames = [...document.querySelectorAll<HTMLIFrameElement>("#stage iframe")];
      emptySince = frames.some((one) => old.has(one))
        ? undefined
        : (emptySince ?? performance.now());
      for (const frame of frames) {
        if (old.has(frame) || drawn.has(frame.contentWindow)) continue;
        seen.looks++;
        if (frame.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
          seen.early++;
      }
    };
    new MutationObserver(look).observe(document, { childList: true, subtree: true });
    new MutationObserver(() => {
      look();
      if (!api.words().includes("Getting this graphic ready.")) return;
      seen.emptyBeforeNote.push(emptySince === undefined ? 0 : performance.now() - emptySince);
    }).observe(document, { childList: true, subtree: true });
    const again = () => {
      look();
      requestAnimationFrame(again);
    };
    again();
    return Object.assign(window, { seen }) && undefined;
  },
  /** Judges the pages as if it were so much later. */
  checkLater(ms: number) {
    for (const page of pages) if (page.element.isConnected) page.check(performance.now() + ms);
  },
  /** The words on the stage. */
  words: () => [...document.querySelectorAll("#stage p")].map((line) => line.textContent),
  /** Plays for so long, and samples at every refresh. */
  async watch(ms: number): Promise<Sample[]> {
    const samples: Sample[] = [];
    const until = performance.now() + ms;
    while (performance.now() < until && stage.playing) {
      await new Promise(requestAnimationFrame);
      const at = performance.now();
      const { contextTime = 0, performanceTime = 0 } = outputs.at(-1)?.getOutputTimestamp() ?? {};
      const heard = contextTime + (at - performanceTime) / 1000;
      samples.push({ at, clock: stage.frame, shown: api.shown(), heard });
    }
    return samples;
  },
  /** Plays until this many different frames of a file have been on the screen. */
  async watchFrames(name: string, count: number): Promise<number> {
    const seen = new Set<number>();
    while (seen.size < count && stage.playing) {
      await new Promise(requestAnimationFrame);
      const frame = api.shown()[name];
      if (frame !== undefined) seen.add(frame);
    }
    return seen.size;
  },
  watchFor: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
  /** What was handed to the sound output so far, and what was taken back before its time. */
  sound: () => ({ ...handed }),
  /** Keeps the newest video of this name from moving, whatever the stage does with it. */
  hold(name: string, ms: number) {
    const video = [...videos].findLast(({ src }) => src && nameOfUrl(src) === name);
    if (!video) throw new Error("There is no such video.");
    held.set(video, performance.now() + ms);
    pause.call(video);
    if (Number.isFinite(ms)) {
      setTimeout(() => {
        held.delete(video);
        if (stage.playing) void play.call(video);
      }, ms);
    }
  },
  /** The next so many times that this video is sent to a frame, the one after that comes. */
  missFrames(name: string, count: number) {
    for (const video of videos)
      if (video.src && nameOfUrl(video.src) === name) missing.set(video, count);
  },
  holdAll() {
    areAllHeld = true;
    for (const video of videos) pause.call(video);
  },
  letGo() {
    areAllHeld = false;
  },
  /** What the sound output says of itself, or nothing if there is none. */
  output: () => outputs.at(-1)?.state,
  /** The sound output stops, and will not start again until it is let go. */
  async stopOutput() {
    isOutputStuck = true;
    await outputs.at(-1)?.suspend();
  },
  /** From now on the left channel of the output is recorded. */
  async record() {
    while (!outputs.at(-1)) await new Promise(requestAnimationFrame);
    const output = outputs.at(-1) as AudioContext;
    const code = URL.createObjectURL(new Blob([RECORDER], { type: "text/javascript" }));
    await output.audioWorklet.addModule(code);
    recorder = new AudioWorkletNode(output, "recorder", { numberOfOutputs: 0 });
    recorder.port.onmessage = ({ data }) => recorded.push(data);
    for (const node of heardNodes) connect.call(node, recorder);
  },
  /**
   * Compares the recording with a file that should be heard from this sample on, and begins a new
   * one. `begin` is the sample of the output where the sound began, `shift` is how many samples
   * the sound came too late or too early into the file, `exact`
   * how many are the file's own without a gap or a jump, and `rest` how many there are after them.
   */
  compareRecording(file: Float32Array, from: number) {
    const all = recorded;
    recorded = [];
    const first = all[0]?.frame ?? 0;
    const at = (n: number) => {
      const place = n - first;
      const block = all[Math.floor(place / RECORDED_AT_ONCE)];
      return block?.left[place % RECORDED_AT_ONCE] ?? 0;
    };
    const start = all.find(({ left }) => left.some((value) => value !== 0));
    const end = all.findLast(({ left }) => left.some((value) => value !== 0));
    if (!start || !end) return { begin: Number.NaN, shift: Number.NaN, exact: 0, rest: 0 };
    const begin = start.frame + start.left.findIndex((value) => value !== 0);
    // It starts softly for five milliseconds.
    const soft = 300;
    const isFile = (n: number, shift: number) =>
      Math.abs(at(begin + n) - (file[from + n + shift] ?? 0)) < 1e-6;
    const shifts = Array.from({ length: 96_001 }, (_, index) => index - 48_000);
    const shift = shifts.find((shift) => [0, 1, 2, 3, 4, 5].every((n) => isFile(soft + n, shift)));
    if (shift === undefined) return { begin, shift: Number.NaN, exact: 0, rest: 0 };
    let exact = soft;
    const last = end.frame + end.left.findLastIndex((value) => value !== 0);
    while (begin + exact <= last && isFile(exact, shift)) exact++;
    return { begin, shift, exact, rest: last + 1 - begin - exact };
  },
  letOutputGo() {
    isOutputStuck = false;
  },
  /** All files that a video was made for, in that order. */
  named,
  videosOf: (name: string) => named.filter((one) => one === name).length,
  /**
   * What a clip sounds like, computed without a sound output. Like the real thing it is seen to
   * four times a second.
   */
  async render(url: string, clip: Clip, track: readonly Clip[], from: number, seconds: number) {
    const context = new OfflineAudioContext(2, seconds * 48_000, 48_000);
    const sound = new ClipSound(context, Promise.resolve(new SoundFile(url)), clip, {
      framesPerSecond: 30,
      ramps: rampsOf(clip, track),
      onChange: () => {},
    });
    /** Waits for the sound of so many seconds, as nothing could be heard of it later. */
    const hasCome = async (from: number, seconds: number) => {
      for (let at = from; at < from + seconds; at += 0.5) {
        while (sound.isMissing(at)) await new Promise((done) => setTimeout(done, 1));
      }
    };
    sound.prepare(from);
    await hasCome(from, 2);
    // The second `from` is heard after an eighth of a second.
    sound.play(0.125 - from, from);
    for (let at = 0.25; at < seconds; at += 0.25) {
      void context.suspend(at).then(async () => {
        sound.tick();
        // Fetching takes no time here, while this clock stands. It is ten seconds ahead.
        await hasCome(from + at, 10);
        await context.resume();
      });
    }
    const heard = await context.startRendering();
    return [heard.getChannelData(0), heard.getChannelData(1)] as const;
  },
  /** The samples of a WAV file as they are. */
  async samples(url: string): Promise<Float32Array> {
    const bytes = await (await fetch(url)).arrayBuffer();
    const view = new DataView(bytes, 44);
    return Float32Array.from(
      { length: view.byteLength / 4 },
      (_, n) => view.getInt16(n * 4, true) / 32768,
    );
  },
};

export type Api = typeof api;
export type { Clip, Graphic, MediaItem, ProjectState, Track };

(globalThis as unknown as { preview: Api }).preview = api;
