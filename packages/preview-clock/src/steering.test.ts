import { describe, expect, test } from "vitest";
import { Rescue, Steering } from "./steering.ts";

interface Start {
  hz?: number;
  fps?: number;
  /** The clip's own speed. Below 1, a source frame lasts for more than one of the timeline. */
  speed?: number;
  /** How many frames off the clock it starts. */
  ahead?: number;
  /** How far `currentTime` is from what is shown, in frames. */
  misleading?: number;
  /** How far a frame's time may be out, in frames. */
  noise?: number;
  /** When the first refresh comes, in ms. */
  phase?: number;
  stallAt?: number;
  /** For how long it stands still then. Without this, for good. */
  stallMs?: number;
  /** How long a jump takes, and how long the one frame it gives stands before the others follow. */
  seekMs?: number;
  flowMs?: number;
  /** The highest rate that the decoder manages, whatever is asked of it. */
  most?: number;
  slowness?: number;
}

let random = 1;
const upTo = (most: number) => {
  random = (random * 48271) % 2147483647;
  return ((random / 2147483647) * 2 - 1) * most;
};

/** A video whose frames come on the screen at the first refresh after they are due. */
class SimulatedVideo {
  readonly steering: Steering;
  readonly decisions: { at: number; next: number | "seek" }[] = [];
  readonly #start: Required<Start>;
  /** All in timeline frames, with a fraction. */
  #place: number;
  #rate = 1;
  #seek: { doneAt: number; to: number } | undefined;
  #heldUntil = 0;
  shown: number;

