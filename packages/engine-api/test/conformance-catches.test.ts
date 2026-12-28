import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect, test } from "vitest";

// Proves that the engine tests can fail. A second Vitest runs three of them against three broken
// engines, and each engine must fail the tests for its own fault and no other.

const TESTS = {
  still: "takes a still at the asked size with a transparent background",
  range: "renders exactly those frames as prores4444",
  cancel: "stops within 5 seconds when cancelled, leaving no prores4444",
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
    await rm(folder, { recursive: true, force: true });
  }
}, 180_000);

function runVitest(args: string[]): Promise<string> {
  const vitest = fileURLToPath(new URL("vitest.mjs", import.meta.resolve("vitest/package.json")));
  return new Promise((done) => {
    // It ends with an error, as it should: tests fail in it.
    execFile(process.execPath, [vitest, ...args], (_error, out, err) => done(out + err));
  });
}

function outcome(engine: string, test: keyof typeof TESTS): Outcome {
  const found = outcomes[`${engine}: ${TESTS[test]}`];
  if (!found) throw new Error(`No such test. There are: ${Object.keys(outcomes).join(", ")}`);
  return found;
}

const passed = { status: "passed", message: "" };
const failed = (message: RegExp) => ({
  status: "failed",
  message: expect.stringMatching(message),
});

test("an opaque background is caught", () => {
  expect(outcome("opaque background", "still")).toEqual(failed(/that is transparent/));
  expect(outcome("opaque background", "range")).toEqual(failed(/that is transparent/));
  expect(outcome("opaque background", "cancel")).toEqual(passed);
});

test("a range that is one frame off is caught", () => {
  expect(outcome("off-by-one range", "still")).toEqual(passed);
  expect(outcome("off-by-one range", "range")).toEqual(failed(/first frame is frame 5/));
  expect(outcome("off-by-one range", "cancel")).toEqual(passed);
});

test("a render that ignores cancelling is caught", () => {
  expect(outcome("ignores cancel", "still")).toEqual(passed);
  expect(outcome("ignores cancel", "range")).toEqual(passed);
  expect(outcome("ignores cancel", "cancel")).toEqual(failed(/still rendering|carried on/));
});
