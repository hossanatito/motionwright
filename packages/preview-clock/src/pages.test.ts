import { describe, expect, test } from "vitest";
import { type Candidate, chooseLive } from "./pages.ts";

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
