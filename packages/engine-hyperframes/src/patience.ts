import type { EngineContext } from "@motionwright/engine-api";
import { PAGE_PROBLEMS } from "@motionwright/engine-api/problems";
import type { CDPSession, Page } from "puppeteer-core";
import type { GraphicPage } from "./browser.ts";
import type { ScriptFaults } from "./faults.ts";
import type { Loading } from "./loading.ts";
import { faultOfOurs, faultOfPage, type PageProblem, PlainError } from "./problems.ts";

/**
 * How long to wait, in milliseconds. A graphic has its time for each thing it does. The computer
 * has its own for all of the loading, and again for each frame, as its disk can be busy with other
 * work for most of a minute. `render` is for all the frames of one job that take it longer than a
 * graphic may take, as a long render of large pictures is slow in each frame and still good.
 * page/preview.js has the first two. Tests make them shorter.
 */
export const LIMITS = { graphic: 15_000, computer: 90_000, render: 300_000 };

const TICK = 100;
/** More than this between two ticks means that this program slept, and then nobody was slow. */
const LONGEST_TICK = 1000;
/** A page that has not answered for this long is stuck, and work that takes less is not looked at. */
const SILENCE = 1000;
/** How often to ask what the pages have used of the processor. */
const MEASURE_EVERY = 1000;
/** Chrome tells it at once, unless it stands still itself. */
const MEASURE_LIMIT = 2000;
/** The part of one processor that a running script uses at least, on a computer with much to do. */
const RUNNING = 0.03;
/** How long a page that was told to give up may take to say what it waited for. */
const LAST_WORDS = 1000;

export interface Waiting {
  /** For the log, in the plugin's own words. */
  during: string;
  /** What to say if the graphic takes too long. Without it, only the computer can. */
  late?: () => string | PageProblem;
  /** Whether the page can say what it waits for, as `ready` and `show` do. */
  canGiveUp?: boolean;
  /** Whether Chrome itself does the work, so that the graphic is slow only if a script runs. */
  isChromes?: boolean;
}

/**
 * Waits for a graphic, and tells one that never ends from a computer that is slow. It is the
 * computer's time while the page or a file that it asked for has not come. The exception is a page
 * that is busy with a script, as it cannot take the files: that is the graphic's time, like all the
 * rest. A page that stands still without using the processor waits for the computer as well.
 */
export class Patience {
  readonly #ctx: EngineContext;
  readonly #signal: AbortSignal;
  readonly #loading: Loading;
  /** The page's folder. */
  readonly #root: string;
  #page?: Page;
  #faults?: ScriptFaults;
  #doing: "load" | "draw" = "load";
  /** How much of its time the computer has used, in milliseconds. */
  #computer = 0;
  /** The same for all the frames so far, of each only what was too much. */
  #render = 0;
  /** When the question was asked that the page has not answered yet. */
  #askedAt?: number;
  #isRunning = false;
  #measured?: { at: number; used: number };
  /** When Chrome was asked for that, if it has not answered yet. */
  #measuringSince?: number;
  #chrome?: CDPSession;

  constructor(ctx: EngineContext, signal: AbortSignal, loading: Loading, root: string) {
    this.#ctx = ctx;
    this.#signal = signal;
    this.#loading = loading;
    this.#root = root;
  }

  /** From here on there is a page that can be stuck. */
  watch(page: Page, faults: ScriptFaults): void {
    this.#page = page;
    this.#faults = faults;
  }

  /** Gives the computer all its time again, for the next thing. */
  restart(doing: "load" | "draw"): void {
    this.#doing = doing;
    this.#computer = 0;
  }

