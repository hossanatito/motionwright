import { afterEach, describe, expect, test, vi } from "vitest";
import type { Clip } from "../../../apps/desktop/src/real-app.ts";
import { findSamples, PIECE, partsOf, SoundFile } from "./sound.ts";

const text = (words: string) => [...words].map((letter) => letter.charCodeAt(0));
const number = (value: number, bytes: number) =>
  Array.from({ length: bytes }, (_, n) => Math.floor(value / 256 ** n) % 256);
const chunk = (name: string, body: number[], size = body.length) => [
  ...text(name),
  ...number(size, 4),
  ...body,
];
const format = ({ code = 1, channels = 2, rate = 48000, bits = 16 } = {}) =>
  chunk("fmt ", [
    ...number(code, 2),
    ...number(channels, 2),
    ...number(rate, 4),
    ...number((rate * channels * bits) / 8, 4),
    ...number((channels * bits) / 8, 2),
    ...number(bits, 2),
  ]);
const head = (...chunks: number[][]) =>
  new Uint8Array([...text("RIFF"), ...number(0xffffffff, 4), ...text("WAVE"), ...chunks.flat()]);

describe("a WAV file", () => {
  test("says where its samples are", () => {
    expect(findSamples(head(format(), chunk("data", [], 400)))).toEqual({ start: 44, bytes: 400 });
  });

  test("may have other parts before them, also of an odd length", () => {
    const list = [...chunk("LIST", [1, 2, 3]), 0];
    const found = findSamples(head(format(), list, chunk("data", [], 400)));
    expect(found).toEqual({ start: 56, bytes: 400 });
  });

  test("of more than 4 GB says so elsewhere", () => {
    const large = [...text("RF64"), ...number(0xffffffff, 4), ...text("WAVE")];
    const sizes = chunk("ds64", [
      ...number(6e9, 8),
      ...number(5e9, 8),
      ...number(1, 8),
      0,
      0,
      0,
      0,
    ]);
    const data = chunk("data", [], 0xffffffff);
    const found = findSamples(new Uint8Array([...large, ...sizes, ...format(), ...data]));
    expect(found).toEqual({ start: 80, bytes: 5e9 });
  });

  test.each([
    ["is another kind of file", new Uint8Array(100)],
    ["has another rate", head(format({ rate: 44100 }), chunk("data", [], 4))],
    ["has one channel", head(format({ channels: 1 }), chunk("data", [], 4))],
    ["has other samples", head(format({ bits: 24 }), chunk("data", [], 4))],
    ["ends before its samples", head(format())],
  ])("is refused when it %s", (_, bytes) => {
    expect(() => findSamples(bytes)).toThrow();
  });
});

describe("the pieces of a sound", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Every sample is its own number, and the right one the same below zero. */
  function serve(samples: number, { most = Infinity, ranges = true } = {}) {
    const file = new Uint8Array(44 + samples * 4);
    file.set(head(format(), chunk("data", [], samples * 4)));
    const view = new DataView(file.buffer);
    for (let n = 0; n < samples; n++) {
      view.setInt16(44 + n * 4, n % 32768, true);
      view.setInt16(46 + n * 4, -(n % 32768), true);
    }
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, { headers }: { headers: { Range: string } }) => {
      asked.push(headers.Range);
      if (!ranges) return new Response(file);
      const [from = 0, to = 0] = (headers.Range.match(/\d+/g) ?? []).map(Number);
      if (from >= file.length) return new Response(null, { status: 416 });
      const end = Math.min(to + 1, file.length, from + most);
      return new Response(file.slice(from, end), {
        status: 206,
        headers: { "Content-Range": `bytes ${from}-${end - 1}/${file.length}` },
      });
    });
    return asked;
  }
  const first = (samples: Float32Array | undefined) => Math.round((samples?.[0] ?? 0) * 32768);

  test("are ten seconds long, and the last one shorter", async () => {
    serve(PIECE + 1000);
    const sound = new SoundFile("sound");
    const [one, two, three] = [await sound.piece(0), await sound.piece(1), await sound.piece(2)];
    expect(PIECE).toBe(480_000);
    expect(one?.[0].length).toBe(PIECE);
    expect(one?.[0][7]).toBeCloseTo(7 / 32768, 9);
    expect(one?.[1][7]).toBeCloseTo(-7 / 32768, 9);
    expect(two?.[0].length).toBe(1000);
    expect(first(two?.[0])).toBe(PIECE % 32768);
    expect(three).toBeUndefined();
  });

  test("are put together when each answer is shorter than asked", async () => {
    // Not a whole number of samples either.
    const asked = serve(PIECE, { most: 700_001 });
    const piece = await new SoundFile("sound").piece(0);
    expect(piece?.[0].length).toBe(PIECE);
    expect(piece?.[0].every((value, n) => Math.round(value * 32768) === n % 32768)).toBe(true);
    expect(asked.length).toBe(4);
  });

  test("come out of the whole file when that is all there is", async () => {
    const asked = serve(PIECE + 5, { ranges: false });
    const sound = new SoundFile("sound");
    expect(first((await sound.piece(1))?.[0])).toBe(PIECE % 32768);
    expect((await sound.piece(0))?.[0].length).toBe(PIECE);
    expect(asked.length).toBe(1);
  });

  test("are fetched once, and again after a failure", async () => {
    const asked = serve(10);
    const sound = new SoundFile("sound");
    const both = await Promise.all([sound.piece(0), sound.piece(0)]);
    expect(both[0]).toBe(both[1]);
    expect(asked.length).toBe(2);

    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    const missing = new SoundFile("missing");
    await expect(missing.piece(0)).rejects.toThrow();
    serve(10);
    expect((await missing.piece(0))?.[0].length).toBe(10);
  });
});

describe("the parts of a clip's sound", () => {
  const clip = (own: Partial<Clip>) =>
    ({ start: 0, length: 300, trimStart: 0, speedPercent: 100, ...own }) as Clip;

  test("begin and end with the clip", () => {
    expect(partsOf(clip({ start: 30, length: 60, trimStart: 15 }), 30)).toEqual([
      { piece: 0, offset: 24_000, start: 48_000, length: 96_000 },
    ]);
  });

  test("are read from the file at the clip's speed, so the trim is shorter there", () => {
    const [part] = partsOf(clip({ trimStart: 900, speedPercent: 200 }), 30);
    expect(part).toEqual({ piece: 1, offset: 240_000, start: 0, length: 240_000 });
  });

  test("follow each other without a gap or an overlap, whatever the numbers", () => {
    for (const framesPerSecond of [24, 30, 60, 24000 / 1001, 30000 / 1001]) {
      for (const speedPercent of [10, 29, 100, 133, 1000]) {
        for (const trimStart of [0, 1, 299, 1301]) {
          for (const start of [0, 7, 100_001]) {
            const own = clip({ start, length: 1999, trimStart, speedPercent });
            const parts = partsOf(own, framesPerSecond);
            const { start: begin = -1 } = parts[0] ?? {};
            expect(begin).toBe(Math.round((start / framesPerSecond) * 48_000));
            let [at, place] = [begin, (parts[0]?.piece ?? 0) * PIECE + (parts[0]?.offset ?? 0)];
            for (const part of parts) {
              expect(part.start).toBe(at);
              expect(part.piece * PIECE + part.offset).toBe(place);
              expect(part.length).toBeGreaterThan(0);
              expect(part.offset + part.length).toBeLessThanOrEqual(PIECE);
              at += part.length;
              place += part.length;
            }
            expect(at).toBe(Math.round(((start + 1999) / framesPerSecond) * 48_000));
          }
        }
      }
    }
  });
});
