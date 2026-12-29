import { describe, expect, test } from "vitest";
import { PlayClock, type SoundReading } from "./clock.ts";

/** A sound output whose own time runs `drift` times as fast as the system's. */
class Output {
  drift = 1;
  running = true;
  reports = true;
  /** From here on its time stands still. */
  stopsAt = Infinity;
  /** The output reports its time only this often. */
  everyMs = 10;
  latency = 0.05;

  read = (now: number): SoundReading => {
    const heardAt = Math.min(Math.floor(now / this.everyMs) * this.everyMs, this.stopsAt);
    const heard = (heardAt / 1000) * this.drift;
    return {
      running: this.running,
      outputTime: this.reports ? heard : 0,
      outputAt: this.reports ? heardAt : 0,
      currentTime: heard + this.latency,
      latency: this.latency,
    };
  };
}

const follow = (clock: PlayClock, from: number, to: number, step = 1000 / 60) => {
  const seen: number[] = [];
  for (let now = from; now <= to; now += step) seen.push(clock.position(now));
  return seen;
};

describe("the clock", () => {
  test("follows the sound output and not the system timer", () => {
    for (const reports of [true, false]) {
      const output = Object.assign(new Output(), { drift: 1.001, reports, everyMs: 5 });
      const clock = new PlayClock(output.read);
      // Second 7 of the timeline is heard at second 2 of the output.
      clock.startAt(1000, 7, 2);
      follow(clock, 1000, 62_000);
      expect(clock.source).toBe("sound");
      expect(clock.position(62_000)).toBeCloseTo(7 + 62.062 - 2, 1);
    }
  });

  test("says where it starts until the sound is heard", () => {
    const clock = new PlayClock(new Output().read);
    clock.startAt(1000, 7, 1.1);
    expect(clock.position(1000)).toBeCloseTo(6.9, 3);
    expect(clock.position(1100)).toBeCloseTo(7, 3);
  });

  test("runs on the system timer without sound", () => {
    const clock = new PlayClock();
    clock.startAt(500, 3);
    expect(clock.source).toBe("system");
    expect(clock.position(1500)).toBeCloseTo(4, 6);
  });

  test("goes on with the system timer when the sound stops, without a leap", () => {
    for (const stop of [
      (output: Output) => Object.assign(output, { stopsAt: 5000 }),
      (output: Output) => Object.assign(output, { running: false }),
    ]) {
      const output = new Output();
      const clock = new PlayClock(output.read);
      clock.startAt(1000, 0, 1);
      const before = follow(clock, 1000, 5000).at(-1) ?? 0;
      stop(output);
      const after = follow(clock, 5016, 9000);
      expect(clock.source).toBe("system");
      expect(after.at(-1)).toBeCloseTo(8, 1);
      const all = [before, ...after];
      const steps = all.slice(1).map((position, index) => position - (all[index] ?? 0));
      expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
    }
  });

  test("never goes backward", () => {
    const output = new Output();
    const clock = new PlayClock(output.read);
    clock.startAt(1000, 0, 1);
    clock.position(2000);
    const late = clock.position(1900);
    expect(late).toBeCloseTo(1, 2);
    expect(clock.position(2010)).toBeGreaterThanOrEqual(late);
  });

  test("can take over from the system timer without a leap", () => {
    const clock = new PlayClock(new Output().read);
    clock.startAt(3004, 41);
    expect(clock.position(3004)).toBeCloseTo(41, 9);
    expect(clock.position(4004)).toBeCloseTo(42, 9);
    expect(clock.outputAt(41)).toBeCloseTo(3.004, 9);
  });

  describe("after the computer has slept", () => {
    const awake = (output: Output) => {
      const clock = new PlayClock(output.read);
      clock.startAt(1000, 0, 1);
      for (let now = 1000; now < 5000; now += 250) {
        expect(clock.hasLept(now)).toBe(false);
        clock.position(now);
      }
      return clock;
    };

    test("says that it has lept, as the output's time stood still", () => {
      for (const reports of [true, false]) {
        const output = Object.assign(new Output(), { reports });
        const clock = awake(output);
        output.stopsAt = 5000;
        expect(clock.hasLept(65_000)).toBe(true);
      }
      const silent = new PlayClock();
      silent.startAt(1000, 0);
      expect(silent.hasLept(1250)).toBe(false);
      expect(silent.hasLept(61_250)).toBe(true);
    });

    test("does not say so of a window that was held up while the sound went on", () => {
      expect(awake(new Output()).hasLept(65_000)).toBe(false);
    });
  });

  test("gives the moment of the output at which a second of the timeline is heard", () => {
    const clock = new PlayClock(new Output().read);
    clock.startAt(1000, 7, 2);
    expect(clock.outputAt(7)).toBeCloseTo(2, 9);
    expect(clock.outputAt(17.5)).toBeCloseTo(12.5, 9);
  });
});
