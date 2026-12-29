// A graphic that plays live: its own page, in a frame that may run scripts and nothing else.
import { connectPreview } from "@motionwright/engine-api/follow-host";
import { ownSentence } from "@motionwright/engine-api/problems";
import type { LivePage, LivePages } from "./pages.ts";
import type { RefreshRate } from "./refresh.ts";

/**
 * A page that has not said by then that it can draw will not. On a slow computer it may wait for 90
 * seconds, and then says so itself.
 */
const START_LIMIT_MS = 100_000;
/** Nor one that has not drawn a frame by then. */
const DRAW_LIMIT_MS = 5000;
/** After this long the user is told what the empty place is waiting for. */
const EMPTY_LIMIT_MS = 2000;

interface Surroundings {
  pages: LivePages;
  refresh: RefreshRate;
  onChange: () => void;
}

export class GraphicPage implements LivePage {
  /** The place of the frame, which comes and goes. */
  readonly element = document.createElement("div");
  readonly url: string;
  readonly #name: string;
  readonly #around: Surroundings;
  #loaded: { frame: HTMLIFrameElement; connection: ReturnType<typeof connectPreview> } | undefined;
  #startedAt = 0;
  /** How many frames the page has, once it is ready. */
  #length: number | undefined;
  #wanted: number | undefined;
  /** The frame that it was asked for last. */
  #asked: number | undefined;
  /** The first that it has not answered. If it has stopped, then most likely there. */
  #owed: number | undefined;
  /** It is asked for no other frame until it is let go. */
  #isHeld = false;
  #waitingSince: number | undefined;
  #shown: number | undefined;
  /** Since when nothing of it is on the screen, unless something is. */
  #emptySince = performance.now();
  #hasSpoken = false;
  hasDrawn = false;
  #isSeen = false;
  /** What is wrong, by what the page said, until it says that it is ready again. */
  #said: string | undefined;
  /** Why it was given up. */
  #end: string | undefined;

  constructor(url: string, name: string, around: Surroundings) {
    this.url = url;
    this.#name = name;
    this.#around = around;
    // A frame of another site is drawn only where it can be seen, and it has to have drawn before
    // it is shown. So it is never hidden, not even with the layer it is in: nothing shows through.
    this.element.style.cssText = "position:absolute;inset:0;visibility:visible;opacity:0";
    around.pages.join(this, performance.now());
  }

  /** Whether the graphic is under the playhead. */
  get isSeen(): boolean {
    return this.#isSeen;
  }

  see(isSeen: boolean, isChosen: boolean, now: number): void {
    // It was not on the screen until now, so its time starts anew.
    if (isSeen && !this.#isSeen) this.#restart(now);
    this.#isSeen = isSeen;
    this.element.style.opacity = isSeen && isChosen ? "1" : "0";
  }

  load(now: number): void {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.title = this.#name;
    // It is a picture: nothing in it can be used.
    frame.tabIndex = -1;
    frame.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;border:0;pointer-events:none;" +
      // Without this a page in another colour scheme gets a white ground instead of none.
      "color-scheme:normal";
    const { onChange } = this.#around;
    const connection = connectPreview(frame, {
      onReady: (length) => {
        this.#length = length;
        this.#said = undefined;
        this.#shown = undefined;
        this.#waitingSince = this.#asked === undefined ? undefined : performance.now();
        onChange();
      },
      onShown: (shown) => {
        const isFirst = this.#shown === undefined;
        this.#shown = shown;
        this.hasDrawn = true;
        const isLast = shown === this.#clamp(this.#asked);
        this.#owed = isLast ? undefined : this.#asked;
        this.#waitingSince = isLast ? undefined : performance.now();
        if (isFirst || this.isShown) onChange();
      },
      onProblem: (message) => {
        // The page's own words would look as if the app had said them.
        this.#said = ownSentence(message);
        // It has not stopped, whatever it is that it cannot do.
        this.#hasSpoken = true;
        this.#owed = undefined;
        this.#waitingSince = undefined;
        onChange();
      },
    });
    this.#loaded = { frame, connection };
    this.#isHeld = true;
    this.#startedAt = now;
    this.#asked = this.#owed ?? this.#asked ?? this.#wanted;
    this.#owed = this.#asked;
    if (this.#asked !== undefined) connection.show(this.#asked);
    // Connected first, or its first word could be missed.
    frame.src = this.url;
    this.element.append(frame);
  }

  letGo(now: number): void {
    this.#isHeld = false;
    this.#restart(now);
    this.#ask(now);
  }

  unload(): void {
    this.#loaded?.connection.close();
    this.#loaded?.frame.remove();
    this.#loaded = undefined;
    this.#length = undefined;
    this.#waitingSince = undefined;
    if (this.isFlowing) this.#emptySince = performance.now();
    this.#shown = undefined;
    this.#hasSpoken = false;
  }

  giveUp(reason: string): void {
    this.#end = reason;
    this.#around.onChange();
  }

  get problem(): string | undefined {
    return this.#end ?? this.#said;
  }

  /** The frame it was last asked for is on the screen. */
  get isShown(): boolean {
    return this.#shown !== undefined && this.#shown === this.#clamp(this.#wanted);
  }

  /** A page draws its last frame for all that come later. */
  #clamp(frame: number | undefined): number | undefined {
    return frame === undefined ? undefined : Math.min(frame, (this.#length ?? Infinity) - 1);
  }

  /** It draws, so it can be seen, though it may be a frame behind. */
  get isFlowing(): boolean {
    return this.#shown !== undefined;
  }

  /** Its place has been empty for a while, and it may still come. */
  get isComing(): boolean {
    const isEmpty = this.#end === undefined && !this.isFlowing;
    return isEmpty && performance.now() - this.#emptySince > EMPTY_LIMIT_MS;
  }

  get hasAnswered(): boolean {
    return this.#waitingSince === undefined && (this.#hasSpoken || this.#length !== undefined);
  }

  get waitingSince(): number | undefined {
    return this.#waitingSince;
  }

  show(frame: number, now: number): void {
    if (frame === this.#wanted) return;
    this.#wanted = frame;
    if (!this.#isHeld) this.#ask(now);
  }

  #ask(now: number): void {
    if (!this.#loaded || this.#wanted === undefined || this.#asked === this.#wanted) return;
    this.#asked = this.#wanted;
    this.#owed ??= this.#asked;
    if (this.#length !== undefined) this.#waitingSince ??= now;
    this.#loaded.connection.show(this.#asked);
  }

  lateness(now: number): string | undefined {
    if (!this.#loaded) return undefined;
    const { slowness } = this.#around.refresh;
    if (this.#length === undefined) {
      const isLate = !this.#hasSpoken && now - this.#startedAt > START_LIMIT_MS * slowness;
      return isLate ? "This graphic did not start." : undefined;
    }
    const isLate = now - (this.#waitingSince ?? now) > DRAW_LIMIT_MS * slowness;
    return isLate ? "This graphic has stopped." : undefined;
  }

  #restart(now: number): void {
    this.#startedAt = now;
    if (this.#waitingSince !== undefined) this.#waitingSince = now;
  }

  /** The window was hidden until now, where a page draws nothing. */
  wake(now: number): void {
    this.#emptySince = now;
    this.#restart(now);
  }

  close(): void {
    this.#around.pages.leave(this, performance.now());
    this.element.remove();
  }
}
