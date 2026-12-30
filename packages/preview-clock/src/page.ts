// A graphic that plays live: its own page, in a frame that may run scripts and nothing else.
import { connectPreview } from "@motionwright/engine-api/follow-host";
import { ownSentence } from "@motionwright/engine-api/problems";
import { leave } from "./leave.ts";
import type { Hosts, StoppedPages } from "./pages.ts";
import type { RefreshRate } from "./refresh.ts";

/**
 * A page that has not said by then that it can draw will not. On a slow computer it may wait for 90
 * seconds, and then says so itself.
 */
const START_LIMIT_MS = 100_000;
/** Nor one that has not drawn a frame by then. */
const DRAW_LIMIT_MS = 5000;
/**
 * A page at a host that another had before has to say something by then. If not, it is not to blame: the
 * other hung without anybody noticing, and its process is still there. After 256 previews every page is at
 * such a host, so it is long enough for a good page on a computer that has much to do.
 */
const SECOND_HAND_LIMIT_MS = 25_000;
/** So many times longer has one that is only near the playhead. */
const UNSEEN = 4;
/** After this long the user is told what the empty place is waiting for. */
const EMPTY_LIMIT_MS = 2000;

interface Surroundings {
  stopped: StoppedPages;
  hosts: Hosts;
  refresh: RefreshRate;
  onChange: () => void;
}

export class GraphicPage {
  /** The place of the frame. */
  readonly element = document.createElement("div");
  readonly url: string;
  readonly #name: string;
  readonly #around: Surroundings;
  /** Nothing before it is loaded, and once it was given up. */
  #loaded: { frame: HTMLIFrameElement; connection: ReturnType<typeof connectPreview> } | undefined;
  isLeaving = false;
  /** Why it was given up, if it is loaded once more when it is gone. It keeps its place meanwhile. */
  #firstEnd: string | undefined;
  #startedAt = performance.now();
  /** How many frames the page has, once it is ready. */
  #length: number | undefined;
  #wanted: number | undefined;
  /** The frame that it was asked for last. */
  #asked: number | undefined;
  /** Since when it owes an answer, if it does. */
  #waitingSince: number | undefined;
  #shown: number | undefined;
  /** Since when nothing of it is on the screen, unless something is. */
  #emptySince = performance.now();
  #hasSpoken = false;
  #isSeen = false;
  /** What is wrong, by what the page said, until it says that it is ready again. */
  #said: string | undefined;
  /** Why it was given up. */
  #end: string | undefined;
  /** Another page has its host now. */
  #isOut = false;
  /** Until the last page of its host is out of the way. */
  #wait: ReturnType<typeof setTimeout> | undefined;

  constructor(url: string, name: string, around: Surroundings) {
    this.url = url;
    this.#name = name;
    this.#around = around;
    // A frame of another site is drawn only where it can be seen, and it has to have drawn before
    // it is shown. So it is never hidden, not even with the layer it is in: nothing shows through.
    this.element.style.cssText = "position:absolute;inset:0;visibility:visible;opacity:0";
    this.#end = around.stopped.reasonOf(url);
    if (this.#end !== undefined) return;
    around.hosts.take(this);
    this.#loadInTurn();
  }

  #loadInTurn(): void {
    const { hosts, refresh } = this.#around;
    const wait = hosts.waitOf(this, performance.now(), refresh.slowness);
    if (wait === 0) this.#load();
    else this.#wait = setTimeout(() => this.#loadInTurn(), wait);
  }

