import type { CDPSession, Page } from "puppeteer-core";
import { PlainError } from "./problems.ts";

/** Chrome replaces the program at once, but it takes a moment to see that the old one has gone. */
const UNTIL_SEEN = 250;
/** How long the last answer may take, as a Chrome that has just lost it can be slow to answer. */
const LAST_ANSWER = 1500;

export class PainterStopped extends PlainError {
  /** When that was seen, for the log. */
  readonly noticed: string;

  constructor(noticed: string) {
    super(
      "Chrome's drawing part stopped while this graphic was drawn. The graphic itself is probably all right. Try again.",
    );
    this.noticed = noticed;
  }
}

/**
 * Watches the program that draws for all of Chrome's pages, its "GPU process". If it ends, Chrome
 * starts another and says nothing, but what the page had put on a canvas is lost, and the frames
 * after that are empty until the page draws it again. The page is not asked, as it need not know.
 */
export class Painter {
  readonly #page: Page;
  #chrome?: CDPSession;
  /** What each has used of the processor, by its id. There is one, or two for a moment. */
  #known?: Map<number, number>;
  #hasStopped = false;
  /** The frame that is being drawn, if the graphic has got that far. */
  frame?: number;

  constructor(page: Page) {
    this.#page = page;
  }

  /** To be called before the graphic is opened, as it may draw while it loads. */
  async watch(): Promise<void> {
    // Nothing can be drawn without the program. This also gives a Chrome that cannot use this
    // computer's graphics card the time to find out, as it changes to another one then.
    await this.#page.screenshot();
    this.#known = await this.#look();
  }

  /**
   * Whether it has ended since `watch`. This is certain for a picture that has been taken before the
   * call: one that came after the end was drawn by the next program, which Chrome then tells of.
   */
  async hasStopped(): Promise<boolean> {
    const known = this.#known;
    if (!known) throw new Error("the painter is not watched");
    const now = await this.#look();
    // One that was not there at first may not be the first one either.
    if (known.size === 0 && now.size > 0) this.#hasStopped = true;
    for (const [id, used] of known) {
      const usedNow = now.get(id);
      // Less than before means another program that was given the same id.
      if (usedNow === undefined || usedNow < used) this.#hasStopped = true;
      else known.set(id, usedNow);
    }
    return this.#hasStopped;
  }

  /** The same when something has just failed, without a picture to go by. Never fails itself. */
  async mayHaveStopped(): Promise<boolean> {
    if (!this.#known) return false;
    let timer: NodeJS.Timeout | undefined;
    const pause = (time: number) =>
      new Promise<void>((done) => {
        clearTimeout(timer);
        timer = setTimeout(done, time);
      });
    // A Chrome that is stuck does not answer.
    const look = (time: number) => Promise.race([this.hasStopped().catch(() => {}), pause(time)]);
    try {
      await look(UNTIL_SEEN);
      if (!this.#hasStopped) await pause(UNTIL_SEEN);
      if (!this.#hasStopped) await look(LAST_ANSWER);
      // Not what a look said, as the first one may have been answered late.
      return this.#hasStopped;
    } finally {
      clearTimeout(timer);
    }
  }

  /** What was being done, for the log. */
  get when(): string {
    return this.frame === undefined ? "while it loaded" : `at frame ${this.frame}`;
  }

  /** What to stop with then. */
  get stopped(): PainterStopped {
    return new PainterStopped(this.when);
  }

  async #look(): Promise<Map<number, number>> {
    // Never detached, for the reason at `drawFrame`.
    this.#chrome ??= await this.#page.browser().target().createCDPSession();
    const { processInfo } = await this.#chrome.send("SystemInfo.getProcessInfo");
    const painters = processInfo.filter(({ type }) => type === "GPU");
    return new Map(painters.map(({ id, cpuTime }) => [id, cpuTime]));
  }
}
