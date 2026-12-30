import type { Page } from "puppeteer-core";
import { describe, expect, test, vi } from "vitest";
import { Painter } from "../src/painter.ts";

// What cannot be brought about in a real Chrome. test/faults.test.ts has the rest.

type Looks = [id: number, cpuTime: number][][];

/** A painter that is watched, for which Chrome tells of `left`, one after another. */
async function watched(
  left: Looks,
  chrome: { takes: number; otherwise?: Looks[number] } = { takes: 0 },
  logged: string[] = [],
): Promise<Painter> {
  const others = [{ type: "browser", id: 1, cpuTime: 1 }];
  const send = async () => {
    const painters = left.shift() ?? chrome.otherwise ?? [];
    if (chrome.takes > 0) await new Promise((done) => setTimeout(done, chrome.takes));
    return {
      processInfo: [...others, ...painters.map(([id, cpuTime]) => ({ type: "GPU", id, cpuTime }))],
    };
  };
  const target = () => ({ createCDPSession: async () => ({ send }) });
  const page = { screenshot: async () => {}, browser: () => ({ target }) } as unknown as Page;
  const painter = new Painter(page, (text) => logged.push(text));
  await painter.watch();
  return painter;
}

/** Whether each look after the first one says that the program has ended. */
async function seen(looks: Looks): Promise<boolean[]> {
  const left = [...looks];
  const painter = await watched(left);
  const answers: boolean[] = [];
  while (left.length > 0) answers.push(await painter.hasStopped());
  return answers;
}

test.each<[string, Looks, boolean[]]>([
  ["one that works on", [[[7, 1]], [[7, 1]], [[7, 3]]], [false, false]],
  ["another one", [[[7, 1]], [[8, 0]], [[8, 1]]], [true, true]],
  ["none any more", [[[7, 1]], []], [true]],
  // Chrome on Windows measures in another way as soon as it can, and these are what it said then.
  ["one that seems to have used less", [[[6964, 0.125]], [[6964, 0.08592]]], [false]],
  [
    "one that seems to have used less, later on",
    [[[9968, 0.09375]], [[9968, 0.109375]], [[9968, 0.088715]], [[9968, 0.3]]],
    [false, false, false],
  ],
  // This is what it says where it cannot measure at all.
  ["one that seems to have used nothing", [[[7, 1]], [[7, 0]], [[7, 1]]], [false, false]],
  ["one that was not there at first", [[], [], [[7, 0]]], [false, true]],
  // Chrome on Windows starts a second one for a moment, to learn about the graphics card.
  [
    "a second one that comes and goes",
    [
      [[7, 1]],
      [
        [7, 1],
        [8, 0],
      ],
      [[7, 1]],
    ],
    [false, false],
  ],
  [
    "the first one, beside a second",
    [
      [[7, 1]],
      [
        [7, 1],
        [8, 0],
      ],
      [[8, 1]],
    ],
    [false, true],
  ],
  // It can also be replaced as Chrome starts, and be seen for a moment beside the next one.
  [
    "one that was ending at the first look",
    [
      [
        [7, 1],
        [8, 0],
      ],
      [[8, 1]],
      [[8, 1]],
      [[8, 2]],
    ],
    [false, false],
  ],
])("the program that draws: %s", async (_, looks, answers) => {
  expect(await seen(looks)).toEqual(answers);
});

test.each<[string, number, Looks, boolean]>([
  ["at the first look", 300, [[[7, 1]], [[8, 0]], [[8, 0]]], true],
  ["only at the last look", 300, [[[7, 1]], [[7, 1]], [[8, 0]]], true],
  ["at a last look that takes a second", 1000, [[[7, 1]], [[7, 1]], [[8, 0]]], true],
  ["never", 300, [[[7, 1]], [[7, 1]], [[7, 1]]], false],
])(
  "a Chrome that is slow to answer is waited for: another one %s",
  async (_, takes, looks, ended) => {
    const chrome = { takes: 0 };
    const painter = await watched(looks, chrome);
    chrome.takes = takes;
    expect(await painter.mayHaveStopped()).toBe(ended);
  },
);

test("a Chrome that never answers is not waited for long", async () => {
  const chrome = { takes: 0 };
  const painter = await watched([[[7, 1]]], chrome);
  chrome.takes = 60_000;
  const began = performance.now();
  expect(await painter.mayHaveStopped()).toBe(false);
  expect(performance.now() - began).toBeLessThan(10_000);
});

