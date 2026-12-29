import type { Page } from "puppeteer-core";
import { expect, test } from "vitest";
import { Painter } from "../src/painter.ts";

// What cannot be brought about in a real Chrome. test/faults.test.ts has the rest.

type Looks = [id: number, cpuTime: number][][];

/** Whether each look after the first one says that the program has ended. */
async function seen(looks: Looks): Promise<boolean[]> {
  const left = [...looks];
  const others = [{ type: "browser", id: 1, cpuTime: 1 }];
  const send = async () => {
    const painters = left.shift() ?? [];
    return {
      processInfo: [...others, ...painters.map(([id, cpuTime]) => ({ type: "GPU", id, cpuTime }))],
    };
  };
  const target = () => ({ createCDPSession: async () => ({ send }) });
  const page = { screenshot: async () => {}, browser: () => ({ target }) } as unknown as Page;
  const painter = new Painter(page);
  await painter.watch();
  const answers: boolean[] = [];
  while (left.length > 0) answers.push(await painter.hasStopped());
  return answers;
}

test.each<[string, Looks, boolean[]]>([
  ["one that works on", [[[7, 1]], [[7, 1]], [[7, 3]]], [false, false]],
  ["another one", [[[7, 1]], [[8, 0]], [[8, 1]]], [true, true]],
  ["none any more", [[[7, 1]], []], [true]],
  ["another one with the same id", [[[7, 1]], [[7, 2]], [[7, 1.5]]], [false, true]],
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
])("the program that draws: %s", async (_, looks, answers) => {
  expect(await seen(looks)).toEqual(answers);
});