  constructor(start: Start) {
    this.#start = {
      ...{ hz: 60, fps: 30, speed: 1, ahead: 0, misleading: 0, noise: 0, phase: 0 },
      ...{ stallAt: Infinity, stallMs: Infinity, seekMs: 0, flowMs: 0 },
      ...{ most: Infinity, slowness: 1 },
      ...start,
    };
    const { hz, fps, speed, ahead, phase } = this.#start;
    this.steering = new Steering({ framesPerSecond: fps, refreshHz: hz, speed });
    this.#place = ahead + (phase * fps) / 1000;
    this.shown = this.#due();
    this.steering.begin(-1);
  }

  /** The timeline frame from which on the source frame that is due now is shown. */
  #due(): number {
    const { speed } = this.#start;
    return Math.floor(this.#place * speed + 1e-6) / speed;
  }

  refresh(at: number): void {
    const { hz, fps, misleading, noise, stallAt, stallMs, seekMs, flowMs } = this.#start;
    const { most, slowness } = this.#start;
    if (this.#seek) {
      if (at < this.#seek.doneAt) return; // Nothing is shown, and nothing is asked of it.
      this.#place = this.#seek.to;
      this.shown = this.#due();
      this.#seek = undefined;
      this.#heldUntil = at + flowMs;
      this.steering.sought(at - 0.01);
      this.steering.announce(this.shown, at);
    }
    const due = this.#due();
    if (due > this.shown) {
      this.shown = due;
      this.steering.announce(due, at + (upTo(noise) / fps) * 1000);
    }
    const position = (at * fps) / 1000;
    const claimed = this.#place + misleading;
    const rate = this.#rate;
    const next = this.steering.decide({ now: at, position, claimed, rate, slowness });
    if (next !== this.#rate) this.decisions.push({ at, next });
    this.#rate = next === "seek" ? 1 : next;
    if (next === "seek") {
      this.#seek = { doneAt: at + seekMs, to: this.steering.target(position, Infinity) };
    }
    const stands = at < this.#heldUntil || (at >= stallAt && at < stallAt + stallMs);
    if (!stands) this.#place += (fps / hz) * Math.min(most, this.#rate);
  }

  /** How far ahead of the clock it is, whatever is shown. */
  aheadAt = (at: number) => this.#place - (at * this.#start.fps) / 1000;

  get jumps(): number[] {
    return this.decisions.filter(({ next }) => next === "seek").map(({ at }) => at);
  }
}

/** One video, for `ms` or until its first jump. */
function play({ ms = 10_000, ...start }: Start & { ms?: number }) {
  random = 1;
  const video = new SimulatedVideo(start);
  let at = start.phase ?? 0;
  while (at < ms && video.jumps.length === 0) {
    video.refresh(at);
    at += 1000 / (start.hz ?? 60);
  }
  return { decisions: video.decisions, ahead: video.aheadAt(at) };
}

const refreshes = [50, 59.94, 60, 75, 120, 144, 165];

describe("a video that is on time", () => {
  test.each(refreshes)("is left alone on a %d Hz screen", (hz) => {
    for (const part of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      expect(play({ hz, phase: (part * 1000) / hz }).decisions).toEqual([]);
    }
  });

  test.each([24, 25, 30, 50, 60])("is left alone in a project of %d frames a second", (fps) => {
    for (const phase of [1, 5, 11, 15]) expect(play({ fps, phase }).decisions).toEqual([]);
  });

  test.each([0.1, 0.5, 0.95, 1.5, 2, 4, 10])("is left alone at %d times the speed", (speed) => {
    for (const phase of [1, 5, 11, 15]) {
      expect(play({ speed, phase, ms: 30_000 }).decisions).toEqual([]);
    }
  });

  test("is left alone when only its `currentTime` is off", () => {
    expect(play({ misleading: 0.8 }).decisions).toEqual([]);
  });

  test("does not swing back and forth on noisy times", () => {
    for (const phase of [0, 4, 8, 12]) {
      for (const ahead of [0, 0.2, -0.2]) {
        const { decisions } = play({ ahead, noise: 0.2, phase, ms: 60_000 });
        expect(decisions.length).toBeLessThanOrEqual(2);
      }
    }
  });
});

describe("a video that is off", () => {
  test.each([0.9, -0.9])("by %d frames is nudged, whatever `currentTime` says", (ahead) => {
    const { decisions, ahead: left } = play({ ahead, misleading: -ahead });
    expect(decisions.map(({ next }) => next)).toEqual([ahead > 0 ? 0.95 : 1.05, 1]);
    expect(Math.abs(left)).toBeLessThan(0.4);
  });

  test("by some frames hurries, and by more than a second jumps", () => {
    expect(play({ ahead: -10 }).decisions[0]?.next).toBe(1.5);
    expect(play({ ahead: 10 }).decisions[0]?.next).toBe(0.5);
    expect(play({ ahead: -40 }).decisions.map(({ next }) => next)).toEqual(["seek"]);
  });

  test("counts the clip's own speed as its usual one", () => {
    for (const speed of [0.5, 2]) {
      const { decisions, ahead } = play({ speed, ahead: -2 });
      expect(decisions.map(({ next }) => next)).toEqual([1.05, 1]);
      expect(Math.abs(ahead)).toBeLessThan(0.6);
    }
  });
});

// Only one picture comes for every seven or ten frames of the timeline, so a source frame is the
// least that can be told apart.
describe.each([0.1, 0.15, 0.2])("a video at %d times the speed", (speed) => {
  const watch = (start: Start) => {
    random = 1;
    const video = new SimulatedVideo({ speed, noise: 0.5, ...start });
    const places: number[] = [];
    for (let at = 0; at < 60_000; at += 1000 / 60) {
      video.refresh(at);
      // In source frames.
      places.push(video.aheadAt(at) * speed);
    }
    return { video, places };
  };

  test("is left alone while it is less than a source frame off", () => {
    for (const off of [-0.6, -0.4, 0, 0.4, 0.6]) {
      const { video } = watch({ ahead: off / speed });
      expect(video.decisions, `${off}`).toEqual([]);
    }
  });

  test("does not swing from one side of the clock to the other", () => {
    for (const off of [-2.5, -1.2, 1.2, 2.5]) {
      const { places } = watch({ ahead: off / speed });
      const beyond = Math.max(...places.map((place) => place * -Math.sign(off)));
      expect(beyond, `${off}`).toBeLessThan(0.6);
      expect(Math.max(...places.slice(-600).map(Math.abs)), `${off}`).toBeLessThan(0.8);
    }
  });
});

describe("footage that stands still while it should play", () => {
  /** Stands still once, early on in a minute. */
  function hiccup(start: Start) {
    random = 1;
    const video = new SimulatedVideo({ stallAt: 430, ...start });
    let lastOff = 0;
    for (let at = 0; at < 60_000; at += 1000 / 60) {
      video.refresh(at);
      const due = Math.floor((at * (start.fps ?? 30)) / 1000 + 1e-6);
      if (Math.abs(video.shown - due) > 1 / Math.min(1, start.speed ?? 1)) lastOff = at;
    }
    return { jumps: video.jumps, lastOff };
  }

  const stops = [120, 150, 200, 300, 500, 700, 900];
  const longStops = [1200, 1500, 2000, 3000];
  /** The first jump cannot know how long it takes. A stop that outlasts it misleads the second. */
  const mostJumps = (stallMs: number) => (stallMs > 2000 ? 3 : 2);

  test.each(stops)("for %d ms catches up without a jump, even if one would be slow", (stallMs) => {
    for (const seekMs of [40, 500, 3000]) {
      const { jumps, lastOff } = hiccup({ stallMs, seekMs, flowMs: 500 });
      expect(jumps).toEqual([]);
      expect(lastOff).toBeLessThan(430 + stallMs * 3 + 1000);
    }
  });

  test.each(longStops)("for %d ms is back on time after two or three jumps", (stallMs) => {
    for (const seekMs of [40, 100, 500, 1000, 2000]) {
      for (const flowMs of [0, 50, 120, 500, 1000]) {
        const { jumps, lastOff } = hiccup({ stallMs, seekMs, flowMs });
        const which = `a jump takes ${seekMs} ms and flows after ${flowMs} ms`;
        expect(jumps.length, which).toBeLessThanOrEqual(mostJumps(stallMs));
        expect(lastOff, which).toBeLessThan(430 + stallMs + 3000 + 3 * (seekMs + flowMs));
      }
    }
  });

  test.each([24, 60])("is back just as soon in a project of %d frames a second", (fps) => {
    for (const stallMs of [...stops, ...longStops]) {
      const { jumps, lastOff } = hiccup({ fps, stallMs, seekMs: 100, flowMs: 50 });
      expect(jumps.length).toBeLessThanOrEqual(mostJumps(stallMs));
      expect(lastOff).toBeLessThan(430 + stallMs + 4000);
    }
  });

  test.each([0.25, 0.5, 2, 4])("is back just as soon at %d times the speed", (speed) => {
    for (const stallMs of [...stops, ...longStops]) {
      const { jumps, lastOff } = hiccup({ speed, stallMs, seekMs: 100, flowMs: 50 });
      expect(jumps.length).toBeLessThanOrEqual(mostJumps(stallMs));
      expect(lastOff).toBeLessThan(430 + stallMs + 5000);
    }
  });

  test("speeds up at once, and jumps when it is a second behind", () => {
    const { decisions } = play({ stallAt: 2000 });
    expect(decisions.map(({ next }) => next)).toEqual([1.5, "seek"]);
    const [faster = 0, seek = 0] = decisions.map(({ at }) => at);
    expect(faster).toBeGreaterThan(2050);
    expect(faster).toBeLessThan(2200);
    expect(seek).toBeGreaterThan(2950);
    expect(seek).toBeLessThan(3100);
  });

  test("tries again from near the clock when jumps are too slow to get there", () => {
    const video = new SimulatedVideo({ stallAt: 430, stallMs: 1500, seekMs: 7000, flowMs: 500 });
    let furthestAhead = 0;
    for (let at = 0; at < 60_000; at += 1000 / 60) {
      video.refresh(at);
      furthestAhead = Math.max(furthestAhead, video.shown - (at * 30) / 1000);
    }
    expect(furthestAhead).toBeLessThanOrEqual(91);
    const { jumps } = video;
    const between = jumps.slice(1).map((at, index) => at - (jumps[index] ?? 0));
    expect(Math.min(...between)).toBeGreaterThan(7500);
  });

  test("is let play when it starts to flow only after the time for trying again", () => {
    // Every jump would empty the decoder once more just before its frames come, for ever.
    const { jumps, lastOff } = hiccup({ stallMs: 1500, seekMs: 40, flowMs: 3500 });
    expect(jumps.length).toBe(4);
    expect(lastOff).toBeLessThan(20_000);
  });

  test("jumps again when no frames come for three seconds", () => {
    const video = new SimulatedVideo({ stallAt: 430, seekMs: 100 });
    for (let at = 0; at < 10_000; at += 1000 / 60) video.refresh(at);
    expect(video.jumps.length).toBe(3);
    expect((video.jumps[1] ?? 0) - (video.jumps[0] ?? 0)).toBeGreaterThan(3000);
  });
});

describe("on a computer that is too slow", () => {
  /** For what part of a minute it is asked to play faster than usual, and how often to jump. */
  function strain(start: Start) {
    random = 1;
    const video = new SimulatedVideo({ seekMs: 500, flowMs: 500, ...start });
    let faster = 0;
    let rate: number | "seek" = 1;
    for (let at = 0; at < 60_000; at += 1000 / 60) {
      video.refresh(at);
      rate = video.decisions.at(-1)?.next ?? 1;
      if (rate !== "seek" && rate > 1.05) faster += 1000 / 60;
    }
    return { faster: faster / 60_000, jumps: video.jumps.length };
  }

  test.each([0.7, 0.9, 1])("a decoder that manages %d times the speed gets a rest", (most) => {
    // It would be asked to hurry nearly all the time, and only get further behind.
    expect(strain({ most, ahead: -10 }).faster).toBeLessThan(0.3);
  });

  test("a video may be off for longer before it jumps", () => {
    const stop = { stallAt: 430, stallMs: 2500 };
    expect(strain(stop).jumps).toBeGreaterThan(0);
    expect(strain({ ...stop, slowness: 3 }).jumps).toBe(0);
    // But not without end.
    expect(strain({ ...stop, stallMs: 5000, slowness: 10 }).jumps).toBeGreaterThan(0);
  });
});

describe("steering", () => {
  const MS = 1000 / 30;
  const make = () => {
    const steering = new Steering({ framesPerSecond: 30, refreshHz: 60, speed: 1 });
    steering.begin(0);
    return steering;
  };
  /** Frames shown exactly half a refresh after they were due, so on time, or `ahead` early. */
  const show = (steering: Steering, from: number, to: number, ahead = 0) => {
    for (let frame = from; frame < to; frame++) {
      steering.announce(frame + ahead, frame * MS + 1000 / 120);
    }
  };
  const at = (frame: number, claimed = frame) => ({
    ...{ now: frame * MS + 20, position: frame + 0.6, claimed: claimed + 0.6, rate: 1 },
  });

  test("trusts `currentTime` only for being more than a second off until three frames came", () => {
    const steering = make();
    show(steering, 1, 3, 2);
    expect(steering.decide(at(2))).toBe(1);
    expect(steering.decide(at(2, 31))).toBe(1);
    expect(steering.decide(at(2, 33))).toBe("seek");
  });

  test("uses only frames that came after the start or a change of rate", () => {
    const steering = make();
    show(steering, 1, 10, 2);
    steering.begin(10 * MS);
    show(steering, 10, 13);
    expect(steering.decide(at(12))).toBe(1);
    show(steering, 13, 17, 2);
    expect(steering.decide(at(16))).toBe(0.95);
    show(steering, 17, 19);
    expect(steering.decide({ ...at(18), rate: 0.95 })).toBe(0.95);
    show(steering, 19, 20);
    expect(steering.decide({ ...at(19), rate: 0.95 })).toBe(1);
  });

  test("does not count a frame before it is on the screen", () => {
    const steering = make();
    show(steering, 1, 3, 2);
    steering.announce(5, 3 * MS + 25);
    expect(steering.decide(at(3))).toBe(1);
  });

  test("does not take a video for stopped after a pause of the page", () => {
    for (const pause of [90, 130, 400]) {
      const steering = make();
      show(steering, 1, 11);
      expect(steering.decide(at(10))).toBe(1);
      const now = 10 * MS + 20 + pause;
      // Its next frame waits to be shown.
      steering.announce(Math.floor(now / MS), now + 8);
      const moment = (now: number) => ({ now, position: now / MS, claimed: now / MS, rate: 1 });
      expect(steering.decide(moment(now))).toBe(1);
      expect(steering.decide(moment(now + 17))).toBe(1);
    }
  });

  test("asks for no jump while one is still being answered", () => {
    const steering = make();
    show(steering, 1, 6);
    expect(steering.decide(at(40))).toBe("seek");
    for (let frame = 41; frame < 400; frame++) expect(steering.decide(at(frame, 40))).toBe(1);
    steering.sought(400 * MS);
    expect(steering.decide(at(401))).toBe(1);
  });

  test("aims at most three seconds ahead, and never past the last frame", () => {
    const steering = make();
    show(steering, 1, 6);
    let now = 40;
    for (let miss = 0; miss < 2; miss++) {
      expect(steering.decide(at(now))).toBe("seek");
      now += 200;
      steering.sought(now * MS);
      // It lands six seconds behind.
      for (let next = 0; next < 3; next++)
        steering.announce(now - 180 + next, (now + next) * MS + 1);
      now += 3;
    }
    expect(steering.decide(at(now))).toBe("seek");
    expect(steering.target(now, Infinity)).toBeGreaterThan(now + 60);
    expect(steering.target(now, Infinity)).toBeLessThanOrEqual(now + 90);
    expect(steering.target(now, now + 10)).toBe(now + 9.5);
    expect(steering.target(now, now)).toBe(now - 0.5);
  });
});

describe("two videos at once", () => {
  const MS = 1000 / 30;
  const make = () => {
    const group = new Set<Steering>();
    const both = [0, 1].map(
      () => new Steering({ framesPerSecond: 30, refreshHz: 60, speed: 1 }, group),
    ) as [Steering, Steering];
    for (const one of both) group.add(one);
    for (const one of both) one.begin(0);
    return both;
  };
  const show = (steering: Steering, from: number, to: number, ahead: number) => {
    for (let frame = from; frame < to; frame++) {
      steering.announce(frame, (frame - ahead) * MS + 1000 / 120);
    }
  };
  const at = (frame: number, rate = 1) => ({
    ...{ now: frame * MS + 20, position: frame + 0.6, claimed: frame + 0.6, rate },
  });

  test("on either side of the clock: only the one further from it gives way", () => {
    const [near, far] = make();
    show(near, 1, 8, 0.3);
    show(far, 1, 8, -0.6);
    // Asked first, the near one leaves it to the other.
    expect([near.decide(at(6)), far.decide(at(6))]).toEqual([1, 1.05]);
    expect([near.settled, far.settled]).toEqual([true, false]);
  });

  test("do not follow one that stands still", () => {
    const [still, playing] = make();
    show(still, 1, 6, -0.35);
    show(playing, 1, 6, 0.3);
    expect([still.decide(at(5)), playing.decide(at(5))]).toEqual([1, 1]);
    // Now 0.9 frame from where the other was, but that one has stopped since.
    show(playing, 6, 13, 0.55);
    still.decide(at(12));
    expect(playing.decide(at(12))).toBe(1);
  });
});

describe("the rescue of a video that jumps cannot get going", () => {
  /** Frames come while `flows` says so. Tells when a new video was asked for, and when it was lost. */
  function run(ms: number, flows: (at: number) => boolean) {
    const rescue = new Rescue();
    rescue.begin(0);
    const [renewed, lost]: [number[], number[]] = [[], []];
    for (let at = 0; at < ms; at += 1000 / 30) {
      if (flows(at)) rescue.sawFrame(at);
      if (rescue.mustRenew(at)) renewed.push(Math.round(at / 1000));
      if (rescue.isLost(at)) lost.push(at);
    }
    return { renewed, lostFrom: (lost[0] ?? 0) / 1000, lostUntil: (lost.at(-1) ?? 0) / 1000 };
  }

  test("does nothing while it plays, or stops for up to three seconds", () => {
    for (const stop of [0, 120, 500, 1000, 3000]) {
      const { renewed, lostFrom } = run(60_000, (at) => at < 5000 || at > 5000 + stop);
      expect([renewed, lostFrom]).toEqual([[], 0]);
    }
  });

  test("starts a new one after five seconds, and says so when that does not help", () => {
    const { renewed, lostFrom } = run(40_000, (at) => at < 5000);
    expect(renewed).toEqual([10, 20, 30]);
    expect(lostFrom).toBeCloseTo(13, 0);
  });

  test("is not fooled by the single frame that each jump gives", () => {
    const { renewed } = run(20_000, (at) => at < 5000 || Math.round(at / (1000 / 30)) % 60 === 0);
    expect(renewed[0]).toBe(10);
  });

  test("ends when the video plays again", () => {
    const { lostFrom, lostUntil } = run(60_000, (at) => at < 5000 || at > 30_000);
    expect(lostFrom).toBeCloseTo(13, 0);
    expect(lostUntil).toBeGreaterThan(29);
    expect(lostUntil).toBeLessThan(31);
  });

  test("does not count the time in which nothing could play, but never waits for the future", () => {
    const rescue = new Rescue();
    rescue.begin(0);
    // From 2 to 32 seconds nobody could see the window.
    rescue.skip(30_000, 32_000);
    expect(rescue.mustRenew(34_900)).toBe(false);
    expect(rescue.mustRenew(35_100)).toBe(true);
    // From 40 to 70, and at 65 the next clip began.
    rescue.begin(65_000);
    rescue.skip(30_000, 70_000);
    expect(rescue.mustRenew(74_900)).toBe(false);
    expect(rescue.mustRenew(75_100)).toBe(true);
  });

  test("comes later on a slow computer, where frames only take longer", () => {
    const rescue = new Rescue();
    rescue.begin(0);
    expect([rescue.mustRenew(14_900, 3), rescue.isLost(23_900, 3)]).toEqual([false, false]);
    expect([rescue.mustRenew(15_100, 3), rescue.isLost(24_100, 3)]).toEqual([true, true]);
    expect(rescue.mustRenew(45_000, 3)).toBe(false);
    expect(rescue.mustRenew(45_200, 3)).toBe(true);
    // Frames 900 ms apart are then still a video that plays.
    for (let at = 46_000; at < 52_000; at += 900) rescue.sawFrame(at, 3);
    expect(rescue.isLost(52_000, 3)).toBe(false);
  });
});
