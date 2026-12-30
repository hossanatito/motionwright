// The live pages of graphics. Each is a site of its own, so the browser gives it a process of its own:
// one that never ends drawing stops no other. But each process takes its share of the memory.

/**
 * So many graphics are live at once. The others wait for their renders. Measured with Chrome on Linux
 * and the graphics that come with the app, one takes about 40 MB, and six about 250 MB.
 * While one of them changes, there is a page more for a moment: the old look stays until the new one can be
 * seen.
 */
export const MOST_PAGES = 6;

/** A graphic near the playhead. */
export interface Candidate {
  /** The playhead is on it. */
  isCovered: boolean;
  /** Its page is there already. */
  hasPage: boolean;
  /** How many frames it is until the playhead gets there. */
  wait: number;
}

/** Which graphics may have a page: those that are seen come first, then those that will be soon. */
export function chooseLive<One extends Candidate>(all: One[], most = MOST_PAGES): Set<One> {
  const ranked = [...all].sort(
    (a, b) =>
      Number(b.isCovered) - Number(a.isCovered) ||
      // One that is on the screen does not go for another.
      (a.isCovered ? Number(b.hasPage) - Number(a.hasPage) : a.wait - b.wait),
  );
  return new Set(ranked.slice(0, most));
}

/**
 * A page that was too late has one more try. The next time it is too late counts as the first again if it
 * has answered for so long. One that hangs now and then costs little of the processor that way.
 */
const TRY_IS_PAST_MS = 5 * 60_000;

/**
 * Pages that did not answer in time, by their addresses. After the second try none is loaded again. A
 * changed graphic has another address.
 */
export class StoppedPages {
  readonly #reasons = new Map<string, string>();
  /** Those on their second try, and since when each has answered. */
  readonly #secondTries = new Map<string, number | undefined>();

  /** Call it when a page is too late. The computer may have held it up. */
  mayTryAgain(url: string, now: number): boolean {
    const isPast = now - (this.#secondTries.get(url) ?? now) > TRY_IS_PAST_MS;
    if (this.#secondTries.has(url) && !isPast) return false;
    this.#secondTries.set(url, undefined);
    return true;
  }

  /** A page has drawn what it was asked for. */
  answered(url: string, now: number): void {
    if (this.#secondTries.has(url)) this.#secondTries.set(url, this.#secondTries.get(url) ?? now);
  }

  add(url: string, reason: string): void {
    this.#reasons.set(url, reason);
  }

  /** What to tell the user, if it is one of them. */
  reasonOf(url: string): string | undefined {
    return this.#reasons.get(url);
  }
}

/**
 * Another page of a host does not come sooner after the last one. It would get that one's process if
 * the browser has not ended it yet, and then not run if that one hung.
 */
const REST_MS = 1000;
/** So often a page asks whether those before it are gone. */
const ASK_EVERY_MS = 50;

interface HostedPage {
  readonly url: string;
  /** It is on its way out. */
  readonly isLeaving: boolean;
  /** Takes its frame away for good. */
  giveWay(): void;
  /** The same, and says why. */
  giveUp(reason: string): void;
  /** Takes its frame away, and loads it once more. */
  loadAgain(reason: string): void;
}

interface Host {
  url: string;
  /** The address before this one. */
  former?: string;
  /** Also those that are leaving. */
  pages: Set<HostedPage>;
  /** When the last page went. */
  goneAt: number;
  /** When the last one went that a page at this address must not follow at once. */
  restsFrom: number;
}

/**
 * Which pages each host has on the stage. The app has only so many hosts, and gives them out again one
 * day. The last page is mostly long gone by then, but an old look stays until a newer one can be
 * shown, and while the user drags a slider for long that can be many hosts later.
 */
export class Hosts {
  readonly #hosts = new Map<string, Host>();
  /** Those where a page hung, with the address that may still use it, if any. */
  readonly #spoilt = new Map<string, string | undefined>();

  /** Call it for each new page. Pages at other addresses of its host give way. */
  take(page: HostedPage): void {
    const { host } = new URL(page.url);
    // An address that is the page itself has none.
    if (host === "") return;
    const here = this.#hosts.get(host);
    if (!here) {
      const never = Number.NEGATIVE_INFINITY;
      const pages = new Set([page]);
      this.#hosts.set(host, { url: page.url, pages, goneAt: never, restsFrom: never });
      return;
    }
    if (here.url !== page.url) {
      [here.former, here.url, here.restsFrom] = [here.url, page.url, here.goneAt];
      for (const other of [...here.pages]) if (other.url !== page.url) other.giveWay();
    }
    here.pages.add(page);
  }

  /** A page and the others of its address. They share a process: if one hangs, so do all. */
  allLike(page: HostedPage): Set<HostedPage> {
    const here = this.#hosts.get(new URL(page.url).host);
    return new Set([page, ...(here?.url === page.url ? here.pages : [])]);
  }

  /** How long a page has to wait before it is loaded. Then ask again, until it is 0. */
  waitOf(page: HostedPage, now: number, slowness: number): number {
    const here = this.#hosts.get(new URL(page.url).host);
    if (!here) return 0;
    const others = [...here.pages].filter((one) => one !== page);
    if (others.some((one) => one.isLeaving || one.url !== page.url)) return ASK_EVERY_MS;
    return Math.max(0, here.restsFrom + REST_MS * slowness - now);
  }

  /** Another page was at its host before. */
  isSecondHand(url: string): boolean {
    const here = this.#hosts.get(new URL(url).host);
    return here?.url === url && here.former !== undefined;
  }

  /**
   * A page hung there. If its process should go on all the same, no other page of that host would ever
   * run. The app has 256 hosts, so there are enough others, and a graphic that gets a spoilt one waits
   * for its render. Only the page itself may still come back, if `except` names it.
   */
  spoil(url: string, except?: string): void {
    const { host } = new URL(url);
    if (host !== "") this.#spoilt.set(host, except);
  }

  /** A page never said a word there, and the one before it is to blame. */
  blameFormer(url: string): void {
    const { former } = this.#hosts.get(new URL(url).host) ?? {};
    if (former !== undefined) this.spoil(former, former);
  }

  /** Another page hung at the host of this one. */
  isSpoilt(url: string): boolean {
    const { host } = new URL(url);
    return this.#spoilt.has(host) && this.#spoilt.get(host) !== url;
  }

  /** Call it when a page is gone. `isWell` says that it did not hang, as far as one can know. */
  left(page: HostedPage, now: number, isWell: boolean): void {
    const here = this.#hosts.get(new URL(page.url).host);
    if (!here?.pages.delete(page)) return;
    here.goneAt = now;
    // The same page may come back at once, and get the same process.
    if (page.url !== here.url || !isWell) here.restsFrom = now;
  }
}

/** Those of the app. A host stays spoilt when the user opens another project, and with it another stage. */
export const appHosts = new Hosts();
