import { describe, expect, it } from "vitest";

import { PlayClock, type SoundReading, audibleTime, frameAt, nextRate } from "./clock.ts";

const MS = 1 / 1000;

describe("frameAt", () => {
  it("gives the frame that is due at a time", () => {
    expect(frameAt(0, 30, 1800)).toBe(0);
    expect(frameAt(0.0333, 30, 1800)).toBe(0);
    expect(frameAt(0.0334, 30, 1800)).toBe(1);
    expect(frameAt(59.99, 30, 1800)).toBe(1799);
  });

  it("does not lose a frame to rounding", () => {
    for (let frame = 0; frame < 1800; frame++) expect(frameAt(frame / 30, 30, 1800)).toBe(frame);
  });

  it("stays inside the video", () => {
    expect(frameAt(-1, 30, 1800)).toBe(0);
    expect(frameAt(61, 30, 1800)).toBe(1799);
  });
});

describe("audibleTime", () => {
  it("moves the output's last report forward to now", () => {
    const reading: SoundReading = { running: true, outputTime: 2, outputAt: 1000, currentTime: 2.04, latency: 0.03 };
    expect(audibleTime(reading, 1010, true)).toBeCloseTo(2.01);
  });

  it("uses the sound's own time less its delay when the output reports nothing", () => {
    const reading: SoundReading = { running: true, outputTime: 0, outputAt: 0, currentTime: 2.04, latency: 0.03 };
    expect(audibleTime(reading, 1010, false)).toBeCloseTo(2.01);
  });
});

/** A made-up sound output that a test can stop, or move. */
function fakeSound() {
  let time = 5;
  const sound = {
    running: true,
    stuck: false,
    reports: true,
    advance(ms: number) {
      if (!sound.stuck) time += ms * MS;
    },
    skip(ms: number) {
      time += ms * MS;
    },
    read(now: number): SoundReading {
      return { running: sound.running, outputTime: sound.reports ? time : 0, outputAt: sound.stuck ? 1 : now, currentTime: time + 0.03, latency: 0.03 };
    },
  };
  return sound;
}

/** Runs a clock for a while in 10 ms steps and gives back the last position. */
function play(clock: PlayClock, sound: ReturnType<typeof fakeSound>, from: number, ms: number) {
  let position = 0;
  for (let step = 1; step <= ms / 10; step++) {
    sound.advance(10);
    position = clock.position(from + step * 10);
  }
  return position;
}

describe("PlayClock", () => {
  it("follows the sound from the moment the sound starts", () => {
    const sound = fakeSound();
    const clock = new PlayClock((now) => sound.read(now));
    clock.startAt(1000, 0.2, 5.1); // Second 0.2 of the clip is heard at second 5.1 of the output.
    expect(clock.position(1000)).toBeCloseTo(0.1);
    expect(play(clock, sound, 1000, 1000)).toBeCloseTo(1.1);
    expect(clock.source).toBe("sound");
    expect(clock.lostSound).toBe(false);
  });

  it("knows which second of the clip a moment of the output holds", () => {
    const sound = fakeSound();
    const clock = new PlayClock((now) => sound.read(now));
    clock.startAt(1000, 0.2, 5.1);
    expect(clock.clipSecondAt(5.1)).toBeCloseTo(0.2);
    expect(clock.clipSecondAt(6.9)).toBeCloseTo(2);
  });

  it("follows the sound, not the system timer, when the two run at different speeds", () => {
    const sound = fakeSound();
    const clock = new PlayClock((now) => sound.read(now));
    clock.startAt(0, 0, 5);
    let position = 0;
    for (let step = 1; step <= 1000; step++) {
      sound.advance(9.99);
      position = clock.position(step * 10);
    }
    expect(position).toBeCloseTo(9.99);
    expect(clock.driftMs).toBeCloseTo(-10, 0);
  });

  it("never goes backward", () => {
    const sound = fakeSound();
    const clock = new PlayClock((now) => sound.read(now));
    clock.startAt(0, 0, 5);
    const before = play(clock, sound, 0, 500);
    sound.skip(-12);
    expect(clock.position(501)).toBe(before);
  });

  it("carries on with the system timer from the same place when the sound stops", () => {
    const sound = fakeSound();
    const clock = new PlayClock((now) => sound.read(now));
    clock.startAt(0, 0, 5);
    play(clock, sound, 0, 1000);
    sound.running = false;
    clock.position(1010);
    expect(clock.position(2000)).toBeCloseTo(2, 1);
    expect(clock.lostSound).toBe(true);
    expect(clock.source).toBe("system");
  });

  it.each([true, false])("notices a sound output that says it runs but does not move (reports its time: %s)", (reports) => {
    const sound = fakeSound();
    sound.reports = reports;
    const clock = new PlayClock((now) => sound.read(now));
    clock.startAt(0, 0, 5);
    play(clock, sound, 0, 1000);
    sound.stuck = true;
    const position = play(clock, sound, 1000, 1000);
    expect(clock.lostSound).toBe(true);
    expect(position).toBeCloseTo(2, 1);
  });

  it("calls a jump of more than a frame lost sound", () => {
    const sound = fakeSound();
    const clock = new PlayClock((now) => sound.read(now));
    clock.startAt(0, 0, 5);
    play(clock, sound, 0, 500);
    sound.skip(-20);
    play(clock, sound, 500, 100);
    expect(clock.lostSound).toBe(false);
    sound.skip(-60);
    play(clock, sound, 600, 100);
    expect(clock.lostSound).toBe(true);
  });

  it("uses the system timer when there is no sound output", () => {
    const clock = new PlayClock(null);
    clock.startAt(100, 0.5, 0);
    expect(clock.position(1100)).toBeCloseTo(1.5);
    expect(clock.source).toBe("system");
    expect(clock.lostSound).toBe(false);
  });
});

describe("nextRate", () => {
  it("leaves a video alone while it could not be shown closer to its time", () => {
    expect(nextRate(0.74, 1)).toBe(1);
    expect(nextRate(-0.74, 1)).toBe(1);
  });

  it("slows a video that is ahead a little and speeds up one that is behind", () => {
    expect(nextRate(0.75, 1)).toBe(0.95);
    expect(nextRate(-3, 1)).toBe(1.05);
  });

  it("hurries a video that is up to a second off, because a jump can take longer than that", () => {
    expect(nextRate(-3.01, 1)).toBe(1.5);
    expect(nextRate(-30, 1.05)).toBe(1.5);
    expect(nextRate(30, 1)).toBe(0.5);
    // And takes it easy over the last stretch.
    expect(nextRate(-2.9, 1.5)).toBe(1.05);
    expect(nextRate(-0.3, 1.5)).toBe(1.05);
    expect(nextRate(0.3, 0.5)).toBe(0.95);
    expect(nextRate(-0.05, 1.5)).toBe(1);
  });

  it("keeps correcting until the video is back in place", () => {
    expect(nextRate(-0.3, 1.05)).toBe(1.05);
    expect(nextRate(-0.05, 1.05)).toBe(1);
    expect(nextRate(0.2, 1.05)).toBe(1);
  });

  it("asks for a seek when a video is more than a second off", () => {
    expect(nextRate(30.01, 1)).toBe("seek");
    expect(nextRate(-30.01, 1.5)).toBe("seek");
  });
});
