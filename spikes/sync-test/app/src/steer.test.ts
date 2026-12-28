import { describe, expect, it } from "vitest";

import { LeadIn, staysTogether } from "./measure.ts";
import { Steering } from "./steer.ts";

const FRAME_MS = 1000 / 30;

interface Start {
  hz?: number;
  /** How many frames off the clock it starts. */
  ahead?: number;
  /** How far `currentTime` is from what is shown, in frames. */
  misleading?: number;
  /** How far a frame's time may be out, in frames. */
  noise?: number;
  /** When the first refresh comes, in ms. */
  phase?: number;
  /** 2 lets a new frame come only with every second refresh, as Chrome does with a 30-frame video at 60 Hz. */
  rhythm?: number;
  /** Which refreshes those are. */
  beat?: number;
  stallAt?: number;
}

let random = 1;
const upTo = (most: number) => (((random = (random * 48271) % 2147483647) / 2147483647) * 2 - 1) * most;

/** A video whose frames come on the screen at the first refresh after they are due. */
class SimulatedVideo {
  readonly steering: Steering;
  readonly decisions: { at: number; next: number | "seek" }[] = [];
  readonly #start: Required<Start>;
  #place: number;
  #rate = 1;
  #refreshes = 0;
  shown: number;

  constructor(start: Start) {
    this.#start = { hz: 60, ahead: 0, misleading: 0, noise: 0, phase: 0, rhythm: 1, beat: 0, stallAt: Infinity, ...start };
    this.steering = new Steering(this.#start.hz);
    this.#place = this.#start.ahead + this.#start.phase / FRAME_MS;
    this.shown = Math.floor(this.#place);
    this.steering.restart(-1);
    this.steering.startCounting();
  }

  refresh(at: number): void {
    const { hz, misleading, noise, rhythm, beat, stallAt } = this.#start;
    const due = Math.floor(this.#place + 1e-6);
    if (this.#refreshes++ % rhythm === beat && due > this.shown && at < stallAt) {
      this.shown = due;
      this.steering.announce(due, at + upTo(noise) * FRAME_MS);
    }
    const next = this.steering.decide({ now: at, position: at / 1000, currentTime: (this.#place + misleading) / 30, rate: this.#rate });
    if (next !== this.#rate) this.decisions.push({ at, next });
    this.#rate = next === "seek" ? 1 : next;
    this.#place += (1000 / hz / FRAME_MS) * this.#rate;
  }

  /** How far ahead of the clock it is, whatever is shown. */
  aheadAt = (at: number) => this.#place - at / FRAME_MS;
}

/** One video, for `ms` or until its first jump. */
function play({ ms = 10_000, ...start }: Start & { ms?: number }) {
  random = 1;
  const video = new SimulatedVideo(start);
  let at = start.phase ?? 0;
  while (at < ms && video.decisions.at(-1)?.next !== "seek") {
    video.refresh(at);
    at += 1000 / (start.hz ?? 60);
  }
  return { decisions: video.decisions, video: video.aheadAt(at), steering: video.steering };
}

/**
 * Three videos on one screen. Counts the refreshes at which the test would call them off, from
 * `countFrom` ms on, or from when the test itself would begin to measure.
 */
function playTogether(ahead: number[], start: Start, ms = 25_000, countFrom: number | "lead-in" = 5000) {
  random = 1;
  const videos = ahead.map((ahead, index) => new SimulatedVideo({ ...start, ahead, beat: index % (start.rhythm ?? 1) }));
  Steering.together(videos.map(({ steering }) => steering));
  const leadIn = new LeadIn();
  let measuring = false;
  let off = 0;
  for (let at = start.phase ?? 0; at < ms; at += 1000 / (start.hz ?? 60)) {
    // As in the test itself: first what is on the screen now, and then what to do about it.
    const settled = videos.every(({ steering }) => steering.settled);
    for (const video of videos) video.refresh(at);
    const [footage, hyperframes, remotion] = videos.map((video) => video.shown) as [number, number, number];
    const sample = { at, clock: Math.floor(at / FRAME_MS + 1e-6), shown: { footage, hyperframes, remotion } };
    measuring ||= countFrom === "lead-in" ? leadIn.isOver(sample, settled) : at > countFrom;
    if (measuring && !staysTogether(sample)) off++;
  }
  return { off, decisions: videos.map((video) => video.decisions), late: leadIn.late, stillCorrecting: leadIn.stillCorrecting };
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

  describe("keeps three videos together", () => {
    const starts = [[0.7, -0.7, 0], [0.6, -0.6, 0.1], [0.5, -0.65, -0.2], [-0.7, 0.4, 0.4], [0.7, 0.7, -0.4], [-0.6, -0.6, 0.6], [0, 0, 0]];

    it.each([
      { hz: 50 },
      { hz: 59.94 },
      { hz: 60 },
      { hz: 60, rhythm: 2 },
      { hz: 75 },
      { hz: 120 },
      { hz: 144 },
      { hz: 165 },
    ])("on a $hz Hz screen (rhythm $rhythm)", (screen) => {
      for (const ahead of starts) {
        for (const phase of [0, 4, 8, 12, 20, 28]) {
          for (const noise of [0, 0.2]) {
            const { off, decisions } = playTogether(ahead, { ...screen, phase, noise });
            const which = `started at ${ahead}, phase ${phase}, noise ${noise}`;
            expect(off, `moments off, ${which}`).toBe(0);
            for (const changes of decisions) expect(changes.length, `changes of speed, ${which}`).toBeLessThanOrEqual(4);
          }
        }
      }
    });

    it.each([60, 165])("from the moment measuring begins, wherever they start on a %d Hz screen", (hz) => {
      random = 5;
      const cases = Array.from({ length: 300 }, (_, index) => ({ ahead: [upTo(0.9), upTo(0.9), upTo(0.9)], phase: ((1 + upTo(1)) / 2) * (1000 / hz), noise: [0, 0.1, 0.2][index % 3]! }));
      const results = cases.map(({ ahead, ...start }) => playTogether(ahead, { hz, ...start }, 5000, "lead-in"));
      expect(results.filter(({ off }) => off > 0)).toEqual([]);
      expect(results.filter(({ late, stillCorrecting }) => late.length > 0 || stillCorrecting)).toEqual([]);
    });

    it("by moving only the one that is further from the clock, towards the clock", () => {
      const { decisions } = playTogether([0.6, -0.3, 0], { hz: 165 });
      expect(decisions.map((changes) => changes.map(({ next }) => next))).toEqual([[0.95, 1], [], []]);
    });

    it("by moving only one when both are as far from it", () => {
      const { decisions } = playTogether([0.5, -0.5], { hz: 165 });
      expect(decisions.map((changes) => changes.length).sort()).toEqual([0, 2]);
    });

    const show = (steering: Steering, from: number, to: number, early: number) => {
      for (let frame = from; frame < to; frame++) steering.announce(frame, (frame - early) * FRAME_MS + 1000 / 120);
    };

    it("without moving the second while the first is on its way", () => {
      const [first, second] = [new Steering(60), new Steering(60)];
      Steering.together([first, second]);
      for (const steering of [first, second]) steering.restart(0);
      show(first, 1, 6, 0.35);
      show(second, 1, 6, -0.35);
      expect([first.decide(at(5)), second.decide(at(5))]).toEqual([1, 1]);
      show(first, 6, 12, 0.45);
      show(second, 6, 12, -0.45);
      // `second` is as far off, but `first` has just been told to slow down.
      expect([first.decide(at(11)), second.decide(at(11))]).toEqual([0.95, 1]);
    });

    it("and does not call one settled that is about to give way", () => {
      const [first, second] = [new Steering(60), new Steering(60)];
      Steering.together([first, second]);
      for (const steering of [first, second]) steering.restart(0);
      expect(first.settled).toBe(false); // Nothing is known of it yet.
      show(first, 1, 6, 0.5);
      show(second, 1, 6, -0.4);
      // When `first` was asked, nothing was known of `second`. It will slow down when asked again.
      expect([first.decide(at(5)), second.decide(at(5))]).toEqual([1, 1]);
      expect([first.settled, second.settled]).toEqual([false, true]);
      expect(first.decide(at(5))).toBe(0.95);
      expect(first.settled).toBe(false);
    });

    it("without following one that stands still", () => {
      const [still, playing] = [new Steering(60), new Steering(60)];
      Steering.together([still, playing]);
      for (const steering of [still, playing]) steering.restart(0);
      show(still, 1, 6, -0.35);
      show(playing, 1, 6, 0.3);
      expect([still.decide(at(5)), playing.decide(at(5))]).toEqual([1, 1]);
      // Now 0.9 frame from where the other was, but that one has stopped since.
      show(playing, 6, 13, 0.55);
      still.decide(at(12));
      expect(playing.decide(at(12))).toBe(1);
    });
  });

  it("does not take a video for stalled after a pause of the page, while its next frame is waiting", () => {
    for (const pause of [90, 105, 130, 160, 400]) {
      const steering = new Steering(60);
      steering.restart(0);
      showFrames(steering, 1, 11);
      expect(steering.decide(at(10))).toBe(1);
      const now = 10 * FRAME_MS + 20 + pause;
      const due = Math.floor(now / FRAME_MS);
      steering.announce(due, now + 8);
      const moment = (now: number) => ({ now, position: now / 1000, currentTime: now / 1000, rate: 1 });
      expect(steering.decide(moment(now)), `${pause} ms`).toBe(1);
      expect(steering.decide(moment(now + 17)), `${pause} ms, one refresh later`).toBe(1);
      expect(steering.result().seeks).toBe(0);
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
