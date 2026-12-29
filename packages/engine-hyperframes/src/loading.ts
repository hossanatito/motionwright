import type { Logger, Page } from "puppeteer-core";
import type { GraphicPage } from "./browser.ts";
import { ADDRESS } from "./problems.ts";

/** How far a file has got. A `begun` one has been told of by the page's own part of Chrome. */
type Step = "held" | "begun" | "loaded";
const STEPS: Record<string, "asked" | Step> = {
  "Network.requestWillBeSent": "asked",
  "Fetch.requestPaused": "held",
  "Network.responseReceived": "begun",
  "Network.loadingFinished": "loaded",
  "Network.loadingFailed": "loaded",
};
interface Asked {
  url: string;
  /** What Chrome takes it for, as `Script` or `Image`. */
  type: string;
  heardAt: number;
  /** Not there if Chrome held it for an answer without having said that the page asked. */
  askedAt?: number;
  times: Record<Step | "answered", number>;
}
/** What Chrome says of the page itself. */
const MARKS = ["Page.frameNavigated", "Page.domContentEventFired", "Page.loadEventFired"];

/** How long each question to a Chrome that is stuck may take, in milliseconds. */
const ANSWER_LIMIT = 1500;
/** How long a file may take and still count as nothing to wait for, in milliseconds. */
const AT_ONCE = 250;
/** Enough files to see what is wrong. */
const MOST_FILES = 8;

/**
 * Follows what Chrome says while a page loads, so that the log can tell what a page that took too
 * long was still waiting for. Puppeteer passes on only the requests that it can make sense of, and
 * keeps to itself what goes wrong with an answer. This names no file, as a name can be the user's.
 */
