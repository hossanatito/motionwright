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
import { rampsOf } from "../src/schedule.ts";
import { ClipSound, SoundFile } from "../src/sound.ts";
import { makeStage, type PreviewSource, type Stage } from "../src/stage.ts";

/** What the app answers with, by the id of the file or the graphic. */
export interface Answers {
  views: Record<string, Partial<MediaView> | "never" | { error: string }>;
  sounds: Record<string, string | { error: string }>;
  graphics: Record<string, GraphicPreview | { error: string }>;
}

export interface Sample {
  at: number;
  clock: number;
  /** The frame on the screen of each file or page, by its name. */
  shown: Record<string, number>;
}

/** Which frame came on the screen, and when. */
const coming = new Map<string, { frame: number; at: number }[]>();
const nameOfUrl = (url: string) => new URL(url, location.href).pathname.slice(1);
const note = (name: string, frame: number, at: number) => {
  const frames = coming.get(name) ?? [];
  coming.set(name, [...frames.slice(-20), { frame, at }]);
};

// Every video is watched beside what the stage itself does with it.
const videos = new Set<HTMLVideoElement>();
const { createElement } = Document.prototype;
let framesPerSecond = 30;
Document.prototype.createElement = function (this: Document, ...args: [string]) {
  const element = createElement.apply(this, args);
  if (element instanceof HTMLVideoElement) {
    videos.add(element);
    const onFrame = (_: number, { mediaTime, expectedDisplayTime }: VideoFrameCallbackMetadata) => {
      if (element.src) {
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
  if (frame && data?.type === "shown") note(nameOfUrl(frame.src), data.frame, performance.now());
});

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
    return orError(answers.graphics[graphicId] ?? { error: "There is no such graphic." });
  },
  onGraphicRendered: listen("rendered"),
  onGraphicFailed: listen("failed"),
  onMediaViewChanged: listen("viewChanged"),
};

export const api = {
  events,
  asked,
  videos,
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
    stage.setProject(state);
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
      if (!src || getComputedStyle(element).visibility === "hidden") continue;
      const name = nameOfUrl(src);
      const frame = coming.get(name)?.findLast(({ at }) => at <= now)?.frame;
      shown[name] = frame ?? -1;
    }
    return shown;
  },
  /** The words on the stage. */
  words: () => [...document.querySelectorAll("#stage p")].map((line) => line.textContent),
  /** Plays for so long, and samples at every refresh. */
  async watch(ms: number): Promise<Sample[]> {
    const samples: Sample[] = [];
    const until = performance.now() + ms;
    while (performance.now() < until && stage.playing) {
      await new Promise(requestAnimationFrame);
      samples.push({ at: performance.now(), clock: stage.frame, shown: api.shown() });
    }
    return samples;
  },
  /**
   * What a clip sounds like, computed without a sound output. Like the real thing it is seen to
   * four times a second.
   */
  async sound(url: string, clip: Clip, track: Clip[], from: number, seconds: number) {
    const context = new OfflineAudioContext(2, seconds * 48_000, 48_000);
    const sound = new ClipSound(context, Promise.resolve(new SoundFile(url)), clip, {
      framesPerSecond: 30,
      ramps: rampsOf(clip, track),
      onProblem: () => events.push({ event: "sound", payload: "failed", at: 0 }),
    });
    sound.prepare(from);
    await new Promise((done) => setTimeout(done, 300));
    // The second `from` is heard after an eighth of a second.
    sound.play(0.125 - from, from);
    for (let at = 0.25; at < seconds; at += 0.25) {
      void context.suspend(at).then(async () => {
        sound.tick();
        // Fetching takes no time here, while this clock stands.
        await new Promise((done) => setTimeout(done, 5));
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
