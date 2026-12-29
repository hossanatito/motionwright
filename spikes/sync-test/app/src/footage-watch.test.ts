import { describe, expect, it } from "vitest";

import { FootageWatch } from "./footage-watch.ts";

const REFRESH = 1000 / 60;

/**
 * Plays footage beside the clock. `standing` says when it shows nothing new, and `decoding` how many
 * pictures a second are decoded, both by the second of the clock. The pictures it missed stay missed.
 */
function play({ seconds = 60, standing = () => false, decoding = () => 30, late = () => 0, decodeMs = () => 5 }: Partial<{
  seconds: number;
  standing: (second: number) => boolean;
  decoding: (second: number) => number;
  /** How much later than usual the refresh at this second comes, in ms. */
  late: (second: number) => number;
  decodeMs: (second: number) => number;
}>) {
  const watch = new FootageWatch(seconds * 30);
  let place = 0;
  let decoded = 4;
  let shown = 0;
  let now = 1000;
  watch.begin(now);
  let stalledAt: number | null = null;
  let second = 0;
  while (second < seconds && !watch.frozen) {
    watch.refresh({ now, clock: Math.floor(second * 30 + 1e-6), shown, decoded });
    if (watch.stalled) stalledAt ??= second;
    const step = REFRESH + late(second);
    if (!standing(second)) place = Math.min(place + step * 0.03, seconds * 30 - 1);
    if (Math.floor(place) > shown) watch.pictureDecoded(now, decodeMs(second));
    shown = Math.floor(place);
    decoded += (step * decoding(second)) / 1000;
    now += step;
    second = (now - 1000) / 1000;
  }
  return { ...watch.result(), stalledAt };
}

