// The sound of a project with an output that is acted out, and files that fail in all ways.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Clip, ProjectState } from "../../../apps/desktop/src/real-app.ts";
import { SAMPLE_RATE, type SoundOutput } from "./sound.ts";
import { Sounds } from "./sounds.ts";
import type { PreviewSource } from "./stage.ts";

const SECONDS = 45;
/** What the file at each address does when it is asked for. */
let answers: Record<string, "fine" | "refuse" | "silence">;
let asked: { url: string; at: number }[];

const param = () => ({
  ...{ value: 1, setTargetAtTime() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
  cancelScheduledValues() {},
});
const node = () => ({ gain: param(), connect: (to: unknown) => to, disconnect() {} });
/** The stretches that were handed over to be heard, in seconds of the output. */
let heard: { at: number; offset: number; seconds: number; early: number }[];
/** How long it takes to hand a piece over, and how much time has passed with that. */
let handover: { takes: number; passed: number };
class Context {
  destination = node();
  get currentTime() {
    return performance.now() / 1000 + handover.passed;
  }
  createGain = node;
  createBuffer(_: number, length: number) {
    handover.passed += handover.takes;
    return { length, copyToChannel() {} };
  }
  createBufferSource = () => ({
    ...node(),
    start: (at: number, offset: number, seconds: number) => {
      heard.push({ at, offset, seconds, early: at - this.currentTime });
    },
    stop() {},
  });
}

const head = () => {
  const bytes = Buffer.alloc(44);
  bytes.write("RIFF\0\0\0\0WAVEfmt ", 0, "latin1");
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(SAMPLE_RATE, 24);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36, "latin1");
  bytes.writeUInt32LE(SECONDS * SAMPLE_RATE * 4, 40);
  return bytes;
};
const size = 44 + SECONDS * SAMPLE_RATE * 4;

beforeEach(() => {
  vi.useFakeTimers();
  [answers, asked, heard] = [{}, [], []];
  handover = { takes: 0, passed: 0 };
  vi.stubGlobal(
    "fetch",
    async (
      url: string,
      { headers, signal }: { headers: { Range: string }; signal: AbortSignal },
    ) => {
      asked.push({ url, at: performance.now() });
      const answer = answers[url] ?? "fine";
      if (answer === "refuse") return new Response(null, { status: 500 });
      if (answer === "silence") {
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("given up")));
        });
      }
      const [from = 0, to = 0] = (headers.Range.match(/\d+/g) ?? []).map(Number);
      const end = Math.min(to + 1, size);
      const bytes = from === 0 ? head() : Buffer.alloc(Math.max(0, end - from));
      return new Response(bytes, {
        ...{ status: 206, headers: { "Content-Range": `bytes ${from}-${end - 1}/${size}` } },
      });
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const clip = (id: string, start: number): Clip => ({
  ...{ id, source: { type: "media", mediaId: id }, start, length: SECONDS * 30, trimStart: 0 },
  ...{ speedPercent: 100, volumePercent: 100, fadeIn: 0, fadeOut: 0, fit: "contain" },
  transitionIn: null,
});

/** These clips one after the other, and the time that passes over them. */
function open(...ids: string[]) {
  const clips = ids.map((id, index) => clip(id, index * SECONDS * 30));
  const state = {
    folder: "project",
    project: {
      frameRate: { num: 30, den: 1 },
      media: ids.map((id) => ({ id, kind: "audio", hasAudio: true })),
      tracks: [{ kind: "sound", muted: false, hidden: false, clips }],
    },
  } as unknown as ProjectState;
  const app = { soundUrl: async (id: string) => id } as unknown as PreviewSource;
  const sounds = new Sounds(app, { context: new Context() } as unknown as SoundOutput, () => {});
  let second = 0;
  const see = () => {
    const near = clips.filter(({ start, length }) => {
      return start <= second * 30 + 60 && start + length + 60 > second * 30;
    });
    sounds.update(
      state,
      near.map((clip) => ({ clip, trackIndex: 0 })),
      second,
    );
    sounds.tick(second);
  };
  return {
    sounds,
    clips: clips as [Clip, ...Clip[]],
    /** As the stage does it, four times a second. */
    async pass(seconds: number, { isPlaying = false } = {}) {
      for (let count = 0; count < seconds * 4; count++) {
        see();
        await vi.advanceTimersByTimeAsync(250);
        if (isPlaying) second += 0.25;
      }
      see();
    },
    goTo(to: number) {
      second = to;
    },
    play() {
      sounds.play(performance.now() / 1000 + 0.12 - second, second);
    },
  };
}

const CANNOT = "The sound of this clip cannot be played.";

