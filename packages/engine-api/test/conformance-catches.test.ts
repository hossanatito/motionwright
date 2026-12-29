import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";

// Proves that the engine tests can fail. A second Vitest runs some of them against the engines in
// broken-engines, and each engine must fail the tests for its own fault and no other.

const TESTS = {
  still: "takes a still at the asked size with a transparent background",
  range: "renders exactly those frames as prores4444",
  rate: "keeps to a frame rate that is not a whole number",
  cancel: "stops within 5 seconds when cancelled, leaving no prores4444",
  lastFrame: "stops a render that is cancelled on its last frame",
  programs: "leaves no program running after a render is finished",
  scale: "draws twice the pixels at scale 2, with the same layout",
};

interface Outcome {
  status: string;
  message: string;
}

let outcomes: Record<string, Outcome>;

beforeAll(async () => {
  const folder = await mkdtemp(join(tmpdir(), "mw-broken-"));
  try {
    const report = join(folder, "report.json");
    const log = await runVitest([
      "run",
      ...["--root", fileURLToPath(new URL("./broken-engines", import.meta.url))],
      ...["--testNamePattern", `(${Object.values(TESTS).join("|")})$`],
      ...["--reporter", "json", "--outputFile", report],
    ]);
    const text = await readFile(report, "utf8").catch(() => {
      throw new Error(`The run against the broken engines made no report:\n${log}`);
    });
    outcomes = {};
    for (const file of JSON.parse(text).testResults) {
      for (const { ancestorTitles, title, status, failureMessages } of file.assertionResults) {
        const engine = ancestorTitles[0].replace(/ engine$/, "");
        outcomes[`${engine}: ${title}`] = { status, message: failureMessages.join("\n") };
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}, 180_000);

function runVitest(args: string[]): Promise<string> {
  const vitest = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
  return new Promise((done) => {
    // It ends with an error, as it should: tests fail in it.
    execFile(process.execPath, [vitest, ...args], (_error, out, err) => done(out + err));
  });
}

/** What each test made of an engine: "passed", or why it failed. */
function verdicts(engine: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(TESTS).map(([key, title]) => {
      const found = outcomes[`${engine}: ${title}`];
      if (!found) throw new Error(`No such test. There are: ${Object.keys(outcomes).join(", ")}`);
      return [key, found.status === "failed" ? found.message : found.status];
    }),
  );
}

const PASSED = Object.fromEntries(Object.keys(TESTS).map((key) => [key, "passed"]));

test.each<[string, Partial<Record<keyof typeof TESTS, RegExp>>]>([
  ["opaque background", { still: /that is transparent/, range: /that is transparent/ }],
  ["off-by-one range", { range: /first frame is frame 5/ }],
  ["ignores the frame rate", { rate: /frames a second in the rendered file/ }],
  ["ignores cancel", { cancel: /carried on|had not stopped/, lastFrame: /carried on/ }],
  ["is slow to cancel its last frame", { lastFrame: /seconds to stop/ }],
  ["leaves Chrome running", { programs: /programs still running/ }],
  ["ignores the scale", { scale: /the size of a render/ }],
  ["draws a bigger page", { scale: /how much of the picture changed/ }],
])("an engine with this fault is caught: %s", (engine, faults) => {
  const expected = Object.entries(faults).map(([key, why]) => [key, expect.stringMatching(why)]);
  expect(verdicts(engine)).toEqual({ ...PASSED, ...Object.fromEntries(expected) });
});
