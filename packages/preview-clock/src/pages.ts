// The live pages of graphics. Each is a site of its own, so the browser gives it a process of its own:
// one that never ends drawing stops no other. But each process takes its share of the memory.

/**
 * So many graphics are live at once. The others wait for their renders. Measured with Chrome on Linux
 * and the graphics that come with the app, one takes about 40 MB, and six about 250 MB.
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
 * Pages that did not answer in time, by their addresses. None is loaded again: the browser can keep
 * its process for a while, and would load the page into it. A changed graphic has another address.
 */
export class StoppedPages {
  readonly #reasons = new Map<string, string>();

  add(url: string, reason: string): void {
    this.#reasons.set(url, reason);
  }

  /** What to tell the user, if it is one of them. */
  reasonOf(url: string): string | undefined {
    return this.#reasons.get(url);
  }
}

/**
 * A page that hung keeps the process of its host for a moment after its frame is gone, and the browser
 * would load the next page of that host into it. Chrome needed between 0.5 and 0.7 seconds to end one
 * that hung. WebView2 has not been measured, so do not make this shorter.
 */
const REST_MS = 1000;

interface HostedPage {
  readonly url: string;
  /** Takes its frame away for good. */
  giveWay(): void;
}

interface Host {
  url: string;
  /** The address before this one. */
  former?: string;
  pages: Set<HostedPage>;
  /** When the last of them went. */
  goneAt: number;
  /** When it was free of the pages at its last address. */
  freeAt: number;
}

/**
 * Which pages each host has on the stage. The app has only so many hosts, and gives them out again one
 * day. The last page is mostly long gone by then, but an old look stays until a newer one can be
 * shown, and while the user drags a slider for long that can be many hosts later.
 */
export class Hosts {
  readonly #hosts = new Map<string, Host>();
  /** Those where a page hung, with its address. */
  readonly #spoilt = new Map<string, string>();

  /**
   * Call it before a page is loaded. Pages at other addresses of its host give way. Answers with how
   * long to wait.
   */
  take(page: HostedPage, now: number, slowness: number): number {
    const { host } = new URL(page.url);
    // An address that is the page itself has none.
    if (host === "") return 0;
    let here = this.#hosts.get(host);
    if (here?.url !== page.url) {
      for (const other of [...(here?.pages ?? [])]) {
        other.giveWay();
        this.left(other, now);
      }
      const { goneAt = Number.NEGATIVE_INFINITY, url: former } = here ?? {};
      const freeAt = goneAt + REST_MS * slowness;
      here = { url: page.url, ...(former && { former }), pages: new Set(), goneAt, freeAt };
      this.#hosts.set(host, here);
    }
    here.pages.add(page);
    return Math.max(0, here.freeAt - now);
  }

  /** Another page was at its host before. */
  isSecondHand(url: string): boolean {
    const here = this.#hosts.get(new URL(url).host);
    return here?.url === url && here.former !== undefined;
  }

  /**
   * A page hung there. On Windows and the Mac its process can go on after its frame is gone, and then
   * no other page of that host would ever run. The app has 256 hosts, so there are enough others, and
   * a graphic that gets a spoilt one waits for its render.
   */
  spoil(url: string): void {
    const { host } = new URL(url);
    if (host !== "") this.#spoilt.set(host, url);
  }

  /** A page never said a word there, and the one before it is to blame. */
  blameFormer(url: string): void {
    const { former } = this.#hosts.get(new URL(url).host) ?? {};
    if (former !== undefined) this.spoil(former);
  }

  /** Another page hung at the host of this one. */
  isSpoilt(url: string): boolean {
    const culprit = this.#spoilt.get(new URL(url).host);
    return culprit !== undefined && culprit !== url;
  }

  /** Call it when the frame of a page is gone. */
  left(page: HostedPage, now: number): void {
    const here = this.#hosts.get(new URL(page.url).host);
    if (here?.pages.delete(page)) here.goneAt = now;
  }
}

/** Those of the app. A host stays spoilt when the user opens another project, and with it another stage. */
export const appHosts = new Hosts();
