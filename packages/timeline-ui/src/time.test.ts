import { expect, test } from "vitest";
import { clock, seconds, ticks, timecode } from "./time.ts";

const RATE = { num: 30, den: 1 };

test("writes a frame as minutes, seconds and frames", () => {
  expect(timecode(0, RATE)).toBe("0:00.00");
  expect(timecode(78, RATE)).toBe("0:02.18");
  expect(timecode(30 * 60 * 62 + 5, RATE)).toBe("62:00.05");
  // At 29.97 frames a second, second 1 begins at frame 30 as well.
  expect(timecode(29, { num: 30000, den: 1001 })).toBe("0:00.29");
  expect(timecode(30, { num: 30000, den: 1001 })).toBe("0:01.00");
});

test("writes a length as minutes and seconds, and a short one in tenths", () => {
  expect(clock(420, RATE)).toBe("0:14");
  expect(clock(108 * 30 + 29, RATE)).toBe("1:48");
  expect(clock(5, RATE)).toBe("0:01");
  expect(seconds(12, RATE)).toBe("0.4 s");
});

test("puts marks on the ruler as close as they can be read", () => {
  const at = (pixelsPerFrame: number, from = 0, to = 800) => ticks(RATE, pixelsPerFrame, from, to);
  // 53 pixels a second, as in the picture: a mark every 2 seconds.
  expect(at(53 / 30).map(({ label }) => label)).toEqual([
    ...["0:00", "0:02", "0:04", "0:06", "0:08", "0:10", "0:12", "0:14"],
  ]);
  expect(at(53 / 30)[1]?.frame).toBe(60);
  expect(at(0.01, 0, 400).map(({ label }) => label)).toEqual([
    "0:00",
    "5:00",
    "10:00",
    "15:00",
    "20:00",
  ]);
  // Near enough, the marks count frames.
  expect(at(20, 0, 610).map(({ label }) => label)).toEqual([
    ...["0:00", "0:00.05", "0:00.10", "0:00.15", "0:00.20", "0:00.25", "0:01"],
  ]);
  expect(at(53 / 30, 5000, 5300)[0]?.frame).toBeGreaterThanOrEqual(2700);
});