export class Loading {
  #isOver = false;
  /** The graphic's files, by the number Chrome gives each request. */
  readonly #files = new Map<string, Asked>();
  readonly #marks = new Set<string>();
  #last = "nothing";
  #complaints = 0;
  readonly #began = performance.now();
  #lastAt = this.#began;
  #openedAt = this.#began;
  /** Chrome's own program, from when it was started. */
  #program?: { id: number; at: number };
  /** When it was first asked something, which takes its address, and when it last answered. */
  #reachedAt?: number;
  #answeredAt?: number;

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
      if (channel === "puppeteer:browsers:launcher") {
        return (said) => {
          const id = Number(String(said).match(/^Launched (\d+)$/)?.[1]);
          if (id > 0) this.#program = { id, at: performance.now() };
        };
      }
      if (channel.startsWith("puppeteer:protocol:SEND")) {
        return () => {
          this.#reachedAt ??= performance.now();
        };
      }
      if (!channel.startsWith("puppeteer:protocol:RECV")) return undefined;
      return (said) => {
        if (this.#isOver) return;
        this.#answeredAt = performance.now();
        this.#hear(String(said));
      };
    };
  }

  /** For `puppeteer.launch`. */
  readonly logger: Logger;

  /** From here on it costs nothing. */
  end(): void {
    this.#isOver = true;
  }

  /** The page is about to be opened. What Chrome said of the empty page before it is no news. */
  start(): void {
    this.#marks.clear();
    this.#openedAt = performance.now();
  }

  /** Whether Chrome has come to the graphic's page. */
  get isOpen(): boolean {
    return this.#marks.has("Page.frameNavigated");
  }

  /**
   * Whether a file that the page asked for has not come. One that comes at once does not count, or a
   * script that asks for one after another would never be waited for itself.
   */
  get isWaiting(): boolean {
    const now = performance.now();
    return this.#unfinished.some(({ heardAt }) => now - heardAt > AT_ONCE);
  }

  /** The addresses of the files that have not come, which can hold the user's words. */
  get waitsFor(): string[] {
    return this.#unfinished.map(({ url }) => url);
  }

  get #unfinished(): Asked[] {
    // Chrome never says that a video has loaded, as it reads only as much as it needs.
    return [...this.#files.values()].filter(
      ({ type, times }) => times.loaded === 0 && !(type === "Media" && times.begun > 0),
    );
  }

  /** The plugin has answered a request. */
  answer(address: string): void {
    const [url] = address.split("#");
    const same = [...this.#files.values()].filter((file) => file.url === url);
    // What is not the graphic's is refused, and not counted.
    const file = same.find(({ times }) => times.answered < times.held) ?? same[0];
    if (file) file.times.answered++;
  }

  #hear(text: string): void {
    const method = text.match(/^\{"method":"([\w.]+)"/)?.[1];
    if (!method) return;
    if (MARKS.includes(method)) this.#marks.add(method);
    const step = STEPS[method];
    if (step) {
      const { requestId, networkId, request, type, resourceType } = JSON.parse(text).params;
      const id: string = networkId ?? requestId;
      let file = this.#files.get(id);
      if (!file) {
        // What is inside the page already has an address too, and nobody has to answer it.
        if (!request?.url.startsWith(ADDRESS)) return;
        const times = { held: 0, answered: 0, begun: 0, loaded: 0 };
        const heardAt = performance.now();
        file = { url: request.url, type: type ?? resourceType, heardAt, times };
        this.#files.set(id, file);
      }
      if (step === "asked") file.askedAt ??= performance.now();
      else file.times[step]++;
    }
    if (step || method.startsWith("Page.")) {
      this.#last = method;
      this.#lastAt = performance.now();
    }
  }

  /**
   * What the page was waiting for, in the plugin's own words. `story` says what was being done, and
   * `failed` how many scripts are known to have failed. Before there is a page, it says how far
   * Chrome got.
   */
  async report(page: Page | undefined, story: string, failed: number): Promise<string> {
    const seconds = (time: number) => `${((time - this.#began) / 1000).toFixed(1)} s`;
    if (!page) return `${story}. ${this.#start(seconds)}`;
    const files = [...this.#files.values()];
    const count = (step: keyof Asked["times"], least = 1) =>
      files.filter(({ times }) => times[step] >= least).length;
    const asked = files.filter(({ askedAt }) => askedAt !== undefined).length;
    const [navigated, parsed, complete] = MARKS.map((mark) =>
      this.#marks.has(mark) ? "" : "not ",
    );
    const describe = ({ type, askedAt, times }: Asked) => {
      const steps = (["held", "answered", "begun"] as const)
        .filter((step) => times[step] > 0)
        .map((step) => (times[step] > 1 ? `${step} ${times[step]} times` : step));
      const start =
        askedAt === undefined ? "never asked for" : `asked for after ${seconds(askedAt)}`;
      return `${type} (${[start, ...steps].join(", ")})`;
    };
    const waiting = this.#unfinished;
    const named = waiting.slice(0, MOST_FILES).map(describe);
    if (waiting.length > MOST_FILES) named.push("and more");
    const said = [
      story,
      `The page was asked for after ${seconds(this.#openedAt)}`,
      `Of its files, ${asked} asked for, ${count("held")} held, ${count("answered")} answered, ${count("loaded")} loaded or failed, ${count("held", 2)} held more than once`,
      `${waiting.length} not loaded${named.length > 0 ? `: ${named.join(", ")}` : ""}`,
      `${failed} ${failed === 1 ? "script" : "scripts"} had failed`,
      `Chrome has ${navigated}opened the page, ${parsed}read it, ${complete}finished loading it`,
      `The last that Chrome said was ${this.#last}, after ${seconds(this.#lastAt)}, and Puppeteer complained ${this.#complaints} times`,
    ];
    // Asked at once, as each may take its whole time.
    return [...said, ...(await Promise.all([pageOf(page), networkOf(page), versionOf(page)]))].join(
      ". ",
    );
  }

  #start(seconds: (time: number) => string): string {
    if (!this.#program) return "Chrome's program had not been started";
    const { id, at } = this.#program;
    const program = `Chrome's program was started after ${seconds(at)} and ${isThere(id) ? "is still there" : "has ended"}`;
    if (this.#reachedAt === undefined) return `${program}. It never said where it can be reached`;
    const answered =
      this.#answeredAt === undefined
        ? "has not answered"
        : `last answered after ${seconds(this.#answeredAt)}`;
    return `${program}. It could be reached after ${seconds(this.#reachedAt)} and ${answered}`;
  }
}

function isThere(program: number): boolean {
  try {
    return process.kill(program, 0);
  } catch {
    return false;
  }
}

async function pageOf(page: Page): Promise<string> {
  const asking = page.evaluate(() => {
    const { motionwright, document } = globalThis as unknown as Partial<GraphicPage> & {
      document: { readyState: string; hidden: boolean };
    };
    const hasStarted = typeof motionwright?.ready === "function";
    return { hasStarted, state: document.readyState, isHidden: document.hidden === true };
  });
  const tell = ({ hasStarted, state, isHidden }: Awaited<typeof asking>) => {
    // A page can change what these answer, and its words are not for the log.
    const known = ["loading", "interactive", "complete"].find((name) => name === state);
    const start = `The page's own start has ${hasStarted ? "" : "not "}run`;
    return `${start}, and it is "${known ?? "unknown"}" and ${isHidden ? "hidden" : "visible"}`;
  };
  return ask(asking.then(tell), "The page");
}

/** Chrome loads in a program of its own, which also keeps the cookies. A page has none here. */
async function networkOf(page: Page): Promise<string> {
  const asking = async () => {
    const session = await page.createCDPSession();
    await session.send("Network.getCookies");
    return "Chrome's network part answers";
  };
  return ask(asking(), "Chrome's network part");
}

async function versionOf(page: Page): Promise<string> {
  const version = page.browser().version();
  return ask(
    version.then((version) => `This is ${version}`),
    "Chrome",
  );
}

/** Never rejects and never takes long, as what went wrong before is what matters. */
async function ask(asking: Promise<string>, who: string): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const silence = new Promise<string>((done) => {
    timer = setTimeout(done, ANSWER_LIMIT, `${who} does not answer`);
  });
  const answer = asking.catch(() => `${who} cannot be asked`);
  return Promise.race([answer, silence]).finally(() => clearTimeout(timer));
}
