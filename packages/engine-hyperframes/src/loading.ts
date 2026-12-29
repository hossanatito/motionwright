import type { Logger, Page } from "puppeteer-core";
import type { GraphicPage } from "./browser.ts";
import { ADDRESS } from "./problems.ts";

/** How far a file has got, by what Chrome says of it. */
const STEPS: Record<string, "asked" | "held" | "loaded"> = {
  "Network.requestWillBeSent": "asked",
  "Fetch.requestPaused": "held",
  "Network.loadingFinished": "loaded",
  "Network.loadingFailed": "loaded",
};
/** What Chrome says of the page itself. */
const MARKS = ["Page.frameNavigated", "Page.domContentEventFired", "Page.loadEventFired"];

/** How long a page may take to say how far it is, in milliseconds. One that is stuck never does. */
const ANSWER_LIMIT = 1000;

/**
 * Follows what Chrome says while a page loads, so that the log can tell what a page that took too
 * long was still waiting for. Puppeteer passes on only the requests that it can make sense of, and
 * keeps to itself what goes wrong with an answer. This names no file, as a name can be the user's.
 */
export class Loading {
  /** How many requests the plugin has answered. */
  answered = 0;
  #isOver = false;
  readonly #files = { asked: new Set(), held: new Set(), loaded: new Set() };
  readonly #marks = new Set<string>();
  #last = "nothing";
  #complaints = 0;
  readonly #began = performance.now();
  #lastAt = this.#began;

  /** `complain` gets what goes wrong inside Puppeteer meanwhile. */
  constructor(complain: (text: string) => void) {
    this.logger = (channel) => {
      if (channel === "puppeteer:error") {
        return (...said) => {
          if (this.#isOver) return;
          this.#complaints++;
          complain(said.map(String).join(" "));
        };
      }
      if (!channel.startsWith("puppeteer:protocol:RECV")) return undefined;
      return (said) => void (this.#isOver || this.#hear(String(said)));
    };
  }

  /** For `puppeteer.launch`. */
  readonly logger: Logger;

  /** From here on it costs nothing. */
  end(): void {
    this.#isOver = true;
  }

  #hear(text: string): void {
    const method = text.match(/^\{"method":"([\w.]+)"/)?.[1];
    if (!method) return;
    if (MARKS.includes(method)) this.#marks.add(method);
    const step = STEPS[method];
    if (step) {
      const { requestId, networkId, request } = JSON.parse(text).params;
      // What is inside the page already has an address too, and nobody has to answer it.
      if (request && !request.url.startsWith(ADDRESS)) return;
      const id = networkId ?? requestId;
      if (step === "loaded" && !this.#files.asked.has(id)) return;
      this.#files[step].add(id);
    }
    if (step || method.startsWith("Page.")) {
      this.#last = method;
      this.#lastAt = performance.now();
    }
  }

  /** What the page was waiting for, in the plugin's own words. `failed` scripts are known of. */
  async report(page: Page, during: string, failed: number): Promise<string> {
    const { asked, held, loaded } = this.#files;
    const { answered } = this;
    const seconds = (time: number) => ((time - this.#began) / 1000).toFixed(1);
    const [navigated, parsed, complete] = MARKS.map((mark) =>
      this.#marks.has(mark) ? "" : "not ",
    );
    const last = `The last that Chrome said was ${this.#last}, after ${seconds(this.#lastAt)} s`;
    return [
      `The graphic did not load in time, while ${during}`,
      `Of its files, ${asked.size} asked for, ${held.size} held, ${answered} answered, ${loaded.size} loaded or failed`,
      `${failed} ${failed === 1 ? "script" : "scripts"} had failed`,
      `Chrome has ${navigated}opened the page, ${parsed}read it, ${complete}finished loading it`,
      `${last}, and Puppeteer complained ${this.#complaints} times`,
      await stateOf(page),
    ].join(". ");
  }
}

async function stateOf(page: Page): Promise<string> {
  const asking = page.evaluate(() => {
    const { motionwright, document } = globalThis as unknown as Partial<GraphicPage> & {
      document: { readyState: string; hidden: boolean };
    };
    const hasStarted = typeof motionwright?.ready === "function";
    return { hasStarted, state: document.readyState, isHidden: document.hidden === true };
  });
  let timer: NodeJS.Timeout | undefined;
  const silence = new Promise<string>((done) => {
    timer = setTimeout(done, ANSWER_LIMIT, "The page does not answer");
  });
  const tell = ({ hasStarted, state, isHidden }: Awaited<typeof asking>) => {
    // A page can change what these answer, and its words are not for the log.
    const known = ["loading", "interactive", "complete"].find((name) => name === state);
    const start = `The page's own start has ${hasStarted ? "" : "not "}run`;
    return `${start}, and it is "${known ?? "unknown"}" and ${isHidden ? "hidden" : "visible"}`;
  };
  const answer = asking.then(tell, () => "The page cannot be asked");
  return Promise.race([answer, silence]).finally(() => clearTimeout(timer));
}
