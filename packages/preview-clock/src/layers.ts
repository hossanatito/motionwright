// The picture of one clip that is near the playhead. The stage tells it where the playhead is, and
// it says when it has something to tell the user.
import type { Clip, Graphic, MediaItem } from "../../../apps/desktop/src/real-app.ts";
import type { FileAnswer, GraphicAnswer } from "./answers.ts";
import { Film, type FilmOptions } from "./film.ts";
import { GraphicPage } from "./page.ts";
import { covers, shownFrame } from "./schedule.ts";

/** What all videos on the stage have in common. */
export type Shared = Pick<FilmOptions, "framesPerSecond" | "refresh" | "group" | "onChange">;

/** Where the playhead is: at a frame, or moving, with the clock's exact place. */
export interface Moment {
  now: number;
  frame: number;
  /** Only while the project plays. In frames, with a fraction. */
  position?: number;
}

export interface Layer {
  readonly element: HTMLElement;
  /** What it should show is on the screen, or would be if the playhead were on it. */
  readonly isShown: boolean;
  /** What is wrong with it, for the user. */
  readonly problem: string | undefined;
  /** What it is waiting for, for the user. */
  readonly note: string | undefined;
  update(clip: Clip, moment: Moment): void;
  close(): void;
}

function makePlace(): HTMLElement {
  const place = document.createElement("div");
  place.style.cssText = "position:absolute;inset:0;overflow:hidden";
  return place;
}

function moveFilm(film: Film, clip: Clip, { now, frame, position }: Moment): void {
  if (position !== undefined) {
    film.follow(clip, position, now);
    return;
  }
  film.show(clip, Math.max(clip.start, Math.min(frame, clip.start + clip.length - 1)), now);
  film.check(now);
}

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
  #isImageBroken = false;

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
    if (this.#film?.isLost) return LOST;
    const isMissing = view && !view.preparing && this.#url === undefined;
    if (this.#film?.isBroken || this.#isImageBroken || isMissing) {
      return "This file cannot be shown in the preview.";
    }
    return undefined;
  }

  get note(): string | undefined {
    const { view } = this.#answer();
    return view?.preparing && this.#url === undefined ? "Getting this file ready." : undefined;
  }

  update(clip: Clip, moment: Moment): void {
    const { view } = this.#answer();
    const url = (this.#item.kind === "image" ? view?.pictureUrl : view?.videoUrl) ?? undefined;
    if (url !== this.#url) {
      this.#clear();
      this.#url = url;
      if (url !== undefined) this.#load(url, clip);
    }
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
    const image = document.createElement("img");
    image.alt = "";
    image.draggable = false;
    image.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
    image.onload = this.#shared.onChange;
    image.onerror = () => {
      this.#isImageBroken = true;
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
    this.#isImageBroken = false;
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
 * nobody can see it happen. The same goes for a page or a render of a newer look.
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
  /** A render that the browser cannot play. */
  #brokenUrl: string | undefined;
  #wasCovered = false;

  constructor(
    graphic: () => Graphic,
    answer: () => GraphicAnswer,
    shared: Shared,
    isLive: boolean,
  ) {
    this.#graphic = graphic;
    this.#answer = answer;
    this.#shared = shared;
    this.#isLive = isLive;
  }

  get isShown(): boolean {
    return this.#seen !== undefined && this.#seen.key === this.#answer().key && isReady(this.#seen);
  }

  get problem(): string | undefined {
    const seen = this.#pictures.at(-1) ?? this.#seen;
    const fromPage = this.#pictures.map(({ page }) => page?.problem).find(Boolean);
    return fromPage ?? (seen?.film?.isLost ? LOST : undefined) ?? this.#answer().problem;
  }

  get note(): string | undefined {
    return undefined;
  }

  update(clip: Clip, moment: Moment): void {
    this.#collect();
    const { now, frame, position } = moment;
    const isCovered = covers(clip, frame);
    const isMoving = isCovered && position !== undefined;
    for (const one of this.#pictures) {
      const { page, film } = one;
      // A render that cannot take the page's place yet would play for nothing.
      if (film && !(isMoving && this.#mustWait(one))) moveFilm(film, clip, moment);
      if (!page) continue;
      page.show(this.#frameForPage(clip, moment), now);
      if (isCovered && !this.#wasCovered) page.appear(now);
      if (isCovered) page.check(now);
    }
    this.#wasCovered = isCovered;
    this.#choose(isMoving);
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

  /** Makes what there is to show and is not here yet. */
  #collect(): void {
    const { key, liveUrl, renderedUrl } = this.#answer();
    if (key === undefined || liveUrl === undefined) return;
    const has = (url: string) => this.#pictures.some((one) => one.key === key && one.url === url);
    const broken = this.#pictures.find(({ film }) => film?.isBroken);
    if (broken) {
      this.#brokenUrl = broken.url;
      this.#drop(broken);
    }
    const render = renderedUrl === this.#brokenUrl ? undefined : renderedUrl;
    if (render !== undefined && !has(render)) {
      this.#dropWaiting((one) => one.key !== key);
      const sourceLength = this.#graphic().length;
      const film = new Film({ ...this.#shared, url: render, fit: "contain", sourceLength });
      this.#add({ key, url: render, film }, film.element);
    } else if (render === undefined && !has(liveUrl)) {
      this.#dropWaiting(() => true);
      const page = new GraphicPage(liveUrl, this.#graphic().name, this.#shared.onChange);
      this.#add({ key, url: liveUrl, page }, page.element);
    }
  }

  #add(picture: Picture, element: HTMLElement): void {
    element.style.visibility = "hidden";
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
   * A live page goes on until it stands still or is out of sight. A still that stands in for the
   * render, or an old look, gives way at once.
   */
  #mustWait(one: Picture): boolean {
    return this.#isLive && one !== this.#seen && one.key === this.#seen?.key;
  }

  /** Shows the best picture that is ready, unless the change would be seen. */
  #choose(isMoving: boolean): void {
    const seen = this.#seen;
    const best = [...this.#pictures].reverse().find((one) => one === seen || isReady(one));
    if (!best || best === seen) return;
    if (isMoving && this.#mustWait(best)) return;
    (best.film ?? best.page).element.style.visibility = "inherit";
    this.#seen = best;
    for (const one of this.#pictures.slice(0, this.#pictures.indexOf(best))) this.#drop(one);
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