  /** `isSeen` says whether the graphic is under the playhead. */
  see(isSeen: boolean, isChosen: boolean, now: number): void {
    // It was not on the screen until now, so its time starts anew.
    if (isSeen && !this.#isSeen) this.#restart(now);
    this.#isSeen = isSeen;
    // One that is loaded once more stays chosen, and draws its first frame before the right one.
    this.element.style.opacity = isSeen && isChosen && this.isFlowing ? "1" : "0";
  }

  #load(): void {
    this.#startedAt = performance.now();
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
        this.#empty();
        this.#waitingSince = this.#asked === undefined ? undefined : performance.now();
        onChange();
      },
      onShown: (shown) => {
        const isFirst = this.#shown === undefined;
        this.#shown = shown;
        const isLast = shown === this.#clamp(this.#asked);
        this.#waitingSince = isLast ? undefined : performance.now();
        if (isLast) this.#around.stopped.answered(this.url, performance.now());
        if (isFirst || this.isShown) onChange();
      },
      onProblem: (message) => {
        // The page's own words would look as if the app had said them.
        this.#said = ownSentence(message);
        // It has not stopped, whatever it is that it cannot do.
        this.#hasSpoken = true;
        this.#waitingSince = undefined;
        onChange();
      },
    });
    this.#loaded = { frame, connection };
    // Connected first, or its first word could be missed.
    frame.src = this.url;
    this.element.append(frame);
    if (this.#asked !== undefined) connection.show(this.#asked);
  }

  /**
   * Gives the page up if it owes an answer for too long, also if it is only near the playhead: one that
   * never ends drawing keeps a part of the processor busy. The first time it is loaded once more, in case
   * the computer held it up. All pages of its address have one process, so they go and come back together.
   * Call it only while the window is drawn.
   */
  check(now: number): void {
    if (this.#isInTheWay(now)) {
      this.#around.hosts.blameFormer(this.url);
      this.giveWay();
      return;
    }
    const reason = this.#lateness(now);
    if (reason === undefined) return;
    const { hosts, stopped, onChange } = this.#around;
    if (stopped.mayTryAgain(this.url, now)) {
      for (const page of hosts.allLike(this)) page.loadAgain(reason);
      onChange();
      return;
    }
    hosts.spoil(this.url, this.url);
    this.#stopAll(reason);
  }

  /** Those that are not loaded yet wait until the others are gone, and those on their way out stay away. */
  loadAgain(reason: string): void {
    if (this.#loaded) this.#unload(reason);
  }

  #stopAll(reason: string): void {
    const { hosts, stopped, onChange } = this.#around;
    stopped.add(this.url, reason);
    for (const page of hosts.allLike(this)) page.giveUp(reason);
    onChange();
  }

  giveUp(reason: string): void {
    this.#unload();
    this.#end = reason;
  }

  giveWay(): void {
    this.#unload();
    this.#isOut = true;
    this.#around.onChange();
  }

  #unload(firstEnd?: string): void {
    clearTimeout(this.#wait);
    this.#firstEnd = firstEnd;
    this.#empty();
    if (this.isLeaving) return;
    const { hosts, refresh } = this.#around;
    if (!this.#loaded) {
      hosts.left(this, performance.now(), true);
      return;
    }
    const { frame, connection } = this.#loaded;
    this.#loaded = undefined;
    this.isLeaving = true;
    connection.close();
    const isWell = this.#length !== undefined && this.#waitingSince === undefined;
    leave(frame, refresh.slowness, (isEmpty) => {
      this.isLeaving = false;
      if (!isEmpty) hosts.spoil(this.url);
      hosts.left(this, performance.now(), isWell);
      if (this.#firstEnd === undefined) return;
      if (isEmpty) this.#tryAgain();
      // Its process may go on, and would get the new page, too.
      else this.#stopAll(this.#firstEnd);
    });
  }

  #tryAgain(): void {
    this.#length = undefined;
    this.#waitingSince = undefined;
    this.#said = undefined;
    this.#hasSpoken = false;
    this.#around.hosts.take(this);
    this.#loadInTurn();
  }

  /** Nothing of it is on the screen from now on. */
  #empty(): void {
    if (this.isFlowing) this.#emptySince = performance.now();
    this.#shown = undefined;
  }

  /** It has not been given up, so it has a process or will have one. */
  get isRunning(): boolean {
    return this.#end === undefined && !this.#isOut;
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

  show(frame: number, now: number): void {
    if (frame === this.#wanted) return;
    this.#wanted = frame;
    this.#ask(now);
  }

  #ask(now: number): void {
    if (this.#wanted === undefined || this.#asked === this.#wanted) return;
    this.#asked = this.#wanted;
    if (this.#length !== undefined) this.#waitingSince ??= now;
    this.#loaded?.connection.show(this.#asked);
  }

  /** Whether what is at its host keeps it from running. */
  #isInTheWay(now: number): boolean {
    const { hosts, refresh } = this.#around;
    if (!this.#loaded || this.#hasSpoken || this.#length !== undefined) return false;
    const isLate = now - this.#startedAt > SECOND_HAND_LIMIT_MS * refresh.slowness;
    return isLate && hosts.isSecondHand(this.url);
  }

  #lateness(now: number): string | undefined {
    if (!this.#loaded) return undefined;
    // Nobody waits for one that is not seen yet. When it is, its time starts anew.
    const slowness = this.#around.refresh.slowness * (this.#isSeen ? 1 : UNSEEN);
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

  /** The window was hidden until now, for so long. There a page draws nothing. */
  wake(now: number, away: number): void {
    const later = (since: number) => Math.min(now, since + away);
    this.#emptySince = later(this.#emptySince);
    this.#startedAt = later(this.#startedAt);
    if (this.#waitingSince !== undefined) this.#waitingSince = later(this.#waitingSince);
  }

  close(): void {
    this.#unload();
    this.element.remove();
  }
}
