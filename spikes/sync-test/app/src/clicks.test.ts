import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { SAMPLE_RATE, soundSamples } from "../../tools/make-sound.mjs";
import { checkClicks } from "./clicks.ts";

const everySecond = [1, 2, 3];

describe("checkClicks", () => {
  it("is content with a click at each whole second", () => {
    const { expected, heard, worstOffMs, problems } = checkClicks([1.0001, 2, 2.9996], 0.4, 4);
    expect({ expected, heard, worstOffMs, problems }).toEqual({ expected: 3, heard: 3, worstOffMs: 0.4, problems: [] });
  });

  it("allows 5 milliseconds and no more", () => {
    expect(checkClicks([1, 2.0049, 3], 0.4, 4).problems).toEqual([]);
    expect(checkClicks([1, 2.0051, 3], 0.4, 4).problems).not.toEqual([]);
  });

  it("notices silence", () => {
    const { heard, problems } = checkClicks([], 0.4, 4);
    expect(heard).toBe(0);
    expect(problems.join()).toMatch(/3 of its 3 clicks were missing/);
  });

  it("notices one missing click", () => {
    expect(checkClicks([1, 3], 0.4, 4).problems.join()).toMatch(/1 of its 3 clicks was missing, first at second 2/);
  });

  it("notices sound that is all in the wrong place", () => {
    const { worstOffMs, problems } = checkClicks(everySecond.map((at) => at + 0.1), 0.4, 4);
    expect(worstOffMs).toBeCloseTo(100);
    expect(problems.join()).toMatch(/3 clicks came at the wrong time/);
  });

  it("notices a click too many", () => {
    expect(checkClicks([1, 1.5, 2, 3], 0.4, 4).problems.join()).toMatch(/1 click came at the wrong time/);
  });

  it("asks for no click before the sound began or after the run ended", () => {
    expect(checkClicks([1, 2], 0.4, 2.5).problems).toEqual([]);
    expect(checkClicks([1, 2, 3], 0.4, 2.98).problems).toEqual([]);
  });
});

describe("the click tap", () => {
  let Tap: new () => { port: { postMessage: ReturnType<typeof vi.fn> }; process(inputs: Float32Array[][]): boolean };

  beforeAll(async () => {
    vi.stubGlobal("AudioWorkletProcessor", class { port = { postMessage: vi.fn() }; });
    vi.stubGlobal("registerProcessor", (_name: string, processor: typeof Tap) => (Tap = processor));
    vi.stubGlobal("sampleRate", SAMPLE_RATE);
    await import("./click-tap.js");
  });
  afterAll(() => vi.unstubAllGlobals());

  /** When the tap heard clicks in these samples, in seconds. */
  function heardIn(samples: Float32Array): number[] {
    const tap = new Tap();
    for (let from = 0; from < samples.length; from += 128) {
      vi.stubGlobal("currentFrame", from);
      expect(tap.process([[samples.subarray(from, from + 128)]])).toBe(true);
    }
    return tap.port.postMessage.mock.calls.map(([at]) => at as number);
  }

  it("finds each click of the test's own sound at its first sample", () => {
    expect(heardIn(soundSamples(4))).toEqual([0, 1, 2, 3]);
  });

  it("hears nothing in silence, in the tone between clicks, or before anything plays", () => {
    expect(heardIn(new Float32Array(SAMPLE_RATE))).toEqual([]);
    expect(heardIn(soundSamples(1).subarray(SAMPLE_RATE / 2))).toEqual([]);
    expect(new Tap().process([[]])).toBe(true);
  });
});
