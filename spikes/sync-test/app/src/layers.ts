// The three things on the stage. Each can be asked to show one frame and wait for
// it, or to follow the clock while playing, and says which frame it last confirmed.

import { FRAME_RATE } from "./clock.ts";
import { FramesOnScreen, type LayerName } from "./measure.ts";
import { Steering } from "./steer.ts";
import { type VideoAccount, VideoLog } from "./video-log.ts";

const LOAD_LIMIT_MS = 30_000;
const SHOW_LIMIT_MS = 5_000;

export interface Layer {
  readonly name: LayerName;
  /** Its name for people. */
  readonly title: string;
  readonly element: HTMLElement;
  /** The frame it says is showing now; -1 before the first. */
  readonly shown: number;
  /** Loaded, its code and decoder warmed up, and showing the first frame. */
  prepare(): Promise<void>;
  /** Shows one frame and waits until the layer says it is showing. */
  show(frame: number): Promise<void>;
  /** Called on every refresh: the clock's position now, and the frame due at the next refresh. */
  follow(position: number, due: number): void;
}

/** A layer could not do its part, which is a result of the test and not a fault in it. */
export class LayerError extends Error {}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until something is so, and gives up with a `LayerError`. */
export async function until(done: () => boolean, limitMs: number, otherwise: () => string): Promise<void> {
  const giveUpAt = performance.now() + limitMs;
  while (!done()) {
    if (performance.now() > giveUpAt) throw new LayerError(otherwise());
    await wait(4);
  }
}

/** A graphic's own page, in a frame that may run scripts and nothing else. */
export class LivePage implements Layer {
  readonly element = document.createElement("iframe");
  shown = -1;
  #asked = -1;
  #length = 0;
  #problem: string | null = null;

  constructor(
    readonly name: LayerName,
    address: string,
    readonly title: string,
    onProblem: (problem: string) => void,
  ) {
    this.element.setAttribute("sandbox", "allow-scripts");
    this.element.src = address;
    window.addEventListener("message", ({ source, data }) => {
      if (source === null || source !== this.element.contentWindow || data?.mw !== 1) return;
      if (data.type === "ready") this.#length = data.length;
      if (data.type === "shown") this.shown = data.frame;
      if (data.type === "problem") {
        this.#problem = String(data.message);
        onProblem(`the ${title} page reported: ${this.#problem}`);
      }
    });
  }