describe("FootageWatch", () => {
  it("finds nothing in a clean minute", () => {
    const result = play({});
    expect(result).toMatchObject({ frozen: false, frozeAtSecond: null, stops: [], stopCount: 0, stalledAt: null, during: null });
    expect(result.before.decodedPerSecond).toBeCloseTo(30, 0);
    expect(result.before.longestDecodeMs).toBe(5);
    expect(result.watchedSeconds).toBeCloseTo(60, 0);
    expect(result.refreshesPerSecond).toBeCloseTo(60, 0);
  });

  it("ends the run once the footage has stood still for three seconds", () => {
    const result = play({ standing: (second) => second >= 39.4, decoding: (second) => (second >= 39.4 ? 3 : 30), decodeMs: (second) => (second > 39 ? 400 : 5) });
    expect(result.frozen).toBe(true);
    expect(result.frozeAtSecond).toBeCloseTo(39.4, 1);
    expect(result.watchedSeconds).toBeCloseTo(42.4, 0);
    expect(result.before.decodedPerSecond).toBeCloseTo(30, 0);
    expect(result.during!.decodedPerSecond).toBeCloseTo(3, 0);
    expect(result.stopCount).toBe(1);
  });

  it("notices the first stop within a tenth of a second or so, so that nothing is corrected after it", () => {
    const { stalledAt } = play({ standing: (second) => second >= 10 });
    expect(stalledAt).toBeGreaterThan(10.09);
    expect(stalledAt).toBeLessThan(10.2);
  });

  it("also calls footage frozen that crawls, a little at a time, until it is three seconds behind", () => {
    // As on the owner's laptop just after 39.4 seconds: about half of the time standing, never for three seconds at once.
    const result = play({ standing: (second) => second >= 39.4 && second % 1 < 0.6, decoding: (second) => (second >= 39.4 ? 12 : 30), decodeMs: (second) => (second > 39.5 ? 700 : 5) });
    expect(result.frozen).toBe(true);
    expect(result.frozeAtSecond).toBeCloseTo(39.4, 0);
    expect(result.stopCount).toBeGreaterThan(3);
    expect(result.before.longestDecodeMs).toBe(5);
    expect(result.during!.longestDecodeMs).toBe(700);
  });

  it("does not add up short stops over the whole run to a freeze", () => {
    // 23 stops of 120 ms: about three seconds in all, and never more than half a second in ten.
    const result = play({ standing: (second) => second > 2 && second % 2.5 < 0.13 });
    expect(result.stopCount).toBe(23);
    expect(result).toMatchObject({ frozen: false, longStops: 0, frozeAtSecond: null });
    expect(result.watchedSeconds).toBeCloseTo(60, 0);
  });

  it("dates a freeze made of stops by the first of those ten seconds", () => {
    const result = play({ standing: (second) => (second >= 5 && second < 5.3) || (second >= 30 && (second - 30) % 3.5 < 1.2) });
    expect(result.frozen).toBe(true);
    expect(result.frozeAtSecond).toBeCloseTo(30, 0);
  });

  it("counts stops of half a second or more, and knows the longest of all", () => {
    // Twelve short ones first, more than are listed.
    const result = play({ standing: (second) => (second > 1 && second < 25 && second % 2 < 0.2) || (second >= 30 && second < 30.6) || (second >= 45 && second < 47.8) });
    expect(result).toMatchObject({ frozen: false, longStops: 2, longestGapMs: 17 });
    expect(result.longestStopMs).toBeGreaterThan(2750);
    expect(result.longestStopMs).toBeLessThan(2900);
    expect(result.decodedPerSecond).toBeCloseTo(30, 0);
  });

  it("notices a gap of more than a second between two refreshes", () => {
    expect(play({ late: (second) => (second > 8 && second < 8.02 ? 4000 : 0) }).longestGapMs).toBeGreaterThan(4000);
    const watch = new FootageWatch(1800);
    watch.begin(0);
    watch.refresh({ now: 10, clock: 0, shown: 0, decoded: 0 });
    watch.refresh({ now: 1000, clock: 30, shown: 30, decoded: 30 });
    expect(watch.interrupted).toBe(false);
    watch.refresh({ now: 2010, clock: 60, shown: 60, decoded: 60 });
    expect(watch.interrupted).toBe(true);
  });

  it("nor by one a few seconds before it", () => {
    const result = play({ standing: (second) => (second >= 14 && second < 14.25) || second >= 20 });
    expect(result.frozeAtSecond).toBeCloseTo(20, 0);
  });

  it("does not date a freeze by a hiccup long before it", () => {
    const result = play({ standing: (second) => (second >= 5 && second < 5.3) || second >= 20 });
    expect(result.frozeAtSecond).toBeCloseTo(20, 0);
    expect(result.stopCount).toBe(2);
  });

  it("lists a short stop without calling it a freeze", () => {
    const result = play({ standing: (second) => second >= 5 && second < 5.5, decoding: (second) => (second >= 5 && second < 5.5 ? 0 : 30) });
    expect(result.frozen).toBe(false);
    expect(result.stopCount).toBe(1);
    expect(result.stops[0]!.second).toBeCloseTo(5, 0);
    expect(result.stops[0]!.ms).toBeGreaterThan(480);
    expect(result.stops[0]!.ms).toBeLessThan(600);
    expect(result.during!.decodedPerSecond).toBeLessThan(5);
  });

  it("does not blame the footage for a refresh that came late", () => {
    expect(play({ late: (second) => (second > 8 && second < 8.02 ? 150 : 0) }).stopCount).toBe(0);
  });

  it("does not take the end of the clip for a freeze", () => {
    const watch = new FootageWatch(1800);
    watch.begin(0);
    for (let now = 0; now < 5000; now += REFRESH) watch.refresh({ now, clock: 1799, shown: 1799, decoded: 1800 });
    expect(watch.result()).toMatchObject({ frozen: false, stopCount: 0 });
  });

  it("calls footage frozen at the start that never moves", () => {
    expect(play({ standing: () => true })).toMatchObject({ frozen: true, frozeAtSecond: 0 });
  });
});
