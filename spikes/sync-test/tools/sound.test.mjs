import assert from "node:assert/strict";
import { test } from "node:test";

import { soundProblems } from "./check-material.mjs";
import { SAMPLE_RATE, soundSamples } from "./make-sound.mjs";

const FRAMES = 90;
const good = soundSamples(3);

const shifted = (samples, by) => {
  const moved = new Float32Array(samples.length);
  moved.set(samples.subarray(0, samples.length - by), by);
  return moved;
};

test("the sound as made has nothing wrong with it", () => {
  assert.deepEqual(soundProblems("sound", good, FRAMES), []);
});

test("clicks 4 ms late are accepted and clicks 6 ms late are not", () => {
  assert.deepEqual(soundProblems("sound", shifted(good, 0.004 * SAMPLE_RATE), FRAMES), []);
  const problems = soundProblems("sound", shifted(good, 0.006 * SAMPLE_RATE), FRAMES);
  assert.equal(problems.length, 3);
  assert.match(problems[1], /second 1.*6\.0 ms/);
});

test("a missing click and an extra click are found", () => {
  const missing = good.slice();
  missing.fill(0, SAMPLE_RATE, SAMPLE_RATE + 2400);
  assert.match(soundProblems("sound", missing, FRAMES).join(), /2 clicks, not 3/);

  const extra = good.slice();
  extra.set(good.subarray(0, 960), 1.5 * SAMPLE_RATE);
  assert.match(soundProblems("sound", extra, FRAMES).join(), /4 clicks, not 3/);
});

test("sound more than one frame shorter or longer than the picture is found", () => {
  assert.deepEqual(soundProblems("sound", good.subarray(0, good.length - 1500), FRAMES), []);
  assert.match(soundProblems("sound", good.subarray(0, good.length - 1700), FRAMES).join(), /ends 35 ms before the picture/);
  assert.match(soundProblems("sound", good, FRAMES - 2).join(), /ends 67 ms after the picture/);
});

test("sound that starts late in its file is reported by its true amount", () => {
  assert.deepEqual(soundProblems("sound", good, FRAMES, 0.004), []);
  const problems = soundProblems("sound", good, FRAMES, 0.02);
  assert.equal(problems.length, 3);
  assert.match(problems[0], /second 0.*20\.0 ms/);
  assert.match(soundProblems("sound", good, FRAMES, 0.05).join(), /ends 50 ms after the picture/);
});