  async prepare(): Promise<void> {
    await until(
      () => this.#length > 0 || this.#problem !== null,
      LOAD_LIMIT_MS,
      () => `the ${this.title} page did not start.`,
    );
    if (this.#problem !== null) throw new LayerError(`the ${this.title} page did not start.`);
    // Three seconds of frames, one by one, so that nothing is run for the first time while measuring.
    for (let frame = 0; frame < Math.min(90, this.#length); frame++) await this.show(frame);
    await this.show(this.#length - 1);
    await this.show(0);
  }

  async show(frame: number): Promise<void> {
    this.#ask(frame);
    await until(
      () => this.shown === frame,
      SHOW_LIMIT_MS,
      () => `the ${this.title} page did not show frame ${frame}; it says it shows ${this.shown}.`,
    );
  }

  follow(_position: number, due: number): void {
    if (due !== this.#asked) this.#ask(due);
  }

  #ask(frame: number): void {
    this.#asked = frame;
    this.element.contentWindow?.postMessage({ mw: 1, type: "show", frame }, "*");
  }
}

/** Footage, or a graphic's rendered version. */
export class VideoLayer implements Layer {
  readonly element = document.createElement("video");
  readonly steering: Steering;
  readonly #frames = new FramesOnScreen();
  readonly #log = new VideoLog();
  /** Told of every picture that comes, and how many ms its decoding took, when the browser says. */
  onPicture: ((ms: number | undefined) => void) | null = null;
  #held = false;
  /** The clock when it last asked the video to follow. */
  #clock: { position: number; at: number } | null = null;

  constructor(
    readonly name: LayerName,
    address: string,
    readonly title: string,
    refreshHz: number,
  ) {
    this.steering = new Steering(refreshHz);
    const video = this.element;
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.disablePictureInPicture = true;
    video.src = address;
    const onFrame = (_now: number, { mediaTime, expectedDisplayTime, processingDuration }: VideoFrameCallbackMetadata) => {
      const frame = Math.round(mediaTime * FRAME_RATE);
      this.#frames.announce(frame, expectedDisplayTime);
      this.steering.announce(frame, expectedDisplayTime);
      this.onPicture?.(processingDuration === undefined ? undefined : processingDuration * 1000);
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
    for (const what of ["waiting", "stalled", "playing", "seeking", "seeked"]) video.addEventListener(what, () => this.note(what));
  }

  /** Notes what happens to the video from now on. */
  beginLog(): void {
    this.#clock = null;
    this.#log.begin(performance.now(), this.#counts());
  }

  endLog(): VideoAccount {
    return this.#log.result(this.#counts());
  }

  note(what: string): void {
    const now = performance.now();
    const { currentTime, readyState, buffered } = this.element;
    const part = [...Array(buffered.length).keys()].find((index) => buffered.start(index) <= currentTime && currentTime <= buffered.end(index));
    this.#log.add(now, this.#clock && Math.floor((this.#clock.position + (now - this.#clock.at) / 1000) * FRAME_RATE), what, {
      currentTime,
      shown: this.shown,
      ready: readyState,
      buffered: part === undefined ? null : [buffered.start(part), buffered.end(part)],
      ...this.#counts(),
    });
  }

  /** Call it on every refresh while the video should be playing. */
  noteIfStill(): void {
    if (this.#log.standsStill(performance.now(), this.shown)) this.note("stands still");
  }

  #counts() {
    const { totalVideoFrames, droppedVideoFrames } = this.element.getVideoPlaybackQuality();
    return { decoded: totalVideoFrames, dropped: droppedVideoFrames };
  }

  /** How many pictures were decoded since the video was made. */
  get decoded(): number {
    return this.#counts().decoded;
  }

  /** From now on the video plays as it is, whatever the clock says. */
  hold(): void {
    if (this.#held) return;
    this.#held = true;
    this.note("left alone from here on");
    if (this.element.playbackRate !== 1) this.element.playbackRate = 1;
  }

  get shown(): number {
    return this.#frames.at(performance.now());
  }

  /** Where the video is, in seconds. */
  get position(): number {
    return this.element.currentTime;
  }

  async prepare(): Promise<void> {
    const video = this.element;
    await until(
      () => video.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA || video.error !== null,
      LOAD_LIMIT_MS,
      () => `the ${this.title} video did not load.`,
    );
    if (video.error) throw new LayerError(`the ${this.title} video could not be played: ${video.error.message || `error ${video.error.code}`}`);
    // Moving about first proves that seeking works, and that the server sends any part it is asked for.
    await this.show(Math.floor(video.duration * FRAME_RATE) - 1);
    await this.show(0);
    await video.play();
    await until(
      () => this.shown >= FRAME_RATE,
      LOAD_LIMIT_MS,
      () => `the ${this.title} video did not play.`,
    );
    video.pause();
    await this.show(0);
  }

  async show(frame: number): Promise<void> {
    const video = this.element;
    video.pause();
    video.playbackRate = 1;
    // The middle of the frame, so that rounding in the file cannot pick its neighbour.
    video.currentTime = (frame + 0.5) / FRAME_RATE;
    await until(
      () => this.shown === frame && !video.seeking,
      SHOW_LIMIT_MS,
      () => `the ${this.title} video did not show frame ${frame}; it says it shows ${this.shown}.`,
    );
  }

  follow(position: number, _due: number): void {
    const video = this.element;
    const now = performance.now();
    this.#clock = { position, at: now };
    this.noteIfStill();
    if (this.#held || video.seeking || video.ended) return;
    const next = this.steering.decide({ now, position, currentTime: video.currentTime, rate: video.playbackRate });
    if (next === "seek") {
      video.onseeked = () => {
        this.steering.sought(performance.now());
        video.onseeked = null;
      };
      const to = this.steering.target(position, video.duration);
      this.note(`jump asked, to ${to.toFixed(2)}, ${this.steering.jumpedBecause}`);
      video.playbackRate = 1;
      video.currentTime = to;
    } else if (next !== video.playbackRate) {
      if (Math.abs(next - 1) > 0.1) this.note(`speed ${next}`);
      video.playbackRate = next;
    }
  }
}