describe("the first moment", () => {
  // The output's time goes on while the pieces are handed over.
  test.each([
    ["is heard of every clip on a computer that takes its time", 0.015, 0],
    ["is cut off, but nothing is heard late, if it takes far too long", 0.2, 0.4 + 0.1 - 0.12],
  ])("%s", async (_, takes, cut) => {
    const { clips, pass, play } = open("one", "two", "three", "four");
    for (const clip of clips) clip.start = 0;
    await pass(1);
    handover.takes = takes;
    const start = performance.now() / 1000 + 0.12;
    play();
    expect(heard).toHaveLength(4);
    for (const { at, offset, early } of heard) {
      expect(at - offset).toBeCloseTo(start, 4);
      expect(early).toBeGreaterThanOrEqual(0.05 - 1e-4);
    }
    expect(heard[1]?.offset).toBeCloseTo(cut, 4);
    if (cut === 0) expect(heard.map(({ offset }) => offset)).toEqual([0, 0, 0, 0]);
  });
});

describe("a piece of sound that fails", () => {
  test("once is there a moment later, and nobody is told", async () => {
    answers.song = "refuse";
    const { sounds, clips, pass, play } = open("song");
    await pass(0.25);
    answers.song = "fine";
    play();
    await pass(2, { isPlaying: true });
    expect(heard.length).toBeGreaterThan(0);
    expect(sounds.problemOf(clips[0])).toBeUndefined();
  });

  test("again and again is tried on and on, and told of until it comes", async () => {
    answers.song = "refuse";
    const { sounds, clips, pass, play } = open("song");
    await pass(1);
    expect(sounds.problemOf(clips[0])).toBeUndefined();
    await pass(2);
    expect(sounds.problemOf(clips[0])).toBe(CANNOT);
    expect(sounds.isWaiting(clips[0])).toBe(true);
    await pass(30);
    expect(asked.length).toBeGreaterThan(8);
    expect(asked.length).toBeLessThan(15);

    answers.song = "fine";
    await pass(5);
    expect(sounds.problemOf(clips[0])).toBeUndefined();
    expect(sounds.isWaiting(clips[0])).toBe(false);
    play();
    await pass(1, { isPlaying: true });
    expect(heard.length).toBeGreaterThan(0);
  });

  test("in the middle of a clip is told of, and the rest is heard", async () => {
    const { sounds, clips, pass, play } = open("song");
    await pass(1);
    play();
    await pass(1, { isPlaying: true });
    answers.song = "refuse";
    // The piece from second 20 on is asked for at second 8.
    await pass(10, { isPlaying: true });
    expect(sounds.problemOf(clips[0])).toBe(CANNOT);
    const before = heard.length;
    answers.song = "fine";
    await pass(6, { isPlaying: true });
    expect(sounds.problemOf(clips[0])).toBeUndefined();
    expect(heard.length).toBeGreaterThan(before);
  });

  test("by never answering is said to be on its way, then given up on and tried again", async () => {
    answers.song = "silence";
    const { sounds, clips, pass } = open("song");
    await pass(2);
    const note = "Getting the sound of this clip ready.";
    expect(sounds.noteOf(clips[0], performance.now())).toBe(note);
    await pass(40);
    expect(sounds.problemOf(clips[0])).toBe(CANNOT);
    expect(asked.length).toBeGreaterThan(3);
    answers.song = "fine";
    await pass(15);
    expect(sounds.problemOf(clips[0])).toBeUndefined();
    expect(sounds.noteOf(clips[0], performance.now())).toBeUndefined();
  });
});

describe("the memory for sound", () => {
  const LIMIT = 100_000_000;
  const names = Array.from({ length: 30 }, (_, index) => `song${index}`);

  test("has one limit for all files, and what is due is always there", {
    // It goes through more than twenty minutes of sound.
    timeout: 60_000,
  }, async () => {
    const { sounds, pass, goTo, play } = open(...names);
    for (let second = 0; second < names.length * SECONDS; second += 5) {
      goTo(second);
      await pass(0.25);
    }
    // More than twice as much has come by now.
    expect(asked.length * 3_840_000).toBeGreaterThan(2 * LIMIT);
    expect(sounds.memory.bytes).toBeLessThanOrEqual(LIMIT);
    expect(sounds.memory.bytes).toBeGreaterThan(LIMIT / 2);
    const before = asked.length;
    play();
    await pass(0.5, { isPlaying: true });
    expect(heard.length).toBeGreaterThan(0);
    expect(asked.length).toBe(before);
  });

  test("never lets go of a piece that is due, even if that is more than the limit", async () => {
    const { sounds, pass } = open("song");
    const tight = new (sounds.memory.constructor as new (limit: number) => typeof sounds.memory)(1);
    Object.defineProperty(sounds, "memory", { value: tight });
    await pass(1);
    expect(tight.bytes).toBe(3_840_000);
  });
});
