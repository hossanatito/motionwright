// Counts how often a graphic does not load in time, and prints what its log says when it does not.
// It is a measurement and no test: it ends with 0 whatever it counts. In this package's folder:
//
//   node --disable-warning=ExperimentalWarning test/hunt.ts --rounds 20 --beside 2
//
// Each round makes a render, a still and a description at once of each graphic with a script in a
// file: four scripts that fail and one that does not, each in two ways. `--beside` is how many
// others are drawn all the while, to keep the computer busy.
//
// MW_CHROME_PATH and MW_FFMPEG_PATH name the programs, and MW_FFPROBE_PATH if it is not beside
// FFmpeg. Without them, the usual places are searched.
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { EngineContext, GraphicTarget } from "@motionwright/engine-api";
import puppeteer from "puppeteer-core";
// Not from `conformance`, which works only inside a test run.
import { testContext } from "../../engine-api/src/test-tools.ts";
import { hyperframes } from "../src/index.ts";
import { FAILING_SCRIPTS, pageWith, SCRIPT_FILE, WAYS } from "./failing-scripts.ts";

const { values } = parseArgs({
  options: {
    rounds: { type: "string", default: "20" },
    beside: { type: "string", default: "0" },
  },
});
const [rounds, beside] = [Number(values.rounds), Number(values.beside)];
if (!(Number.isInteger(rounds) && rounds > 0 && Number.isInteger(beside) && beside >= 0)) {
  throw new Error("--rounds takes a number from 1, and --beside one from 0.");
}

interface Row {
  loads: number;
  stalls: number;
  /** Work that ended in another way than it should, without a stall. */
  odd: number;
  /** The longest that a page took to open, in milliseconds. */
  longest: number;
}
const rows = new Map<string, Row>();
const rowOf = (name: string): Row => {
  const row = rows.get(name) ?? { loads: 0, stalls: 0, odd: 0, longest: 0 };
  rows.set(name, row);
  return row;
};

// The plugin does not say how long a page took to open, so this looks on as it opens one.
const working = new AsyncLocalStorage<Row>();
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (options) => {
  const browser = await launch(options);
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...given) => {
    const page = await newPage(...given);
    const goto = page.goto.bind(page);
    page.goto = async (...where) => {
      const row = working.getStore();
      const began = performance.now();
      try {
        return await goto(...where);
      } finally {
        if (row) row.longest = Math.max(row.longest, performance.now() - began);
      }
    };
    return page;
  };
  return browser;
};

interface Case {
  name: string;
  folder: string;
  /** What is told of its fault. A graphic that draws well has none. */
  refusal?: string;
}

const tools = testContext();
const root = await mkdtemp(join(tmpdir(), "mw-hunt-"));
const workDir = join(root, "work");
await mkdir(workDir);
let outputs = 0;

async function newCase(name: string, body: string, script: string, refusal?: string) {
  const folder = join(root, "graphics", `${rows.size} ${outputs++}`);
  await mkdir(join(folder, "src"), { recursive: true });
  await writeFile(join(folder, "src", "index.html"), pageWith({ body }));
  await writeFile(join(folder, "src", SCRIPT_FILE), script);
  return { name, folder, ...(refusal ? { refusal } : {}) };
}

const print = (text: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${text}`);

/** Does one piece of work, and counts how it went. */
async function look(
  { name, refusal }: Case,
  what: string,
  start: (ctx: EngineContext) => Promise<unknown>,
) {
  const row = rowOf(name);
  const logged: string[] = [];
  const log = (text: string) => void logged.push(text);
  const ctx = { ...tools, workDir, log, logGraphic: (text: string) => log(`  page: ${text}`) };
  row.loads++;
  const said = await working
    .run(row, () => start(ctx))
    .then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
  const isStall = logged.some((line) => line.includes("did not load in time"));
  const isOdd = !isStall && (refusal ? !said?.includes(refusal) : said !== undefined);
  if (isStall) row.stalls++;
  if (isOdd) row.odd++;
  if (isStall || isOdd) {
    print(`${isStall ? "STALL" : "ODD"} ${name}, ${what}: ${said ?? "it worked"}`);
    for (const line of logged) console.log(`          ${line}`);
  }
}

const frameRate = { num: 30, den: 1 };
const { signal } = new AbortController();

async function useAll(one: Case) {
  const { folder } = one;
  const size = { width: 320, height: 180 };
  const target: GraphicTarget = { folder, projectFolder: root, values: {}, size, frameRate };
  const output = join(root, `output ${outputs++}`);
  const range = { from: 0, to: 3, format: "prores4444", output: `${output}.mov` } as const;
  const still = { ...target, frame: 2, output: `${output}.png` };
  await Promise.all([
    look(one, "render", (ctx) =>
      hyperframes.render(ctx, { ...target, ...range }, { signal, progress() {} }),
    ),
    look(one, "still", (ctx) => hyperframes.still(ctx, still, { signal })),
    look(one, "describe", async (ctx) => {
      const { problems } = await hyperframes.describe(ctx, { folder, frameRate });
      // What fails is part of a description, and does not stop it.
      if (problems[0]) throw new Error(problems[0].message);
    }),
  ]);
  for (const file of [range.output, still.output]) await rm(file, { force: true });
}

const total = () => {
  const all = [...rows.values()];
  const sum = (of: "loads" | "stalls" | "odd") => all.reduce((so, row) => so + row[of], 0);
  const longest = Math.max(0, ...all.map((row) => row.longest));
  return { loads: sum("loads"), stalls: sum("stalls"), odd: sum("odd"), longest };
};
const inSeconds = (row: Row) => ({
  loads: row.loads,
  stalls: row.stalls,
  odd: row.odd,
  "longest load, s": Number((row.longest / 1000).toFixed(1)),
});

const cases: Case[] = [];
for (const [way, body] of WAYS) {
  for (const [name, script, message] of FAILING_SCRIPTS) {
    cases.push(await newCase(`${way}: fails ${name}`, body, script, message));
  }
  cases.push(await newCase(`${way}: works`, body, "document.title = 'more';"));
}
const busy = await newCase("beside", WAYS[0][1], "document.title = 'more';");

print(`Chrome: ${tools.chromePath}`);
print(`${rounds} rounds of ${cases.length} graphics with 3 loads each, and ${beside} beside them`);
const began = performance.now();
let isOver = false;
const others = Array.from({ length: beside }, async () => {
  while (!isOver) await useAll(busy);
});
try {
  for (let round = 1; round <= rounds; round++) {
    for (const one of cases) await useAll(one);
    const { loads, stalls, odd } = total();
    print(`Round ${round} is done: ${loads} loads so far, ${stalls} stalls, ${odd} odd`);
  }
} finally {
  isOver = true;
  await Promise.all(others);
}
const table = [...rows].map(([name, row]) => [name, inSeconds(row)]);
console.table(Object.fromEntries([...table, ["all", inSeconds(total())]]));
print(`It took ${((performance.now() - began) / 60_000).toFixed(1)} minutes`);
await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
