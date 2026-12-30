// The picture of one clip that is near the playhead. The stage tells it where the playhead is, and
// it says when it has something to tell the user.
import type { Clip, Graphic, MediaItem } from "../../../apps/desktop/src/real-app.ts";
import type { FileAnswer, GraphicAnswer } from "./answers.ts";
import { Film, type FilmOptions } from "./film.ts";
import { canLeave } from "./leave.ts";
import { GraphicPage } from "./page.ts";
import type { Hosts, StoppedPages } from "./pages.ts";
import { covers, shownFrame } from "./schedule.ts";
import { Tries } from "./tries.ts";

/** What all videos on the stage have in common. */
export type Shared = Pick<FilmOptions, "framesPerSecond" | "refresh" | "group" | "onChange"> & {
  stopped: StoppedPages;
  hosts: Hosts;
};

/** Where the playhead is: at a frame, or moving, with the clock's exact place. */
export interface Moment {
  now: number;
  frame: number;
  /** Only while the project plays. In frames, with a fraction. */
  position?: number;
  /** Nobody can see the window, and it is not drawn. */
  isAway: boolean;
  /** The picture before the last jump still stands, until all of the new one is there. */
  isHeld: boolean;
}

export interface Layer {
  readonly element: HTMLElement;
  /** What it should show is on the screen, or would be if the playhead were on it. */
  readonly isShown: boolean;
  /** What is wrong with it, for the user. */
  readonly problem: string | undefined;
  /** What it is waiting for, for the user. */
  readonly note: string | undefined;
  /** What it should show is not there yet, but may be in a moment. */
  readonly isComing: boolean;
  update(clip: Clip, moment: Moment): void;
  /** Keeps what is on the screen until `release`, while the new picture gets ready behind it. */
  hold(): void;
  release(): void;
  /**
   * The window can be seen again, after so long. What did not come meanwhile may still come in time.
   */
  wake(now: number, away: number): void;
  close(): void;
}

function makePlace(): HTMLElement {
  const place = document.createElement("div");
  place.style.cssText = "position:absolute;inset:0;overflow:hidden";
  return place;
}

function moveFilm(film: Film, clip: Clip, { now, frame, position, isAway }: Moment): void {
  if (position !== undefined) {
    film.follow(clip, position, now, isAway);
    return;
  }
  film.show(clip, Math.max(clip.start, Math.min(frame, clip.start + clip.length - 1)), now);
  if (!isAway) film.check(now);
}

/** A render that cannot be read is left alone for so long, and the page is shown. */
const RENDER_REST_MS = 10_000;

const BROKEN = "This graphic cannot be shown in the preview.";
const LOST = "This video keeps stopping in the preview. It goes on as soon as it can.";

/** Footage or a picture. */
export class MediaLayer implements Layer {
  readonly element = makePlace();
  readonly #item: MediaItem;
  readonly #answer: () => FileAnswer;
  readonly #shared: Shared;
  #film: Film | undefined;
  #image: HTMLImageElement | undefined;
  #url: string | undefined;
  /** For a picture that the browser could not read. */
  #tries = new Tries();

  constructor(item: MediaItem, answer: () => FileAnswer, shared: Shared) {
    this.#item = item;
    this.#answer = answer;
    this.#shared = shared;
  }

