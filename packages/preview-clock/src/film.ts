// One video on the stage: footage, or a graphic that has been rendered. While the project stands
// still it shows exactly the frame it is asked for. While the project plays it follows the clock,
// and it gets itself going again when it stops.
import type { Clip, Fit } from "../../../apps/desktop/src/real-app.ts";
import type { RefreshRate } from "./refresh.ts";
import { sourceFrame } from "./schedule.ts";
import { Rescue, Steering } from "./steering.ts";
import { Tries } from "./tries.ts";

/** What a browser can play. */
const [SLOWEST, FASTEST] = [0.0625, 16];

const NEAR_ENOUGH_SECONDS = 0.1;
/** A new video that never comes to where the clock is counts as one that keeps stopping. */
const HIDDEN_LIMIT_MS = 8000;
/** By then the browser has told which frame came after a seek, times how slow the computer is. */
const TOLD_MS = 100;
/**
 * Where in a frame the video is sent, first and when a later one came. A seek to where it already claims
 * to be does not help.
 */
const PLACES = [0.5, 0.6, 0.7, 0.8] as const;
/** Some files store their times rounded to a millisecond. */
const ROUNDING_SECONDS = 0.001;
/** Where nothing of the clip has been seen yet, a picture may be so far from the clock. */
const NEAREST_SECONDS = 0.25;

export interface FilmOptions {
  url: string;
  framesPerSecond: number;
  fit: Fit;
  /** How many frames the source has. After them the last one is held. */
  sourceLength: number;
  refresh: RefreshRate;
  /** The videos that play at the same time, which are kept close to each other. */
  group: Set<Steering>;
  /** Something is ready, or has gone wrong or right again. */
  onChange(): void;
}

/**
 * What is seen while the right picture is not there yet:
 *
 * 1. The last picture that was seen stays until a right one takes its place. While the project plays,
 *    that is one within a frame of the clock. While it stands still, it is one that was asked for,
 *    though the user may have dragged the playhead on since.
 * 2. If nothing has been seen, the nearest there is comes at once, up to a quarter of a second off. So
 *    the place is empty only while there is nothing of the clip.
 * 3. A picture from before the last one never comes back. So one is taken (`#left`) each time the video
 *    leaves a frame that was seen. That is a copy. Without a graphics card it takes 15 ms at 1080p.
 *
 * A new video starts with the first frame of its file. That is seen only if it is one of these.
 */
export class Film {
  readonly element = document.createElement("div");
  readonly #options: FilmOptions;
  #video: HTMLVideoElement;
  #steering: Steering;
  readonly #rescue = new Rescue();
  /** For a file that the browser could not read. It may be there a moment later. */
  readonly #tries = new Tries();
  #hasFailed = false;
  /** The clip as it was last shown or played. */
  #clip: Clip | undefined;
  /** While it stands still: the source frame to show, the one asked for, and the one that is there. */
  #wanted = 0;
  #asked: number | undefined;
  #shown: number | undefined;
  /** How often it was sent to that one, to which second of the file, and when it got there. */
  #sent = 0;
  #sentTo = 0;
  #sentAt = 0;
  /** When in the file the picture begins that the browser told of last. That one is on the screen. */
  #told: number | undefined;
  /** It stands still, and the frame to show has yet to come. */
  #isWaiting = false;
  /** It follows the clock. */
  #isPlaying = false;
  /** It has yet to go to where the clock is, once it has loaded far enough. */
  #mustJoin = false;
  /** As the steering last wanted it: 1 is the clip's own speed. */
  #rate = 1;
  /** Where the clock was at the last refresh, in timeline frames. */
  #clock = { position: 0, at: 0 };
  /**
   * The last picture of the video before this one. A new video starts with the first frame of its
   * file, so nobody sees it until it shows what is due.
   */
  #kept: HTMLCanvasElement | undefined;
  /**
   * What was on the screen when the video was last sent to another place, or held. Until it gets there it goes
   * on showing that, but no longer gives it to anyone.
   */
  #left: HTMLCanvasElement | undefined;
  /** Another frame than that was on the screen since. */
  #isLeftOld = true;
  /** The last two source frames that it was sent to while it stood still. */
  #asks: number[] = [];
  #isHidden = true;
  /** What was on the screen when `hold` was called stays there, and what comes is not seen. */
  #isHeld = false;
  /** Since when it should have been seen, while it plays. */
  #hiddenSince = 0;
  isLost = false;
  #isClosed = false;

