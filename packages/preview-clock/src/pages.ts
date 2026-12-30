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
