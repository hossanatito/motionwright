import { describe, expect, test } from "vitest";
import type { Clip, Project } from "../../../apps/desktop/src/real-app.ts";
import cases from "../../../docs/agreements/fixtures/timing.json" with { type: "json" };
import {
  clipsNear,
  endOf,
  factorAt,
  levels,
  type Ramp,
  rampsOf,
  shownFrame,
  sourceFrame,
} from "./schedule.ts";

interface Case {
  about: string;
  clip: Clip;
  timelineFrame: number;
  sourceFrame: number;
  opacity: number;
  volume: number;
  sourceLength?: number;
  shownFrame?: number;
  neighbour?: Clip;
  mixedVolume?: number;
}
const all = cases as unknown as Case[];

const clip = (own: Partial<Clip> = {}): Clip => ({
  id: "clip",
  source: { type: "media", mediaId: "footage" },
  ...{ start: 0, length: 60, trimStart: 0, speedPercent: 100, volumePercent: 100 },
  ...{ fadeIn: 0, fadeOut: 0, fit: "cover", transitionIn: null },
  ...own,
});

describe("the worked cases of the project format", () => {
  test("are all there", () => {
    expect(all.length).toBeGreaterThanOrEqual(40);
    expect(all.filter((one) => one.shownFrame !== undefined).length).toBeGreaterThan(4);
    expect(all.filter((one) => one.mixedVolume !== undefined).length).toBeGreaterThan(6);
  });

  test.each(all)("$about", (one) => {
    const { timelineFrame } = one;
    expect(sourceFrame(one.clip, timelineFrame)).toBe(one.sourceFrame);
    const { opacity, volume } = levels(one.clip, timelineFrame);
    expect(opacity).toBeCloseTo(one.opacity, 6);
    expect(volume).toBeCloseTo(one.volume, 6);
    if (one.sourceLength !== undefined) {
      expect(shownFrame(one.clip, timelineFrame, one.sourceLength)).toBe(one.shownFrame);
    }
    if (one.neighbour) {
      const own = one.clip.volumePercent / 100;
      const mixed = factorAt(rampsOf(one.clip, [one.clip, one.neighbour]), timelineFrame) * own;
      expect(mixed).toBeCloseTo(one.mixedVolume ?? Number.NaN, 6);
    }
  });
});

describe("the ramps of a clip's sound", () => {
  const at = (ramps: Ramp[]) => ramps.map(({ start, end, from, to }) => [start, end, from, to]);

  test("are its fades, in timeline frames", () => {
    expect(at(rampsOf(clip({ start: 100, fadeIn: 10, fadeOut: 20 }), []))).toEqual([
      [100, 110, 0, 1],
      [140, 160, 1, 0],
    ]);
  });

  test("and the crossfades with the clips before and after it", () => {
    const transitionIn = { matte: "matte", length: 15 };
    const [first, second, third] = [
      clip({ id: "1", start: 0, length: 90 }),
      clip({ id: "2", start: 75, length: 60, transitionIn }),
      clip({ id: "3", start: 135, transitionIn }),
    ];
    const track = [third, first, second];
    expect(at(rampsOf(first, track))).toEqual([[75, 90, 1, 0]]);
    // The third only touches the second.
    expect(at(rampsOf(second, track))).toEqual([[75, 90, 0, 1]]);
    expect(at(rampsOf(third, track))).toEqual([]);
  });
});

describe("the clips that are loaded", () => {
  const project = (...clips: Clip[]) =>
    ({
      frameRate: { num: 30, den: 1 },
      tracks: [{ clips: clips.slice(0, 1) }, { clips: clips.slice(1) }],
    }) as unknown as Project;
  const near = (frame: number, ...clips: Clip[]) =>
    clipsNear(project(...clips), frame).map(({ clip, trackIndex }) => [trackIndex, clip.id]);

  test("are those within two seconds of the playhead, on every track", () => {
    const clips = [
      clip({ id: "a", start: 0, length: 40 }),
      clip({ id: "b", start: 40, length: 60 }),
      clip({ id: "c", start: 161, length: 60 }),
    ];
    expect(near(99, ...clips)).toEqual([
      [0, "a"],
      [1, "b"],
    ]);
    expect(near(100, ...clips)).toEqual([[1, "b"]]);
    expect(near(101, ...clips)).toEqual([
      [1, "b"],
      [1, "c"],
    ]);
    expect(near(159, ...clips)).toEqual([
      [1, "b"],
      [1, "c"],
    ]);
    expect(near(160, ...clips)).toEqual([[1, "c"]]);
    expect(near(1000, ...clips)).toEqual([]);
  });

  test("count two seconds at the project's own rate", () => {
    const at24 = { ...project(clip({ start: 48 })), frameRate: { num: 24, den: 1 } };
    expect(clipsNear(at24, 0)).toHaveLength(1);
    expect(clipsNear({ ...at24, frameRate: { num: 24000, den: 1001 } }, 0)).toHaveLength(0);
  });

  test("and the project ends with the last of all clips", () => {
    expect(endOf(project(clip({ start: 5, length: 10 }), clip({ start: 2, length: 4 })))).toBe(15);
    expect(endOf(project())).toBe(0);
  });
});
