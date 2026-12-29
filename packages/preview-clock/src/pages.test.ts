import { describe, expect, test } from "vitest";
import { type LivePage, LivePages } from "./pages.ts";

const LIMIT = 5000;

/** The process that all loaded pages share, and the time in it. */
class Browser {
  now = 0;
  readonly loaded = new Set<Page>();
  isStuck = false;
  readonly group = new LivePages();
  /** What was loaded and given up, in that order. */
  readonly log: string[] = [];

  /** All that the pages do in this time, looked at four times a second. */
  pass(ms: number): void {
    for (const end = this.now + ms; this.now < end; this.now += 250) {
      for (const page of this.loaded) page.work();
      this.group.check(this.now);
    }
  }
}

/** A page that stops at a frame for good, and with it all that are loaded then or later. */
class Page implements LivePage {
  isSeen = true;
  hasDrawn = false;
  waitingSince: number | undefined;
  hasAnswered = false;
  wanted = 0;
  shown: number | undefined;
  end: string | undefined;
  #isHeld = false;
  #asked = 0;
  readonly url: string;
  readonly #browser: Browser;
  readonly #stopsAt: () => number;

  constructor(browser: Browser, url: string, stopsAt: number | (() => number) = Infinity) {
    this.url = url;
    this.#browser = browser;
    this.#stopsAt = typeof stopsAt === "number" ? () => stopsAt : stopsAt;
    browser.group.join(this, browser.now);
  }

  show(frame: number): void {
    this.wanted = frame;
    if (!this.#isHeld) this.#ask();
  }

  #ask(): void {
    if (this.shown === this.wanted) return;
    this.waitingSince ??= this.#browser.now;
    this.#asked = this.wanted;
  }

  work(): void {
    if (this.#browser.isStuck || this.waitingSince === undefined) return;
    if (this.#asked >= this.#stopsAt()) {
      this.#browser.isStuck = true;
      return;
    }
    this.shown = this.#asked;
    this.hasDrawn = true;
    this.hasAnswered = true;
    this.waitingSince = undefined;
  }

  lateness(now: number): string | undefined {
    return now - (this.waitingSince ?? now) > LIMIT ? "late" : undefined;
  }

  load(now: number): void {
    this.#browser.log.push(this.url);
    this.#browser.loaded.add(this);
    this.#isHeld = true;
    this.hasAnswered = false;
    this.waitingSince = now;
  }

  letGo(now: number): void {
    this.#isHeld = false;
    if (this.waitingSince !== undefined) this.waitingSince = now;
    this.#ask();
  }

  unload(): void {
    const { loaded } = this.#browser;
    loaded.delete(this);
    // The process ends with the last page in it, and not before.
    if (loaded.size === 0) this.#browser.isStuck = false;
    this.shown = undefined;
    this.waitingSince = undefined;
  }

  giveUp(reason: string): void {
    this.#browser.log.push(`not ${this.url}`);
    this.end = reason;
  }
}

function open() {
  const browser = new Browser();
  const page = (url: string, stopsAt?: number | (() => number)) => new Page(browser, url, stopsAt);
  return { browser, page };
}

describe("a page that never ends drawing", () => {
  test("is found and given up, and the others draw again", () => {
    const { browser, page } = open();
    const [a, bad, c] = [page("a"), page("bad", 10), page("c")];
    browser.pass(500);
    expect([a.shown, bad.shown, c.shown]).toEqual([0, 0, 0]);
    for (const one of [a, bad, c]) one.show(10);
    browser.pass(20_000);
    expect([a.shown, a.end, c.shown, c.end]).toEqual([10, undefined, 10, undefined]);
    expect(bad.end).toBe("late");
    expect(browser.loaded).toEqual(new Set([a, c]));
  });

  test("lets the good ones draw while it is still being looked for", () => {
    const { browser, page } = open();
    const bad = page("bad", 0);
    const good = page("good");
    browser.pass(LIMIT + 1500);
    expect(good.shown).toBe(0);
    expect(bad.end).toBeUndefined();
    browser.pass(LIMIT + 1000);
    expect([good.shown, bad.end]).toEqual([0, "late"]);
  });

  test("is found among several, and so is the next", () => {
    const { browser, page } = open();
    const pages = [page("a", 0), page("b"), page("c", 0), page("d")];
    browser.pass(40_000);
    expect(pages.map(({ end }) => end)).toEqual(["late", undefined, "late", undefined]);
    expect(pages.map(({ shown }) => shown)).toEqual([undefined, 0, undefined, 0]);
  });

  test("is not tried once more if it is the only one", () => {
    const { browser, page } = open();
    page("bad", 0);
    browser.pass(20_000);
    expect(browser.log).toEqual(["bad", "not bad"]);
  });

  test("is not loaded again when its clip comes back", () => {
    const { browser, page } = open();
    const good = page("good");
    browser.group.leave(page("bad", 0), browser.now);
    browser.pass(1000);
    const bad = page("bad", 0);
    browser.pass(20_000);
    browser.group.leave(bad, browser.now);
    const { length } = browser.log;
    expect(page("bad", 0).end).toBe("late");
    good.show(7);
    browser.pass(500);
    expect(good.shown).toBe(7);
    expect(browser.log.slice(length)).toEqual(["not bad"]);
  });

  test("does no harm to a page that comes meanwhile, or to those that go", () => {
    const { browser, page } = open();
    const [gone, bad] = [page("gone"), page("bad", 0)];
    browser.pass(LIMIT + 1000);
    const late = page("new");
    browser.group.leave(gone, browser.now);
    browser.pass(20_000);
    expect([late.shown, late.end, bad.end]).toEqual([0, undefined, "late"]);
    expect(browser.loaded).toEqual(new Set([late]));
  });

  test("that is closed while it is tried leaves the others going", () => {
    const { browser, page } = open();
    const [good, bad] = [page("good"), page("bad", 0)];
    browser.pass(LIMIT + 1500);
    browser.group.leave(bad, browser.now);
    good.show(3);
    browser.pass(1000);
    expect([good.shown, good.end]).toEqual([3, undefined]);
  });

  test("is left alone while nobody sees that it is late", () => {
    const { browser, page } = open();
    const bad = page("bad", 0);
    bad.isSeen = false;
    browser.pass(20_000);
    expect(browser.log).toEqual(["bad"]);
  });
});

describe("a page that stops only now and then", () => {
  test("is given up when it has stopped too often", () => {
    const { browser, page } = open();
    // It draws every frame that is tried again, and stops at each new one.
    let isNew = false;
    const [good, bad] = [page("good"), page("bad", () => (isNew ? 0 : Infinity))];
    for (const frame of [1, 2, 3, 4]) {
      browser.pass(1000);
      isNew = true;
      bad.show(frame);
      browser.pass(500);
      good.show(frame);
      browser.pass(LIMIT);
      isNew = false;
      browser.pass(5000);
    }
    expect([good.end, bad.end]).toEqual([undefined, "late"]);
    expect(good.shown).toBe(4);
  });

  test("is not given up for what was long ago", () => {
    const { browser, page } = open();
    let isNew = false;
    const [good, bad] = [page("good"), page("bad", () => (isNew ? 0 : Infinity))];
    for (const frame of [1, 2, 3, 4, 5, 6]) {
      isNew = true;
      bad.show(frame);
      good.show(frame);
      browser.pass(LIMIT + 250);
      isNew = false;
      browser.pass(180_000);
    }
    expect([good.end, bad.end, good.shown, bad.shown]).toEqual([undefined, undefined, 6, 6]);
  });
});
