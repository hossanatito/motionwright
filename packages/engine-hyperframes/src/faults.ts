import { setTimeout as sleep } from "node:timers/promises";
import type { CDPSession, Page, Protocol } from "puppeteer-core";
import { ADDED } from "./page.ts";
import { ADDRESS, type PageProblem } from "./problems.ts";

/** How long a promise that was rejected may still be caught once the work is done. */
const CATCH_LIMIT = 250;

/**
 * The scripts that fail in a page, as Chrome itself tells of them. The page cannot do that as well:
 * to it, what is wrong in a script from a file is a secret unless its tag says otherwise.
 *
 * A script that throws has failed. A promise that is rejected may only be early, as when two loads
 * start together and are awaited in turn, so it counts if nothing has caught it by the end.
 */
export class ScriptFaults {
  /** What the page is doing now, as a sentence on a script that fails meanwhile. */
  during = "One of the graphic's scripts failed as it started.";
  readonly #session: CDPSession;
  readonly #thrown: Fault[] = [];
  /** By the number Chrome gives each. */
  readonly #rejected = new Map<number, Fault>();

  private constructor(session: CDPSession) {
    this.#session = session;
    session.on("Runtime.exceptionThrown", ({ exceptionDetails }) => this.#add(exceptionDetails));
    session.on("Runtime.exceptionRevoked", ({ exceptionId }) => {
      this.#rejected.delete(exceptionId);
    });
  }

  static async watch(page: Page): Promise<ScriptFaults> {
    const session = await page.createCDPSession();
    const faults = new ScriptFaults(session);
    await session.send("Runtime.enable");
    return faults;
  }

  /** What Chrome has told so far, for when the page is stuck and can answer nothing more. */
  get known(): Fault[] {
    return [...this.#thrown, ...this.#rejected.values()];
  }

  /** The first script to have thrown, if one has. */
  async thrown(): Promise<Fault | undefined> {
    await this.answer();
    return this.#thrown[0];
  }

  /** All that is wrong when the work is done, after a moment for promises to be caught. */
  async all(): Promise<Fault[]> {
    await this.answer();
    const end = performance.now() + CATCH_LIMIT;
    while (this.#rejected.size > 0 && performance.now() < end) await sleep(10);
    return this.known;
  }

  /**
   * Resolves when the page answers, which it does not while a script runs. Chrome answers in turn,
   * so whatever happened before this has been told by then.
   */
  async answer(): Promise<void> {
    await this.#session.send("Runtime.evaluate", { expression: "0" });
  }

  #add(details: Protocol.Runtime.ExceptionDetails): void {
    const { text, exception, exceptionId } = details;
    const isRejection = text.startsWith("Uncaught (in promise)");
    const said = exception ? String(exception.description ?? exception.value) : text;
    // The description of an error goes on with its stack.
    const message = said
      .replace(/^Uncaught (\(in promise\) )?/, "")
      .replace(/\n {4}at [\s\S]*$/, "");
    if (message.startsWith("ResizeObserver loop") || isStop(message)) return;
    const problem: PageProblem = { kind: "script", message, ...placeOf(details, isRejection) };
    const fault = { problem, during: this.during };
    if (isRejection) this.#rejected.set(exceptionId, fault);
    else this.#thrown.push(fault);
  }
}

export interface Fault {
  problem: PageProblem;
  /** What the page was doing. */
  during: string;
}

/**
 * Whether this only says that something was stopped before its end. HyperFrames pauses every video,
 * which rejects the promise of a `play()` just before. The second is what a cancelled animation's
 * `finished` says, and the last a view transition that was skipped. The same as in page/start.js.
 */
const isStop = (message: string) =>
  /^AbortError: (The play\(\) request was interrupted|The user aborted a request|Transition was skipped)/.test(
    message,
  );

/** The nearest line of the graphic's own, rather than of what the plugin adds to its page. */
function placeOf(
  { stackTrace, url, lineNumber }: Protocol.Runtime.ExceptionDetails,
  isRejection: boolean,
): { url?: string; line?: number } {
  // A script that cannot be read has no stack. A promise without one is said to be at the page's
  // first line, wherever it was made.
  const frames = stackTrace?.callFrames ?? (isRejection ? [] : [{ url, lineNumber }]);
  const own = frames.find(
    ({ url }) => url?.startsWith(ADDRESS) && !url.startsWith(`${ADDRESS}${ADDED}/`),
  );
  return own ? { url: own.url, line: own.lineNumber + 1 } : {};
}
