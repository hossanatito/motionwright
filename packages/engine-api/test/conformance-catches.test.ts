import { type ExecFileOptions, execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";
import { launchChrome, testContext } from "../src/conformance.js";

// Proves that the engine tests can fail. A second Vitest runs some of them against each engine in
// broken-engines, and the engine must fail the tests for its own fault and no other.

const TESTS = {
  still: "takes a still at the asked size with a transparent background",
  range: "renders exactly those frames as prores4444",
  rate: "keeps to a frame rate that is not a whole number",
  cancel: "stops within 5 seconds when cancelled, leaving no prores4444",
  lastFrame: "stops a render that is cancelled on its last frame",
  programs: "leaves no program running after a render is finished",
  scale: "draws twice the pixels at scale 2, with the same layout",
};

/**
 * For one engine, so that every engine added brings its own time. A test that hangs is given up
 * after 2 minutes, and there is time left to run the others and report them all.
 */
const LIMIT = Object.keys(TESTS).length * 20_000 + 60_000;

const PASSED = Object.fromEntries(Object.keys(TESTS).map((key) => [key, "passed"]));

// The name of an engine, its file in broken-engines, and why each test that fails does.
test.concurrent.for<[string, string, Partial<Record<keyof typeof TESTS, RegExp>>]>([
  [
    "opaque background",
    "opaque-background",
    { still: /that is transparent/, range: /that is transparent/ },
  ],
  ["off-by-one range", "off-by-one-range", { range: /first frame is frame 5/ }],
  [
    "ignores the frame rate",
    "ignores-frame-rate",
    { rate: /frames a second in the rendered file/ },
  ],
  [
    "ignores cancel",
    "ignores-cancel",
    { cancel: /carried on|had not stopped/, lastFrame: /carried on/ },
  ],
  ["is slow to cancel its last frame", "slow-on-last-frame", { lastFrame: /seconds to stop/ }],
  ["leaves Chrome running", "leaves-chrome-running", { programs: /programs still running/ }],
  ["ignores the scale", "ignores-scale", { scale: /the size of a render/ }],
  ["draws a bigger page", "draws-a-bigger-page", { scale: /how much of the picture changed/ }],
])(
  "an engine with this fault is caught: %s",
  { timeout: LIMIT },
  async ([engine, file, faults], { expect, signal }) => {
    const expected = Object.entries(faults).map(([key, why]) => [key, expect.stringMatching(why)]);
    expect(await verdicts(engine, file, signal)).toEqual({
      ...PASSED,
      ...Object.fromEntries(expected),
    });
  },
);

/** What each test made of an engine: "passed", or why it failed. */
async function verdicts(
  engine: string,
  file: string,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  const folder = await mkdtemp(join(tmpdir(), "mw-broken-"));
  // One Chrome for all the engine's work, as starting one for each picture took much of the time.
  // It is started here and not by the suite, which would take it for a program that the engine has
  // left running. If the time runs out, `signal` ends this Chrome, and the suite then fails and
  // closes the Chrome it started itself. Ending the second Vitest would leave that one running.
  const chrome = await launchChrome(testContext().chromePath, { signal });
  try {
    const report = join(folder, "report.json");
    const log = await runVitest(
      [
        ...["run", `${file}.suite.ts`],
        ...["--root", fileURLToPath(new URL("./broken-engines", import.meta.url))],
        ...["--testNamePattern", `(${Object.values(TESTS).join("|")})$`],
        ...["--reporter", "json", "--outputFile", report],
      ],
      { env: { ...process.env, MW_SHARED_CHROME: chrome.wsEndpoint() } },
    );
    const text = await readFile(report, "utf8").catch(() => {
      throw new Error(`The run against the broken engine made no report:\n${log}`);
    });
    const outcomes = new Map<string, string>();
    for (const { assertionResults } of JSON.parse(text).testResults) {
      for (const { ancestorTitles, title, status, failureMessages } of assertionResults) {
        const outcome = status === "failed" ? failureMessages.join("\n") : status;
        outcomes.set(`${ancestorTitles[0]}: ${title}`, outcome);
      }
    }
    return Object.fromEntries(
      Object.entries(TESTS).map(([key, title]) => {
        const found = outcomes.get(`${engine} engine: ${title}`);
        if (!found) throw new Error(`No such test. There are: ${[...outcomes.keys()].join(", ")}`);
        return [key, found];
      }),
    );
  } finally {
    await chrome.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

function runVitest(args: string[], options: ExecFileOptions): Promise<string> {
  const vitest = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
  return new Promise((done) => {
    // It ends with an error, as it should: tests fail in it.
    execFile(process.execPath, [vitest, ...args], options, (_error, out, err) =>
      done(`${out}${err}`),
    );
  });
}
