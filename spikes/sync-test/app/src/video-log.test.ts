import { describe, expect, it } from "vitest";

import { VideoLog, flowingFrom } from "./video-log.ts";

const state = { currentTime: 0.41234, shown: 12, ready: 4, buffered: [0, 10.12345] as [number, number], decoded: 0, dropped: 0 };

describe("VideoLog", () => {
  it("notes what happened, when by the clock, and how the video then was", () => {
    const log = new VideoLog();
    log.begin(1000, { decoded: 100, dropped: 7 });
    log.add(1433.4, 13, "seek asked, to 0.62", { ...state, decoded: 115, dropped: 8 });
    expect(log.result({ decoded: 160, dropped: 9 })).toEqual({
      events: [{ ms: 433, clock: 13, what: "seek asked, to 0.62", currentTime: 0.412, shown: 12, ready: 4, buffered: [0, 10.12], decoded: 15, dropped: 1 }],
      leftOut: 0,
      framesDecoded: 60,
      framesDropped: 2,
    });
  });

  it("notes nothing before it begins, and forgets the time before", () => {
    const log = new VideoLog();
    log.add(1, null, "playing", state);
    expect(log.result({ decoded: 0, dropped: 0 }).events).toEqual([]);
    log.begin(1000, { decoded: 0, dropped: 0 });
    log.add(1010, null, "playing", state);
    log.begin(2000, { decoded: 0, dropped: 0 });
    expect(log.result({ decoded: 0, dropped: 0 }).events).toEqual([]);
  });

  it("asks for an entry when the video has stood still for half a second, and each second from then on", () => {
    const log = new VideoLog();
    const noted = (from: number, to: number, shown: (at: number) => number) => {
      const times = [];
      for (let at = from; at < to; at += 20) if (log.standsStill(at, shown(at))) times.push(at);
      return times;
    };
    expect(noted(0, 5000, () => 3)).toEqual([]); // It has not begun.
    log.begin(10_000, { decoded: 0, dropped: 0 });
    expect(noted(10_000, 12_000, (at) => Math.floor(at / 480))).toEqual([]);
    expect(noted(12_000, 15_000, () => 900)).toEqual([12_500, 13_500, 14_500]);
    expect(noted(15_000, 15_800, () => 901)).toEqual([15_500]);
    log.begin(16_000, { decoded: 0, dropped: 0 });
    expect(noted(16_000, 16_600, () => 901)).toEqual([16_500]);
  });

  it("keeps the first 40 and the last 20", () => {
    const log = new VideoLog();
    log.begin(0, { decoded: 0, dropped: 0 });
    for (let ms = 0; ms < 100; ms++) log.add(ms, null, "waiting", { ...state, buffered: null });
    const { events, leftOut } = log.result({ decoded: 0, dropped: 0 });
    expect(events.map(({ ms }) => ms)).toEqual([...Array(40).keys(), ...Array.from({ length: 20 }, (_, index) => 80 + index)]);
    expect(leftOut).toBe(40);
  });
});

describe("flowingFrom", () => {
  const every = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index * 33);

  it("gives the first of six frames without a gap", () => {
    expect(flowingFrom(every(50, 6))).toBe(50);
    expect(flowingFrom(every(50, 5))).toBeNull();
  });

  it("does not count a frame that stands alone after a jump", () => {
    expect(flowingFrom([50, ...every(700, 8)])).toBe(700);
    expect(flowingFrom([50, 83, 400, ...every(900, 6)])).toBe(900);
  });
});
