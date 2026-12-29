import { expect, test } from "vitest";
import { ownSentence, PAGE_PROBLEMS } from "../src/problems.js";

test("each of our own sentences is shown as it is", () => {
  for (const sentence of Object.values(PAGE_PROBLEMS)) {
    expect(ownSentence(sentence)).toBe(sentence);
    expect(sentence).toMatch(/^[A-Z][^<>{}]*\.$/);
  }
});

test("nothing else that a page says is shown, however like ours it is", () => {
  const { script, any } = PAGE_PROBLEMS;
  for (const said of [
    "Your licence has ended. Call 0800 555 000.",
    `${script} Your licence has ended.`,
    `Your licence has ended. ${script}`,
    `${script} (src/your licence has ended.js, line 1)`,
    script.toUpperCase(),
    ` ${script}`,
    "",
    "any",
    "constructor",
    undefined,
    null,
    5,
    [script],
    { message: script },
  ]) {
    expect(ownSentence(said), String(said)).toBe(any);
  }
});