  constructor(options: FilmOptions) {
    this.#options = { ...options };
    this.element.style.cssText = "position:absolute;inset:0";
    this.#video = this.#makeVideo();
    this.#steering = this.#makeSteering();
    this.element.append(this.#video);
  }

  set fit(fit: Fit) {
    this.#options.fit = fit;
    this.#video.style.objectFit = fit;
    for (const canvas of [this.#kept, this.#left]) if (canvas) canvas.style.objectFit = fit;
  }

  /** The browser cannot read the file, however often it is tried. */
  get isBroken(): boolean {
    return this.#tries.isBroken;
  }

  /** It stands still, and the frame it was last asked for is on the screen. */
  get isShown(): boolean {
    return !this.#isPlaying && this.#shown === this.#wanted;
  }

  /** It plays, and is where the clock is. */
  get isFlowing(): boolean {
    return this.#isPlaying && !this.#isHidden && this.#steering.settled;
  }

  /** Keeps what is on the screen there until `release`, wherever the video goes meanwhile. */
  hold(): void {
    if (this.#isHeld) return;
    this.#isHeld = true;
    // One that cannot be seen yet has the picture of the one before it, or nothing.
    if (this.#isHidden) return;
    const picture = pictureOf(this.#video, this.#left) ?? this.#left;
    if (!picture) return;
    [this.#left, this.#isLeftOld] = [picture, false];
    this.element.append(picture);
  }

  release(): void {
    if (!this.#isHeld) return;
    this.#isHeld = false;
    this.#left?.remove();
    if (!this.#isHidden) this.#reveal();
  }

  /** Stands still at the frame that the clip shows there. */
  show(clip: Clip, timelineFrame: number, now: number): void {
    this.#clip = clip;
    this.#stand();
    const last = this.#options.sourceLength - 1;
    this.#wanted = Math.max(0, Math.min(sourceFrame(clip, timelineFrame), last));
    if (this.isShown) this.#isWaiting = false;
    else if (!this.#isWaiting) {
      this.#isWaiting = true;
      this.#rescue.begin(now);
    }
    this.#seekToWanted();
  }

  #stand(): void {
    if (!this.#isPlaying) return;
    this.#isPlaying = false;
    this.#isWaiting = false;
    this.#options.group.delete(this.#steering);
    this.#video.pause();
    this.#asked = undefined;
    this.#shown = undefined;
  }

  #seekToWanted(): void {
    const video = this.#video;
    // Both are asked again once that has ended. Meanwhile only the newest wish is kept.
    if (video.readyState < HTMLMediaElement.HAVE_METADATA || video.seeking) return;
    if (this.#asked === this.#wanted) return;
    this.#asked = this.#wanted;
    this.#asks = [this.#asked, ...this.#asks].slice(0, 2);
    this.#shown = undefined;
    this.#sent = 0;
    this.#sentTo = this.#secondOf(this.#wanted + PLACES[0]);
    this.#goTo(this.#sentTo);
  }

  /**
   * When the project is paused while the next frame is on its way, Chrome can leave that one on the screen,
   * though the video says that it has gone back. Nothing else would put it right. Only a later picture is
   * surely a wrong one: in a file with fewer frames than the project, the right one can be from long before.
   */
  #makeSure(now: number): void {
    const { slowness } = this.#options.refresh;
    if (this.#told === undefined || this.#video.seeking) return;
    if (this.#told <= this.#sentTo + ROUNDING_SECONDS) return;
    if (now - this.#sentAt < TOLD_MS * slowness) return;
    // It does not try for ever.
    const place = PLACES[this.#sent + 1];
    if (place === undefined) return;
    this.#sent++;
    // What is on the screen stays until the right one comes, and is not worth a copy.
    this.#sentTo = this.#secondOf(this.#wanted + place);
    this.#video.currentTime = this.#sentTo;
  }

  /** The place in the file, but never its very end, where nothing is shown. */
  #secondOf(place: number): number {
    const half = 0.5 / this.#options.framesPerSecond;
    const { duration } = this.#video;
    const second = place / this.#options.framesPerSecond;
    return Math.max(0, Number.isFinite(duration) ? Math.min(second, duration - half) : second);
  }

  /**
   * Follows the clock. Call it on every refresh, with the clock's place in timeline frames. While
   * the window is hidden (`isAway`) the browser tells of no frames, so nothing is concluded.
   */
  follow(clip: Clip, position: number, now: number, isAway: boolean): void {
    const { sourceLength, refresh, framesPerSecond, group } = this.#options;
    const { slowness } = refresh;
    const before = this.#clip;
    this.#clip = clip;
    this.#clock = { position, at: now };
    if (this.#tries.mustTry(now)) this.#renew();
    if (before && !isSamePlace(before, clip)) this.#mustJoin = true;
    const [end, sourceEnd] = [clip.start + clip.length, this.#placeOf(sourceLength)];
    // It starts with the refresh that is nearest to its first frame.
    const isBefore = position < clip.start - framesPerSecond / refresh.hz / 2;
    if (isBefore) {
      this.show(clip, clip.start, now);
      return;
    }
    // Nobody sees where a clip that is over stands. The last frame of a source is held.
    if (position >= end) {
      this.#stand();
      return;
    }
    if (position >= sourceEnd) {
      this.show(clip, end - 1, now);
      return;
    }

    const video = this.#video;
    if (!this.#isPlaying) {
      this.#isPlaying = true;
      this.#mustJoin = true;
      this.#rescue.begin(now);
      this.#hiddenSince = now;
    }
    if (this.#mustJoin) this.#join(clip, position, now);
    else if (video.ended) this.#rescue.begin(now);
    else if (!isAway && !video.seeking) {
      const claimed = this.#placeOf(video.currentTime * framesPerSecond);
      const next = this.#steering.decide({ now, position, claimed, rate: this.#rate, slowness });
      if (next === "seek") this.#jump(this.#steering.target(position, Math.min(end, sourceEnd)));
      else if (next !== this.#rate) this.#setRate(next);
    }
    group.add(this.#steering);
    if (isAway) return;
    const isLate = this.#isHidden && now - this.#hiddenSince > HIDDEN_LIMIT_MS * slowness;
    this.#mend(now, isLate);
  }

  /** Call it now and then while the project stands still, for a frame that does not come. */
  check(now: number): void {
    if (this.#isPlaying) return;
    if (this.#tries.mustTry(now)) this.#renew();
    if (this.isShown) {
      this.#setLost(false);
      this.#makeSure(now);
    } else this.#mend(now, false);
  }

  /**
   * The window was hidden until now, or the computer stood still, for so long. That time says nothing
   * about the video. The time before it does, or a slow computer would never find out.
   */
  wake(now: number, away: number): void {
    this.#rescue.skip(away, now);
    this.#steering.begin(now);
    this.#hiddenSince = Math.min(now, this.#hiddenSince + away);
  }

  /** A new video for one that has starved. One that could not be read has its own time for that. */
  #mend(now: number, isLate: boolean): void {
    const { slowness } = this.#options.refresh;
    if (!this.#hasFailed && this.#rescue.mustRenew(now, slowness)) this.#renew();
    this.#setLost(!this.#hasFailed && (isLate || this.#rescue.isLost(now, slowness)));
  }

  #join(clip: Clip, position: number, now: number): void {
    const video = this.#video;
    // It need not have loaded its first frame, which nobody wants to see.
    if (video.readyState < HTMLMediaElement.HAVE_METADATA || video.seeking) return;
    this.#mustJoin = false;
    this.#steering = this.#makeSteering();
    this.#steering.begin(now);
    // A frame or two that it is behind are soon made up. A jump would take longer.
    const near = (NEAR_ENOUGH_SECONDS * this.#options.framesPerSecond * clip.speedPercent) / 100;
    const played = (Math.max(0, position - clip.start) * clip.speedPercent) / 100;
    // It stands in the middle of its frame, which in a slow clip can be half a second off.
    const off = clip.trimStart + played - (this.#asked ?? 0) - 0.5;
    if (this.#asked !== undefined && Math.abs(off) <= near) {
      this.#setRate(1);
    } else {
      this.#steering.jump(now);
      const end = Math.min(clip.start + clip.length, this.#placeOf(this.#options.sourceLength));
      this.#jump(this.#steering.target(position, end));
    }
    video.play().catch(() => {});
  }

  #jump(place: number): void {
    const clip = this.#clip;
    if (!clip) return;
    this.#asked = undefined;
    this.#setRate(1);
    const source = clip.trimStart + ((place - clip.start) * clip.speedPercent) / 100;
    this.#goTo(this.#secondOf(source));
    // One that had reached the end does not go on by itself.
    if (this.#video.paused) this.#video.play().catch(() => {});
  }

  #goTo(second: number): void {
    if (!this.#isHidden && !this.#isHeld && this.#isLeftOld) {
      const picture = pictureOf(this.#video, this.#left);
      if (picture) [this.#left, this.#isLeftOld] = [picture, false];
    }
    this.#video.currentTime = second;
  }

  #setRate(rate: number): void {
    this.#rate = rate;
    this.#video.playbackRate = clamp(((this.#clip?.speedPercent ?? 100) / 100) * rate);
  }

  /** Where on the timeline a place in the source is reached. */
  #placeOf(source: number): number {
    const clip = this.#clip;
    if (!clip) return source;
    return clip.start + ((source - clip.trimStart) * 100) / clip.speedPercent;
  }

  #setLost(isLost: boolean): void {
    if (isLost === this.isLost) return;
    this.isLost = isLost;
    this.#options.onChange();
  }

  #makeSteering(): Steering {
    const { framesPerSecond, refresh, group } = this.#options;
    const speed = (this.#clip?.speedPercent ?? 100) / 100;
    group.delete(this.#steering);
    return new Steering({ framesPerSecond, refreshHz: refresh.hz, speed }, group);
  }

  #makeVideo(): HTMLVideoElement {
    const video = document.createElement("video");
    const { url, fit, framesPerSecond, onChange } = this.#options;
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.disablePictureInPicture = true;
    video.disableRemotePlayback = true;
    video.tabIndex = -1;
    video.style.cssText = `position:absolute;inset:0;width:100%;height:100%;object-fit:${fit};visibility:hidden`;
    const isOld = () => this.#isClosed || video !== this.#video;

    const goOn = () => {
      if (isOld()) return;
      if (this.#isPlaying) this.#steering.sought(performance.now());
      else this.#seekToWanted();
    };
    const fail = () => {
      if (isOld() || this.#hasFailed) return;
      this.#hasFailed = true;
      this.#shown = undefined;
      this.#tries.failed(performance.now());
      onChange();
    };
    video.addEventListener("loadedmetadata", () => {
      // The browser plays the sound of a file whose picture it cannot read, and calls it no error.
      if (video.videoWidth === 0) fail();
      goOn();
    });
    video.addEventListener("seeked", () => {
      if (!isOld()) this.#isLeftOld = true;
      // While the user drags the playhead, the frame to show is always a newer one.
      if (!isOld() && !this.#isPlaying) this.#rescue.begin(performance.now());
      goOn();
      // The frame is on the screen one or two refreshes later.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (isOld() || this.#isPlaying || this.#hasFailed || video.seeking) return;
          this.#shown = this.#asked;
          this.#sentAt = performance.now();
          this.#isWaiting = false;
          this.#uncover();
          onChange();
        }),
      );
    });
    video.addEventListener("error", fail);
    const onFrame = (_: number, { mediaTime, expectedDisplayTime }: VideoFrameCallbackMetadata) => {
      if (isOld()) return;
      const frame = Math.round(mediaTime * framesPerSecond);
      this.#told = mediaTime;
      this.#steering.announce(this.#placeOf(frame), expectedDisplayTime);
      this.#rescue.sawFrame(performance.now(), this.#options.refresh.slowness);
      this.#isLeftOld = true;
      if (this.#isHidden && this.#mayBeSeen(frame, expectedDisplayTime)) this.#uncover();
      video.requestVideoFrameCallback(onFrame);
    };
    // Not every page that tests this has it.
    video.requestVideoFrameCallback?.(onFrame);
    video.src = url;
    return video;
  }

  /** Whether a source frame that comes on the screen at that time may be the first to be seen. */
  #mayBeSeen(frame: number, at: number): boolean {
    if (!this.#isPlaying) return this.#asks.some((asked) => Math.abs(frame - asked) <= 1);
    const clip = this.#clip;
    if (!clip) return false;
    const { position, at: then } = this.#clock;
    const due = position + ((at - then) / 1000) * this.#options.framesPerSecond;
    const source = sourceFrame(clip, Math.max(clip.start, Math.floor(due)));
    // A fast clip goes over several of its frames with each one of the timeline.
    const off = this.#kept ? 1 : NEAREST_SECONDS * this.#options.framesPerSecond;
    return Math.abs(frame - source) <= Math.max(1, (off * clip.speedPercent) / 100);
  }

  #uncover(): void {
    this.#tries.worked();
    if (!this.#isHidden) return;
    this.#isHidden = false;
    if (!this.#isHeld) this.#reveal();
  }

  #reveal(): void {
    this.#video.style.visibility = "inherit";
    this.#kept?.remove();
    this.#kept = undefined;
  }

  /** Puts a new video in the place of this one. That one's last picture stays until it plays. */
  #renew(): void {
    const [old, now] = [this.#video, performance.now()];
    if (this.#hasFailed) {
      // The time until now was not lost by this one.
      this.#hasFailed = false;
      this.#hiddenSince = now;
      this.#rescue.begin(now);
    }
    if (!this.#isHidden) {
      this.#kept = this.#isHeld ? this.#left : (pictureOf(old) ?? this.#left);
      [this.#left, this.#isLeftOld] = [undefined, true];
      this.#isHidden = true;
      this.#hiddenSince = now;
    }
    empty(old);
    this.#asked = undefined;
    this.#asks = [];
    this.#shown = undefined;
    this.#told = undefined;
    this.#mustJoin = this.#isPlaying;
    this.#video = this.#makeVideo();
    this.element.replaceChildren(this.#video, ...(this.#kept ? [this.#kept] : []));
  }

  close(): void {
    this.#isClosed = true;
    this.#options.group.delete(this.#steering);
    empty(this.#video);
    this.element.remove();
  }
}

const isSamePlace = (one: Clip, other: Clip) =>
  one.start === other.start &&
  one.trimStart === other.trimStart &&
  one.speedPercent === other.speedPercent;

const clamp = (rate: number) => Math.min(FASTEST, Math.max(SLOWEST, rate));

/** Only a video without a file lets go of its decoder at once. */
function empty(video: HTMLVideoElement): void {
  video.pause();
  video.removeAttribute("src");
  video.load();
}

function pictureOf(
  video: HTMLVideoElement,
  canvas = document.createElement("canvas"),
): HTMLCanvasElement | undefined {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return undefined;
  // This also empties it.
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.style.cssText = video.style.cssText;
  canvas.style.visibility = "inherit";
  canvas.getContext("2d")?.drawImage(video, 0, 0);
  return canvas;
}