describe("two that both stay for a while at the start", () => {
  const two: Looks[number] = [
    [7, 1],
    [8, 1],
  ];
  const answers = async (...looks: Looks) => {
    const left: Looks = [];
    vi.useFakeTimers();
    const watching = watched(left, { takes: 0, otherwise: two });
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    const painter = await watching;
    left.push(...looks);
    const said: boolean[] = [];
    while (left.length > 0) said.push(await painter.hasStopped());
    return said;
  };

  test("one of them may go, whichever it is", async () => {
    expect(await answers(two, [[8, 1]], [[8, 2]])).toEqual([false, false, false]);
    expect(await answers(two, [[7, 1]], [[7, 2]])).toEqual([false, false, false]);
  });

  test("one that went and is there again is a new one with its id", async () => {
    expect(await answers([[7, 1]], [[8, 0]])).toEqual([false, true]);
    expect(await answers([[7, 1]], [[8, 5]])).toEqual([false, true]);
    // The first one may be on its way out here, beside the one that follows it.
    const again: Looks[number] = [
      [7, 1],
      [8, 5],
    ];
    expect(await answers([[7, 1]], again)).toEqual([false, true]);
  });

  test("a new one after that means that it was the one that draws", async () => {
    const replaced: Looks[number] = [
      [8, 1],
      [9, 0],
    ];
    expect(await answers([[8, 1]], replaced)).toEqual([false, true]);
    expect(await answers(replaced)).toEqual([true]);
    expect(await answers([[9, 0]])).toEqual([true]);
  });
});

describe("after the last picture", () => {
  const both: Looks[number] = [
    [7, 2],
    [8, 0],
  ];
  /** Whether it had ended, how many looks were left, and what the log says. */
  const atLast = async (looks: Looks, otherwise?: Looks[number]) => {
    const left: Looks = [[[7, 1]], ...looks];
    const logged: string[] = [];
    const chrome: Parameters<typeof watched>[1] = { takes: 0 };
    const painter = await watched(left, chrome, logged);
    chrome.otherwise = otherwise;
    vi.useFakeTimers();
    try {
      // The look that comes with the picture.
      expect(await painter.hasStopped()).toBe(false);
      const asking = painter.hasStoppedAtLast();
      await vi.advanceTimersByTimeAsync(10_000);
      return { ended: await asking, left: left.length, logged };
    } finally {
      vi.useRealTimers();
    }
  };

  test("the first one was ending if only a second one is left", async () => {
    expect(await atLast([both, both, both, [[8, 1]]])).toMatchObject({ ended: true, left: 0 });
  });

  test("the first one works on if the second one goes", async () => {
    const { ended, left, logged } = await atLast([both, both, [[7, 2]], [[8, 1]]]);
    expect([ended, left]).toEqual([false, 1]);
    expect(logged).toEqual([
      "Chrome had another drawing part beside the first one at the last picture: 7 (2 s used) and 8 (0 s used). After 0.2 s there was 7 (2 s used)",
    ]);
  });

  test("two that both stay are not waited for for ever", async () => {
    const { ended, logged } = await atLast([both], both);
    expect(ended).toBe(false);
    expect(logged).toEqual([
      expect.stringMatching(/After 5\.\d s there was 7 \(2 s used\) and 8 \(0 s used\)$/),
    ]);
  });

  test("nothing is asked again if there is only the first one", async () => {
    expect(await atLast([[[7, 2]], [[8, 0]]])).toEqual({ ended: false, left: 1, logged: [] });
  });
});

test("the log tells of more than one at the start, and how long that was waited for", async () => {
  const two: Looks[number] = [
    [7, 1],
    [8, 0],
  ];
  const starting = async (looks: Looks, otherwise?: Looks[number]) => {
    const logged: string[] = [];
    vi.useFakeTimers();
    try {
      const watching = watched(looks, { takes: 0, otherwise }, logged);
      await vi.advanceTimersByTimeAsync(10_000);
      await watching;
      return logged;
    } finally {
      vi.useRealTimers();
    }
  };
  expect(await starting([[[7, 1]]])).toEqual([]);
  expect(await starting([two, two, [[8, 1]]])).toEqual([
    "Chrome had more than one drawing part at the start: 7 (1 s used) and 8 (0 s used). After 0.2 s there was 8 (1 s used)",
  ]);
  expect(await starting([], two)).toEqual([
    expect.stringMatching(/After 5\.\d s there was 7 \(1 s used\) and 8 \(0 s used\)$/),
  ]);
});

test("the log can tell what was seen, at first and when it was noticed", async () => {
  const looks: Looks = [[[7, 1.25]], [[7, 1.5]], [[8, 0.01]], [[9, 0]]];
  const painter = await watched(looks);
  painter.frame = 5;
  for (let look = 0; look < 3; look++) await painter.hasStopped();
  expect(painter.stopped.noticed).toBe(
    "at frame 5. At first there was 7 (1.25 s used), last 7 (1.5 s used), and then 8 (0.01 s used)",
  );
});
