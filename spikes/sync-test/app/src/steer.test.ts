import { describe, expect, it } from "vitest";

import { Steering } from "./steer.ts";

const FRAME_MS = 1000 / 30;

/**
 * A video played for `ms` on a screen of `hz`. It starts `ahead` frames off the clock, and its frames
 * come on the screen at the first refresh after they are due. `currentTime` is `misleading` frames
 * away from what is shown. `noise` is how far a frame's time may be out, in frames. `rhythm` 2 lets
 * a new frame come only with every second refresh, as Chrome does with a 30-frame video at 60 Hz.
 */
function play({ hz = 60, ms = 10_000, ahead = 0, misleading = 0, noise = 0, phase = 0, rhythm = 1, stallAt = Infinity }) {
  const steering = new Steering(hz);
  const refresh = 1000 / hz;
  let video = ahead + phase / FRAME_MS;
  let rate = 1;
  let shown = Math.floor(video);
  const decisions: { at: number; next: number | "seek" }[] = [];
  let random = 1;
  steering.restart(-1);
  steering.startCounting();
  let at = phase;
  let count = 0;
  for (; at < ms; at += refresh) {
    const clock = at / FRAME_MS;
    if (count++ % rhythm === 0 && Math.floor(video + 1e-6) > shown && at < stallAt) {
      shown = Math.floor(video + 1e-6);
      random = (random * 48271) % 2147483647;
      steering.announce(shown, at + (random / 2147483647 - 0.5) * 2 * noise * FRAME_MS);
    }
    const next = steering.decide({ now: at, position: clock / 30, currentTime: (video + misleading) / 30, rate });
    if (next !== rate) decisions.push({ at, next });
    if (next === "seek") return { decisions, video: video - clock, steering };
    rate = next;
    video += (refresh / FRAME_MS) * rate;
  }
  return { decisions, video: video - at / FRAME_MS, steering };
}