  /** Rejects with a `GraphicFault` if the graphic takes too long, and another error if the computer does. */
  async wait<T>(step: Promise<T>, waiting: Waiting): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    let graphic = 0;
    const stop = () => clearInterval(timer);
    const tooLong = new Promise<"graphic" | "computer">((done) => {
      const began = performance.now();
      let last = began;
      timer = setInterval(() => {
        const now = performance.now();
        const passed = Math.min(now - last, LONGEST_TICK);
        last = now;
        if (this.#isComputers(waiting, now - began > SILENCE)) {
          this.#computer += passed;
          const isTooSlow = this.#computer > LIMITS.graphic;
          if (this.#doing === "draw" && isTooSlow) this.#render += passed;
        } else graphic += passed;
        if (this.#computer > LIMITS.computer || this.#render > LIMITS.render) done("computer");
        else if (graphic > LIMITS.graphic) done("graphic");
      }, TICK);
    });
    // The job's programs are ended then, which ends the step.
    this.#signal.addEventListener("abort", stop);
    if (this.#signal.aborted) stop();
    try {
      const first = await Promise.race([step.then((result) => ({ result })), tooLong]);
      if (typeof first === "object") return first.result;
      stop();
      await this.#log(waiting.during, graphic);
      if (first === "graphic" && waiting.canGiveUp) {
        const said = await this.#lastWords(step);
        if (said) return said.result;
      }
      throw await this.#failure(first, waiting);
    } finally {
      stop();
      this.#signal.removeEventListener("abort", stop);
    }
  }

  async #failure(whose: "graphic" | "computer", { late }: Waiting): Promise<PlainError> {
    const [fault] = this.#faults?.known ?? [];
    if (whose === "graphic" && late) {
      const said = late();
      return typeof said === "string" ? faultOfOurs(said) : faultOfPage(said, this.#root);
    }
    // One of its scripts has failed all the same, and that is of more use to know.
    if (fault) return faultOfPage(fault.problem, this.#root);
    return new PlainError(PAGE_PROBLEMS.tooBusy.replace("load", this.#doing));
  }

  async #log(during: string, graphic: number): Promise<void> {
    const seconds = (time: number) => `${(time / 1000).toFixed(1)} s`;
    const story = `The graphic did not ${this.#doing} in time, while ${during}, after ${seconds(graphic)} of its own time and ${seconds(this.#computer)} of the computer's`;
    const failed = this.#faults?.known.length ?? 0;
    const files = this.#loading.waitsFor;
    if (files.length > 0) this.#ctx.logGraphic(`Files that had not come: ${files.join(", ")}`);
    this.#ctx.log(await this.#loading.report(this.#page, story, failed));
  }

  /** Has the page end what it does, and answers with that if the page can still say it. */
  async #lastWords<T>(step: Promise<T>): Promise<{ result: T } | undefined> {
    const giving = this.#page?.evaluate(() =>
      (globalThis as unknown as GraphicPage).motionwright.giveUp(),
    );
    giving?.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const silence = new Promise<undefined>((done) => {
      timer = setTimeout(done, LAST_WORDS, undefined);
    });
    const said = step.then((result) => ({ result }));
    return Promise.race([said, silence]).finally(() => clearTimeout(timer));
  }

  /** Whose time this moment is. `isLong` says that it is worth asking the page. */
  #isComputers({ isChromes, late }: Waiting, isLong: boolean): boolean {
    if (!late || !this.#loading.isOpen || !this.#faults) return true;
    if (isLong && this.#isStuck(this.#faults)) return !this.#isScriptRunning;
    return isChromes || this.#loading.isWaiting;
  }

  /** What was measured last, unless Chrome has stopped answering too, as nothing is known then. */
  get #isScriptRunning(): boolean {
    const since = this.#measuringSince;
    return this.#isRunning && !(since && performance.now() - since > MEASURE_LIMIT);
  }

  /** Whether the page has stopped answering. Asks it all the while. */
  #isStuck(faults: ScriptFaults): boolean {
    const now = performance.now();
    if (this.#askedAt === undefined) {
      this.#askedAt = now;
      this.#isRunning = false;
      this.#measured = undefined;
      const answered = () => {
        this.#askedAt = undefined;
      };
      faults.answer().then(answered, answered);
      return false;
    }
    if (now - this.#askedAt < SILENCE) return false;
    if (this.#page) void this.#measure(this.#page);
    return true;
  }

  /** Finds out whether a script runs in a page that does not answer, by what the pages use. */
  async #measure(page: Page): Promise<void> {
    const last = this.#measured;
    if (this.#measuringSince || (last && performance.now() - last.at < MEASURE_EVERY)) return;
    this.#measuringSince = performance.now();
    try {
      // Never detached, for the reason at `drawFrame`.
      this.#chrome ??= await page.browser().target().createCDPSession();
      const { processInfo } = await this.#chrome.send("SystemInfo.getProcessInfo");
      const pages = processInfo.filter(({ type }) => type === "renderer");
      const used = pages.reduce((sum, { cpuTime }) => sum + cpuTime, 0) * 1000;
      const at = performance.now();
      this.#measured = { at, used };
      // A system that cannot tell says 0, or nothing.
      if (!(used > 0)) this.#isRunning = true;
      else if (last) this.#isRunning = (used - last.used) / (at - last.at) > RUNNING;
    } catch {
      this.#isRunning = true;
    } finally {
      this.#measuringSince = undefined;
    }
  }
}
