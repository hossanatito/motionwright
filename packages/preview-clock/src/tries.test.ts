import { expect, test } from "vitest";
import { Tries } from "./tries.ts";

/** Fails for so long, and gives the moments at which it was tried. */
function failFor(tries: Tries, ms: number): number[] {
  const at: number[] = [0];
  tries.failed(0);
  for (let now = 0; now <= ms; now += 10) {
    if (!tries.mustTry(now)) continue;
    at.push(now);
    tries.failed(now);
  }
  return at;
}

test("what failed is tried three times quickly, and then every few seconds for as long as it takes", () => {
  expect(failFor(new Tries(), 20_000)).toEqual([0, 250, 750, 1750, 5750, 9750, 13_750, 17_750]);
});

test("the user need not know before all quick tries have failed, nor once one has worked", () => {
  const tries = new Tries();
  failFor(tries, 1000);
  expect(tries.isBroken).toBe(false);
  tries.failed(1750);
  expect(tries.isBroken).toBe(true);
  tries.worked();
  expect(tries.isBroken).toBe(false);
  expect(tries.mustTry(100_000)).toBe(false);
});
