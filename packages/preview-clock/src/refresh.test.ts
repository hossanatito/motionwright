import { describe, expect, test } from "vitest";
import { RefreshRate } from "./refresh.ts";

/** A window that is drawn `hz` times a second, for so many seconds. */
function watch(rate: RefreshRate, hz: number, seconds: number, from = 0): number {
  const end = from + seconds * 1000;
  let at = from;
  for (; at < end; at += 1000 / hz) rate.saw(at);
  return at;
}

describe("how slow the computer is", () => {
  test.each([30, 50, 60, 144])("is not at all with %d pictures a second", (hz) => {
    const rate = new RefreshRate();
    watch(rate, hz, 5);
    expect(rate.slowness).toBe(1);
  });

  test("grows as the pictures get fewer, but not without end", () => {
    const [ten, one] = [new RefreshRate(), new RefreshRate()];
    watch(ten, 10, 5);
    expect(ten.slowness).toBeCloseTo(3, 1);
    watch(one, 0.5, 120);
    expect(one.slowness).toBe(10);
  });

  test("is forgotten half a second after a single pause", () => {
    const rate = new RefreshRate();
    const at = watch(rate, 60, 5);
    watch(rate, 60, 0.5, at + 60_000);
    expect(rate.slowness).toBe(1);
  });
});
