import type { CDPSession, Page } from "puppeteer-core";
import { PlainError } from "./problems.ts";

/** Chrome replaces the program at once, but it takes a moment to see that the old one has gone. */
const UNTIL_SEEN = 250;
/** How long the last answer may take, as a Chrome that has just lost it can be slow to answer. */
const LAST_ANSWER = 1500;
/** How long to wait for one of two to go, and how long between two looks. */
const SETTLING = 5000;
const BETWEEN = 100;

/**
 * What each such program has used of the processor, in seconds, by its id. That is for the log alone.
 * Less than before does not mean another program with the same id: Chrome on Windows begins to
 * measure in another way as soon as it can, which can take any number of looks, and says 0 where it
 * cannot measure at all. And that a program gets the id of the one before it is rare.
 */
type Seen = Map<number, number>;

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
  readonly #log: (text: string) => void;
  #chrome?: CDPSession;
  /** What was there at first, and what was seen last. */
  #first?: Seen;
  #last: Seen = new Map();
  /** Those of the first ones that were missing at some look. */
  readonly #gone = new Set<number>();
  /** What was seen when it had ended. */
  #after?: Seen;
  /** The frame that is being drawn, if the graphic has got that far. */
  frame?: number;

  constructor(page: Page, log: (text: string) => void) {
    this.#page = page;
    this.#log = log;
  }

  /** To be called before the graphic is opened, as it may draw while it loads. */
  async watch(): Promise<void> {
    // Nothing can be drawn without the program. This also gives a Chrome that cannot use this
    // computer's graphics card the time to find out, as it changes to another one then.
    const look = async () => {
      await this.#page.screenshot();
      this.#first = await this.#look();
      this.#last = this.#first;
    };
    await look();
    // Of two, one is on its way out or only looks at the graphics card. Its end is no news.
    const areTwo = () => this.#last.size > 1;
    await this.#lookWhile(areTwo, look, "more than one drawing part at the start");
  }

  /**
   * Whether it has ended since `watch`. This is certain for a picture that has been taken before the
   * call: one that came after the end was drawn by the next program, which Chrome then tells of.
   */
  async hasStopped(): Promise<boolean> {
    const first = this.#first;
    if (!first) throw new Error("the painter is not watched");
    const now = await this.#look();
    if (this.#after) return true;
    const ids = [...first.keys()];
    const left = ids.filter((id) => now.has(id) && !this.#gone.has(id));
    const isNew = [...now.keys()].some((id) => this.#isNew(id));
    for (const id of ids) if (!now.has(id)) this.#gone.add(id);
    // If there were two at first, one may go. But if a new one comes too, it was the one that draws.
    // And one that was not there at first may not be the first one either.
    if (left.length === 0 && now.size + first.size > 0) this.#after = now;
    else if (left.length < ids.length && isNew) this.#after = now;
    else this.#last = now;
    return this.#after !== undefined;
  }

  /**
   * The same after the last picture, when no other look follows. If a new one is there beside the
   * first, the first may be on its way out, and the picture may be the new one's. So this looks until
   * one of them has gone. One that ends does not take long, so if both stay, the first works on.
   */
  async hasStoppedAtLast(): Promise<boolean> {
    const isBeside = () => !this.#after && [...this.#last.keys()].some((id) => this.#isNew(id));
    const look = () => this.hasStopped();
    await this.#lookWhile(
      isBeside,
      look,
      "another drawing part beside the first one at the last picture",
    );
    return this.#after !== undefined;
  }

  /** The same when something has just failed, without a picture to go by. Never fails itself. */
  async mayHaveStopped(): Promise<boolean> {
    if (!this.#first) return false;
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
      if (!this.#after) await pause(UNTIL_SEEN);
      if (!this.#after) await look(LAST_ANSWER);
      // Not what a look said, as the first one may have been answered late.
      return this.#after !== undefined;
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
    const [first, last, after] = [this.#first, this.#last, this.#after].map(inWords);
    return new PainterStopped(
      `${this.when}. At first there was ${first}, last ${last}, and then ${after}`,
    );
  }

  /** Whether it was not there at first. One that went and is there again only has the same id. */
  #isNew(id: number): boolean {
    return !this.#first?.has(id) || this.#gone.has(id);
  }

  /** Looks again while there are two, but not for ever. The log says so, as it takes time. */
  async #lookWhile(areTwo: () => boolean, look: () => Promise<unknown>, what: string) {
    if (!areTwo()) return;
    const before = inWords(this.#last);
    const began = performance.now();
    while (areTwo() && performance.now() - began <= SETTLING) {
      await new Promise((done) => setTimeout(done, BETWEEN));
      await look();
    }
    const took = ((performance.now() - began) / 1000).toFixed(1);
    const now = inWords(this.#after ?? this.#last);
    this.#log(`Chrome had ${what}: ${before}. After ${took} s there was ${now}`);
  }

  async #look(): Promise<Seen> {
    // Never detached, for the reason at `drawFrame`.
    this.#chrome ??= await this.#page.browser().target().createCDPSession();
    const { processInfo } = await this.#chrome.send("SystemInfo.getProcessInfo");
    const painters = processInfo.filter(({ type }) => type === "GPU");
    return new Map(painters.map(({ id, cpuTime }) => [id, cpuTime]));
  }
}

/** For the log. The ids tell a program that ended from one that Chrome only has beside it. */
function inWords(seen: Seen | undefined): string {
  const each = [...(seen ?? [])].map(([id, used]) => `${id} (${used} s used)`);
  return each.join(" and ") || "none";
}
