import { describe, expect, test, vi } from "vitest";
import { type Candidate, chooseLive, Hosts } from "./pages.ts";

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

describe("a host that is given out again", () => {
  const page = (url: string) => ({ url, giveWay: vi.fn() });
  const [old, next] = [
    "http://one.localhost:7/a/index.html",
    "http://one.localhost:7/b/index.html",
  ];

  test("is free of its last page for a second before the next one is loaded", () => {
    const hosts = new Hosts();
    const [first, second] = [page(old), page(next)];
    expect(hosts.take(first, 0, 1)).toBe(0);
    expect(hosts.take(second, 5000, 1)).toBe(1000);
    expect(first.giveWay).toHaveBeenCalledOnce();
    expect(second.giveWay).not.toHaveBeenCalled();
  });

  test("is not waited for if its last page is long gone, and longer on a slow computer", () => {
    const hosts = new Hosts();
    const [first, second] = [page(old), page(next)];
    hosts.take(first, 0, 1);
    hosts.left(first, 100);
    expect(hosts.take(second, 400, 1)).toBe(700);
    hosts.left(second, 5000);
    expect(hosts.take(page(old), 5300, 3)).toBe(2700);
    expect(hosts.take(page(next), 60_000, 1)).toBe(1000);
    expect(hosts.take(page("http://two.localhost:7/a/index.html"), 400, 1)).toBe(0);
  });

  test("is shared by two clips of one graphic, which both wait for the last page", () => {
    const hosts = new Hosts();
    const [first, second] = [page(old), page(old)];
    hosts.take(first, 0, 1);
    expect(hosts.take(second, 10, 1)).toBe(0);
    expect(first.giveWay).not.toHaveBeenCalled();
    expect(hosts.take(page(next), 100, 1)).toBe(1000);
    expect(hosts.take(page(next), 300, 1)).toBe(800);
  });

  test("gives the same page back at once when its clip comes back", () => {
    const hosts = new Hosts();
    const first = page(old);
    hosts.take(first, 0, 1);
    hosts.left(first, 100);
    expect(hosts.take(page(old), 110, 1)).toBe(0);
  });

  test("does not matter for a page that comes without one", () => {
    const hosts = new Hosts();
    const first = page("data:text/html,one");
    hosts.take(first, 0, 1);
    expect(hosts.take(page("data:text/html,two"), 10, 1)).toBe(0);
    expect(first.giveWay).not.toHaveBeenCalled();
  });

  test("is left to nobody once a page has hung there, but the graphic itself keeps its address", () => {
    const hosts = new Hosts();
    const hung = page(old);
    hosts.take(hung, 0, 1);
    hosts.left(hung, 100);
    hosts.spoil(old);
    expect(hosts.isSpoilt(next)).toBe(true);
    expect(hosts.isSpoilt(old)).toBe(false);
    expect(hosts.isSpoilt("http://two.localhost:7/a/index.html")).toBe(false);
  });

  test("is second-hand from its second address on", () => {
    const hosts = new Hosts();
    hosts.take(page(old), 0, 1);
    expect(hosts.isSecondHand(old)).toBe(false);
    hosts.take(page(next), 0, 1);
    expect(hosts.isSecondHand(next)).toBe(true);
  });
});