describe("Steering", () => {
  it.each([50, 59.94, 60, 75, 120, 144, 165])("leaves a video alone that is on time on a %d Hz screen", (hz) => {
    const phases = [0.1, 0.3, 0.5, 0.7, 0.9].map((part) => play({ hz, phase: (part * 1000) / hz }));
    for (const { decisions } of phases) expect(decisions).toEqual([]);
    const averages = phases.map(({ steering }) => steering.result().averageOffsetFrames);
    // On average over where the refreshes fall, a video on time counts as exactly on time at every rate.
    expect(averages.reduce((sum, value) => sum + value, 0) / averages.length).toBeCloseTo(0, 1);
  });

  it.each([0.9, -0.9])("corrects a video whose shown frames are %d frames off while currentTime says that all is well", (ahead) => {
    const { decisions, video } = play({ ahead, misleading: -ahead });
    expect(decisions.map(({ next }) => next)).toEqual([ahead > 0 ? 0.95 : 1.05, 1]);
    expect(Math.abs(video)).toBeLessThan(0.4);
  });

  it("leaves a video alone whose currentTime is off while its shown frames are on time", () => {
    expect(play({ misleading: 0.8 }).decisions).toEqual([]);
  });

  it("does not swing back and forth on noisy times", () => {
    for (const phase of [0, 4, 8, 12]) {
      // Times out by up to a fifth of a frame cause one small correction in a minute at most.
      for (const ahead of [0, 0.2, -0.2]) expect(play({ ahead, noise: 0.2, phase, ms: 60_000 }).decisions.length).toBeLessThanOrEqual(2);
      // Out by up to nearly half a frame, they may cause a needless correction now and then in a minute.
      for (const ahead of [0, 0.2, -0.2, 1.2, -1.2]) {
        const { decisions, video } = play({ ahead, noise: 0.4, phase, ms: 60_000 });
        expect(decisions.length).toBeLessThanOrEqual(6);
        expect(Math.abs(video)).toBeLessThan(0.4);
      }
    }
  });

  it("does not go back and forth between two rhythms when neither is better", () => {
    // Shown offsets are then a whole frame apart, so for some phases the best there is are +0.5 and -0.5.
    for (let phase = 0; phase < FRAME_MS; phase += 2) {
      for (const noise of [0, 0.1]) {
        const { decisions, steering } = play({ rhythm: 2, phase, noise, ms: 60_000 });
        expect(decisions.length).toBeLessThanOrEqual(2);
        expect(Math.abs(steering.result().averageOffsetFrames)).toBeLessThan(0.8);
      }
    }
  });

  it("seeks a video that has stopped showing new frames, instead of trusting the old ones", () => {
    const { decisions } = play({ stallAt: 2000 });
    expect(decisions.at(-1)!.next).toBe("seek");
    expect(decisions.at(-1)!.at).toBeGreaterThan(2050);
    expect(decisions.at(-1)!.at).toBeLessThan(2200);
  });

  /** Frames shown exactly half a refresh after they were due, so on time, or `ahead` frames early. */
  function showFrames(steering: Steering, from: number, to: number, ahead = 0) {
    for (let frame = from; frame < to; frame++) steering.announce(frame + ahead, frame * FRAME_MS + 1000 / 120);
  }
  const at = (frame: number, currentTime = frame) => ({ now: frame * FRAME_MS + 20, position: frame / 30 + 0.02, currentTime: currentTime / 30 + 0.02, rate: 1 });

  it("leaves the rate alone until three frames have come, unless currentTime is more than three frames off", () => {
    const steering = new Steering(60);
    steering.restart(0);
    showFrames(steering, 1, 3, 2);
    expect(steering.decide(at(2))).toBe(1);
    expect(steering.decide(at(2, 6))).toBe("seek");
    steering.restart(0);
    showFrames(steering, 1, 4, 2);
    expect(steering.decide(at(3))).toBe(0.95);
  });

  it("uses only frames that came after a seek or the start", () => {
    const steering = new Steering(60);
    steering.restart(0);
    showFrames(steering, 1, 10, 2);
    steering.restart(10 * FRAME_MS);
    showFrames(steering, 10, 13);
    expect(steering.decide(at(12))).toBe(1);
  });

  it("does not seek again because the frame from before a seek has become old", () => {
    const steering = new Steering(60);
    steering.restart(0);
    showFrames(steering, 1, 6);
    expect(steering.decide(at(5))).toBe(1);
    expect(steering.decide(at(20))).toBe("seek");
    expect(steering.decide(at(21))).toBe(1);
    steering.restart(22 * FRAME_MS);
    expect(steering.decide(at(23))).toBe(1);
  });

  it("uses only frames that came after a change of rate", () => {
    const steering = new Steering(60);
    steering.restart(0);
    showFrames(steering, 1, 6, 2);
    expect(steering.decide(at(5))).toBe(0.95);
    showFrames(steering, 6, 8);
    expect(steering.decide({ ...at(7), rate: 0.95 })).toBe(0.95);
    showFrames(steering, 8, 9);
    expect(steering.decide({ ...at(8), rate: 0.95 })).toBe(1);
  });

  it("does not count a frame before it is on the screen", () => {
    const steering = new Steering(60);
    steering.restart(0);
    showFrames(steering, 1, 3, 2);
    steering.announce(5, 3 * FRAME_MS + 25);
    expect(steering.decide(at(3))).toBe(1);
  });

  it("says how far off the video was and what was done, from when counting starts", () => {
    const steering = new Steering(60);
    steering.restart(0);
    showFrames(steering, 1, 6, 2);
    steering.decide(at(5));
    steering.startCounting();
    expect(steering.result()).toEqual({ averageOffsetFrames: 0, largestOffsetFrames: 0, seeks: 0, rateChanges: 0 });
    showFrames(steering, 6, 9);
    steering.decide({ ...at(8), rate: 0.95 });
    showFrames(steering, 9, 10, -1);
    steering.decide(at(9));
    expect(steering.result()).toEqual({ averageOffsetFrames: -0.25, largestOffsetFrames: 1, seeks: 0, rateChanges: 1 });
    steering.decide(at(20));
    expect(steering.result()).toMatchObject({ seeks: 1 });
    expect(steering.result().largestOffsetFrames).toBeGreaterThan(10);
  });
});
