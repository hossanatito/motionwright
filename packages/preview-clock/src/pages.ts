// All live pages share one process of the browser: when one never ends drawing, none of them goes
// on, and only a page that comes when all others are gone gets a new process. So when a page is
// late, all are taken away and tried again one by one, to find the one that is to blame.

/** A page that belongs to the group. */
export interface LivePage {
  readonly url: string;
  /** Its graphic is under the playhead. A page that is only near may well be slow. */
  readonly isSeen: boolean;
  /** It has drawn something at some time, so it is not likely to be the one to blame. */
  readonly hasDrawn: boolean;
  /** Since it was loaded it has answered all that it was asked. */
  readonly hasAnswered: boolean;
  /** Since when it owes an answer, if it does. */
  readonly waitingSince: number | undefined;
  /** What to tell the user if it has taken too long. */
  lateness(now: number): string | undefined;
  /** Loads it anew. It draws the frame that it owed or was at, and no other until it is let go. */
  load(now: number): void;
  letGo(now: number): void;
  unload(): void;
  /** It is not loaded again. The reason is for the user. */
  giveUp(reason: string): void;
}

/** So often in a row all pages may prove to be good before one is given up nevertheless. */
const MOST_ROUNDS = 3;
/** What is this long ago has nothing to do with it. */
const ROUNDS_LIMIT_MS = 120_000;

export class LivePages {
  readonly #pages = new Set<LivePage>();
  /** Those that were given up, by their addresses: they would stop the others again. */
  readonly #bad = new Map<string, string>();
  /** The page that is tried now. The others that are loaded stand still meanwhile. */
  #trying: LivePage | undefined;
  #waiting: LivePage[] = [];
  #rounds = 0;
  #lastRound = -Infinity;

  /** Loads the page as soon as it can be loaded. */
  join(page: LivePage, now: number): void {
    const reason = this.#bad.get(page.url);
    if (reason !== undefined) {
      page.giveUp(reason);
      return;
    }
    this.#pages.add(page);
    if (this.#trying) {
      this.#waiting.push(page);
      return;
    }
    page.load(now);
    page.letGo(now);
  }

  leave(page: LivePage, now: number): void {
    page.unload();
    this.#pages.delete(page);
    this.#waiting = this.#waiting.filter((one) => one !== page);
    // It may have stopped the others while it was tried.
    if (page === this.#trying) this.#startAnew(now);
  }

  /** Call it now and then, but only while the window is drawn. */
  check(now: number): void {
    const tried = this.#trying;
    if (tried) {
      const reason = tried.lateness(now);
      if (reason !== undefined) {
        this.#giveUp(tried, reason);
        this.#startAnew(now);
      } else if (tried.hasAnswered) this.#tryNext(now);
      return;
    }
    const isLate = (page: LivePage) => page.isSeen && page.lateness(now) !== undefined;
    if ([...this.#pages].some(isLate)) this.#tryAll(now);
  }

  #tryAll(now: number): void {
    // The one to blame was mostly the first not to answer. It comes last, as it takes longest.
    const rank = (page: LivePage) => (page.hasDrawn ? 0 : 1);
    const since = (page: LivePage) => page.waitingSince ?? now;
    const all = [...this.#pages].reverse();
    all.sort((a, b) => rank(a) - rank(b) || since(b) - since(a));
    const reasons = all.map((page) => page.lateness(now));
    const last = all.at(-1);
    const reason = reasons.at(-1) ?? reasons.find(Boolean);
    for (const page of all) page.unload();
    if (now - this.#lastRound > ROUNDS_LIMIT_MS) this.#rounds = 0;
    this.#lastRound = now;
    this.#rounds++;
    this.#waiting = all;
    if (last && reason !== undefined && (all.length === 1 || this.#rounds > MOST_ROUNDS)) {
      this.#waiting.pop();
      this.#giveUp(last, reason);
    }
    this.#tryNext(now);
  }

  /** Those that have proved to be good need not be tried again. */
  #startAnew(now: number): void {
    const good = [...this.#pages].filter((page) => !this.#waiting.includes(page));
    for (const page of good) page.unload();
    for (const page of good) page.load(now);
    this.#tryNext(now);
  }

  #giveUp(page: LivePage, reason: string): void {
    page.unload();
    this.#pages.delete(page);
    this.#bad.set(page.url, reason);
    this.#rounds = 0;
    page.giveUp(reason);
  }

  #tryNext(now: number): void {
    this.#trying = this.#waiting.shift();
    if (this.#trying) this.#trying.load(now);
    else for (const page of this.#pages) page.letGo(now);
  }
}