  get isShown(): boolean {
    if (this.#film) return this.#film.isShown || this.#film.isFlowing;
    return (this.#image?.naturalWidth ?? 0) > 0;
  }

  get problem(): string | undefined {
    const { view, problem } = this.#answer();
    if (problem) return problem;
    const isMissing = view && !view.preparing && this.#newest === undefined;
    if (this.#film?.isBroken || this.#tries.isBroken || isMissing) {
      return "This file cannot be shown in the preview.";
    }
    return this.#film?.isLost ? LOST : undefined;
  }

  get note(): string | undefined {
    const { view } = this.#answer();
    return view?.preparing && this.#newest === undefined ? "Getting this file ready." : undefined;
  }

  get isComing(): boolean {
    // The answer may have come since the last `update`.
    if (this.#newest !== undefined && this.#newest !== this.#url) return true;
    return !this.isShown && this.problem === undefined && this.note === undefined;
  }

  /** Where the file is, by the app's last answer. */
  get #newest(): string | undefined {
    const { view } = this.#answer();
    return (this.#item.kind === "image" ? view?.pictureUrl : view?.videoUrl) ?? undefined;
  }

  hold(): void {
    this.#film?.hold();
  }

  release(): void {
    this.#film?.release();
  }

  update(clip: Clip, moment: Moment): void {
    const url = this.#newest;
    if (url !== this.#url) {
      this.#clear();
      this.#url = url;
      if (url !== undefined) this.#load(url, clip);
    }
    if (this.#image && this.#tries.mustTry(moment.now)) this.#loadImage(this.#image.src);
    if (this.#image) this.#image.style.objectFit = clip.fit;
    if (!this.#film) return;
    this.#film.fit = clip.fit;
    moveFilm(this.#film, clip, moment);
  }

  #load(url: string, clip: Clip): void {
    if (this.#item.kind !== "image") {
      const sourceLength = this.#item.length ?? Infinity;
      this.#film = new Film({ ...this.#shared, url, fit: clip.fit, sourceLength });
      this.element.append(this.#film.element);
      return;
    }
    this.#loadImage(url);
  }

  #loadImage(url: string): void {
    this.#image?.remove();
    const image = document.createElement("img");
    image.alt = "";
    image.draggable = false;
    image.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
    const isOld = () => image !== this.#image;
    image.onload = () => {
      if (isOld()) return;
      this.#tries.worked();
      this.#shared.onChange();
    };
    image.onerror = () => {
      if (isOld()) return;
      this.#tries.failed(performance.now());
      this.#shared.onChange();
    };
    image.src = url;
    this.#image = image;
    this.element.append(image);
  }

  #clear(): void {
    this.#film?.close();
    this.#image?.remove();
    this.#film = undefined;
    this.#image = undefined;
    this.#tries = new Tries();
  }

  wake(now: number, away: number): void {
    this.#film?.wake(now, away);
  }

  close(): void {
    this.#clear();
    this.element.remove();
  }
}

/** One of the ways a graphic can be shown, and the look that it shows. */
type Picture = { key: string; url: string } & (
  | { page: GraphicPage; film?: undefined }
  | { film: Film; page?: undefined }
);

/**
 * A graphic. Its page is shown until its render is there, which then takes the page's place where
 * nobody can see it happen. The same goes for a page or a render of a newer look. If the app has no
 * page for it, or there are too many already, there is a note until the render is there.
 */
export class GraphicLayer implements Layer {
  readonly element = makePlace();
  readonly #answer: () => GraphicAnswer;
  readonly #shared: Shared;
  readonly #isLive: boolean;
  /** The graphic as it is now. */
  readonly #graphic: () => Graphic;
  /** The best one last. The one on the screen is `#seen`, and those before it are gone. */
  #pictures: Picture[] = [];
  #seen: Picture | undefined;
  /** A render that the browser cannot play, and when that turned out. */
  #broken: { url: string; at: number } | undefined;
  /** Whether it may have a page. It counts only while it wants one. */
  mayBeLive = true;
  /** What is on the screen has to stay as it is. */
  #isHeld = false;
  #isMoving = false;

  constructor(
    graphic: () => Graphic,
    answer: () => GraphicAnswer,
    shared: Shared,
    isLive: boolean,
  ) {
    this.#graphic = graphic;
    this.#answer = () => {
      const { liveUrl, ...rest } = answer();
      const mayBeLive = this.mayBeLive && canLeave();
      const isUsable = liveUrl !== undefined && mayBeLive && !this.#isBarred(liveUrl);
      return isUsable ? { ...rest, liveUrl } : rest;
    };
    this.#shared = shared;
    this.#isLive = isLive;
  }

  /** Whether no page may be there. One that has stopped is not loaded, but says why. */
  #isBarred(url: string): boolean {
    const { hosts, stopped } = this.#shared;
    return hosts.isSpoilt(url) && stopped.reasonOf(url) === undefined;
  }

  get hasPage(): boolean {
    return this.#pictures.some(({ page }) => page?.isRunning);
  }

  get isShown(): boolean {
    return this.#seen !== undefined && this.#seen.key === this.#answer().key && isReady(this.#seen);
  }

  get problem(): string | undefined {
    const seen = this.#pictures.at(-1) ?? this.#seen;
    const fromPage = this.#pictures.map(({ page }) => page?.problem).find(Boolean);
    const { problem, liveUrl, renderedUrl } = this.#answer();
    const isLost = seen?.film?.isLost;
    // With a page, that stands in for a render that the browser cannot play.
    const isBroken = !liveUrl && renderedUrl !== undefined && this.#broken?.url === renderedUrl;
    return fromPage ?? (isLost ? LOST : undefined) ?? problem ?? (isBroken ? BROKEN : undefined);
  }

  get note(): string | undefined {
    const { key, liveUrl } = this.#answer();
    const isEmpty = this.#seen === undefined || this.#seen.page?.isFlowing === false;
    const isComing = this.#pictures.some(({ page }) => page?.isComing);
    // Without a page an old look can stay for long.
    const isWaiting = liveUrl ? isEmpty && isComing : !this.#has(key);
    return key !== undefined && isWaiting && this.problem === undefined
      ? "Getting this graphic ready."
      : undefined;
  }

  get isComing(): boolean {
    if (this.problem !== undefined) return false;
    const { key, liveUrl, renderedUrl } = this.#answer();
    const isThere = this.#pictures.filter((one) => one.key === key);
    // The answer may have come since the last `update`. If it has neither a page nor a render, the
    // render can take minutes.
    if (key !== undefined && isThere.length === 0) return (liveUrl ?? renderedUrl) !== undefined;
    return !isThere.some((one) => (one.page && !this.#isMoving ? one.page.isShown : isReady(one)));
  }

  hold(): void {
    this.#isHeld = this.#seen !== undefined;
    this.#seen?.film?.hold();
  }

  release(): void {
    this.#isHeld = false;
    for (const { film } of this.#pictures) film?.release();
  }

  update(clip: Clip, moment: Moment): void {
    const { now, frame, position } = moment;
    this.#collect(now);
    const isCovered = covers(clip, frame);
    const isMoving = isCovered && position !== undefined;
    this.#isMoving = isMoving;
    for (const one of this.#pictures) {
      const { page, film } = one;
      // A render that cannot take the page's place yet would play for nothing.
      if (film && !(isMoving && this.#mustWait(one))) moveFilm(film, clip, moment);
      // No copy can be made of what a page shows, so it is asked for the new frame at the end.
      if (!this.#isHeld || one !== this.#seen) page?.show(this.#frameForPage(clip, moment), now);
    }
    if (!this.#isHeld || !this.#seen) this.#choose(isMoving);
    const isSeen = moment.isHeld ? this.#isHeld : isCovered;
    for (const one of this.#pictures) {
      one.page?.see(isSeen, one === this.#seen, now);
      if (!moment.isAway) one.page?.check(now);
    }
  }

  /** The frame that a page draws. A still stands for the whole clip while the project plays. */
  #frameForPage(clip: Clip, { frame, position }: Moment): number {
    const { length } = this.#graphic();
    const last = clip.start + clip.length - 1;
    if (position === undefined) {
      return shownFrame(clip, Math.max(clip.start, Math.min(frame, last)), length);
    }
    if (!this.#isLive) return shownFrame(clip, clip.start + Math.floor(clip.length / 2), length);
    // What is asked for now is seen with the next refresh.
    const { framesPerSecond, refresh } = this.#shared;
    const next = Math.floor(position + framesPerSecond / refresh.hz + 1e-6);
    return shownFrame(clip, Math.max(clip.start, Math.min(next, last)), length);
  }

  /** Whether it has a page, or has nothing of what it looks like now and would get one if it may. */
  get wantsPage(): boolean {
    const { key, liveUrl } = this.#answer();
    return this.hasPage || (liveUrl !== undefined && !this.#has(key));
  }

  #has(look: string | undefined): boolean {
    return this.#pictures.some(({ key }) => key === look);
  }

  /** Makes what there is to show and is not here yet. */
  #collect(now: number): void {
    const { key, liveUrl, renderedUrl } = this.#answer();
    for (const one of this.#pictures) {
      if (one.page && (!this.mayBeLive || this.#isBarred(one.url))) this.#drop(one);
    }
    if (key === undefined) return;
    const has = (url: string) => this.#pictures.some((one) => one.key === key && one.url === url);
    const broken = this.#pictures.find(({ film }) => film?.isBroken);
    if (broken) {
      this.#broken = { url: broken.url, at: now };
      this.#drop(broken);
    }
    const { url, at = 0 } = this.#broken ?? {};
    const isResting = renderedUrl === url && now - at < RENDER_REST_MS;
    const render = isResting ? undefined : renderedUrl;
    if (render !== undefined && !has(render)) {
      this.#dropWaiting((one) => one.key !== key);
      const sourceLength = this.#graphic().length;
      const film = new Film({ ...this.#shared, url: render, fit: "contain", sourceLength });
      film.element.style.visibility = "hidden";
      this.#add({ key, url: render, film }, film.element);
    } else if (render === undefined && liveUrl !== undefined && !has(liveUrl)) {
      this.#dropWaiting(() => true);
      const page = new GraphicPage(liveUrl, this.#graphic().name, this.#shared);
      this.#add({ key, url: liveUrl, page }, page.element);
    }
  }

  #add(picture: Picture, element: HTMLElement): void {
    this.#pictures.push(picture);
    this.element.append(element);
  }

  #drop(picture: Picture): void {
    (picture.film ?? picture.page).close();
    this.#pictures = this.#pictures.filter((one) => one !== picture);
    if (this.#seen === picture) this.#seen = undefined;
  }

  #dropWaiting(which: (one: Picture) => boolean): void {
    for (const one of this.#pictures) if (one !== this.#seen && which(one)) this.#drop(one);
  }

  /**
   * A live page goes on until the project stands still or it is out of sight, or stops. A still that
   * stands in for the render, or an old look, gives way at once.
   */
  #mustWait(one: Picture): boolean {
    const seen = this.#seen;
    return this.#isLive && one !== seen && one.key === seen?.key && seen.page?.isFlowing !== false;
  }

  /** Shows the best picture that is ready, unless the change would be seen. */
  #choose(isMoving: boolean): void {
    const seen = this.#seen;
    const best = [...this.#pictures].reverse().find((one) => one === seen || isReady(one));
    if (!best || best === seen) return;
    if (isMoving && this.#mustWait(best)) return;
    if (best.film) best.film.element.style.visibility = "inherit";
    this.#seen = best;
    for (const one of this.#pictures.slice(0, this.#pictures.indexOf(best))) this.#drop(one);
  }

  wake(now: number, away: number): void {
    for (const { film, page } of this.#pictures) (film ?? page).wake(now, away);
  }

  close(): void {
    for (const one of this.#pictures) this.#drop(one);
    this.element.remove();
  }
}

function isReady({ page, film }: Picture): boolean {
  if (film) return film.isShown || film.isFlowing;
  return page.isFlowing;
}
