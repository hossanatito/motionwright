import { describe, expect, test, vi } from "vitest";
import { type Candidate, chooseLive, Hosts, StoppedPages } from "./pages.ts";

const one = (name: string, more: Partial<Candidate> = {}) => ({
  ...{ name, isCovered: false, hasPage: false, wait: 0 },
  ...more,
});
const names = (all: ReturnType<typeof one>[], most: number) =>
  [...chooseLive(all, most)].map(({ name }) => name).sort();

describe("which graphics are live", () => {
  test("all of them, if they are few", () => {
    expect(names([one("a", { wait: 9 }), one("b", { isCovered: true })], 2)).toEqual(["a", "b"]);
  });

  test("those under the playhead before those that are only near", () => {
    const near = one("near", { hasPage: true, wait: 1 });
    expect(names([near, one("seen", { isCovered: true })], 1)).toEqual(["seen"]);
  });

  test("one that is on the screen does not go for another", () => {
    const seen = one("seen", { isCovered: true, hasPage: true });
    expect(names([one("new", { isCovered: true }), seen], 1)).toEqual(["seen"]);
  });

  test("of those that are near, the one that comes first, whether its page is there or not", () => {
    const far = one("far", { hasPage: true, wait: 60 });
    expect(names([far, one("soon", { wait: 5 })], 1)).toEqual(["soon"]);
  });
});

describe("a page that was too late", () => {
  const minute = 60_000;

  test("has one more try, however long that takes", () => {
    const stopped = new StoppedPages();
    expect(stopped.mayTryAgain("one", 0)).toBe(true);
    expect(stopped.mayTryAgain("two", 0)).toBe(true);
    expect(stopped.mayTryAgain("one", 60 * minute)).toBe(false);
  });

  test("has another one after it has answered for five minutes", () => {
    const stopped = new StoppedPages();
    stopped.answered("one", 0);
    expect(stopped.mayTryAgain("one", minute)).toBe(true);
    stopped.answered("one", 2 * minute);
    stopped.answered("one", 6 * minute);
    expect(stopped.mayTryAgain("one", 8 * minute)).toBe(true);
    stopped.answered("one", 9 * minute);
    expect(stopped.mayTryAgain("one", 13 * minute)).toBe(false);
  });
});

describe("a host that is given out again", () => {
  /** A page that is gone as soon as it gives way, or later, when `end` is called. */
  const make = (hosts: Hosts, url: string, isSlow = false) => {
    const page = {
      ...{ url, isLeaving: false },
      giveWay: vi.fn(() => {
        page.isLeaving = true;
        if (!isSlow) page.end(0);
      }),
      end: (now: number, isWell = true) => {
        page.isLeaving = false;
        hosts.left(page, now, isWell);
      },
      ...{ giveUp: vi.fn(), loadAgain: vi.fn() },
      wait: (now: number, slowness = 1) => hosts.waitOf(page, now, slowness),
    };
    hosts.take(page);
    return page;
  };
  const [old, next] = [
    "http://one.localhost:7/a/index.html",
    "http://one.localhost:7/b/index.html",
  ];

  test("is free of its last page for a second before the next one is loaded", () => {
    const hosts = new Hosts();
    const first = make(hosts, old, true);
    expect(first.wait(0)).toBe(0);
    const second = make(hosts, next);
    expect(first.giveWay).toHaveBeenCalledOnce();
    expect(second.giveWay).not.toHaveBeenCalled();
    // The first one is still on its way out.
    expect(second.wait(5000)).toBeGreaterThan(0);
    first.end(5200);
    expect(second.wait(5200)).toBe(1000);
    expect(second.wait(6300)).toBe(0);
  });

  test("is not waited for if its last page is long gone, and longer on a slow computer", () => {
    const hosts = new Hosts();
    make(hosts, old).end(100);
    const second = make(hosts, next);
    expect(second.wait(400)).toBe(700);
    second.end(5000);
    const third = make(hosts, old);
    expect(third.wait(5300, 3)).toBe(2700);
    expect(third.wait(60_000)).toBe(0);
    expect(make(hosts, "http://two.localhost:7/a/index.html").wait(400)).toBe(0);
  });

  test("is shared by two clips of one graphic, which both wait for the last page", () => {
    const hosts = new Hosts();
    const [first, second] = [make(hosts, old), make(hosts, old)];
    expect(second.wait(10)).toBe(0);
    expect(first.giveWay).not.toHaveBeenCalled();
    const [third, fourth] = [make(hosts, next), make(hosts, next)];
    expect(first.giveWay).toHaveBeenCalledOnce();
    expect(second.giveWay).toHaveBeenCalledOnce();
    expect(third.wait(100)).toBe(900);
    expect(fourth.wait(300)).toBe(700);
  });

  test("gives the same page back once it is gone, but not at once if it seemed to hang", () => {
    const hosts = new Hosts();
    const first = make(hosts, old, true);
    first.giveWay();
    const second = make(hosts, old, true);
    expect(second.wait(100)).toBeGreaterThan(0);
    first.end(110);
    expect(second.wait(110)).toBe(0);
    second.end(200, false);
    expect(make(hosts, old).wait(300)).toBe(900);
  });

  test("does not matter for a page that comes without one", () => {
    const hosts = new Hosts();
    const first = make(hosts, "data:text/html,one");
    expect(make(hosts, "data:text/html,two").wait(10)).toBe(0);
    expect(first.giveWay).not.toHaveBeenCalled();
  });

  test("is left to nobody once a page has hung there, but the graphic itself keeps its address", () => {
    const hosts = new Hosts();
    hosts.spoil(old, old);
    expect(hosts.isSpoilt(next)).toBe(true);
    expect(hosts.isSpoilt(old)).toBe(false);
    expect(hosts.isSpoilt("http://two.localhost:7/a/index.html")).toBe(false);
    // One that never let go of it is not loaded again either.
    hosts.spoil(old);
    expect(hosts.isSpoilt(old)).toBe(true);
  });

  test("is second-hand from its second address on", () => {
    const hosts = new Hosts();
    make(hosts, old);
    expect(hosts.isSecondHand(old)).toBe(false);
    make(hosts, next);
    expect(hosts.isSecondHand(next)).toBe(true);
    hosts.blameFormer(next);
    expect(hosts.isSpoilt(next)).toBe(true);
  });
});
