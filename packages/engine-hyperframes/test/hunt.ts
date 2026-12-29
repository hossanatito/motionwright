// Counts how often a graphic does not load in time, and prints what its log says when it does not.
// It is a measurement and no test: it ends with 0 whatever it counts. In this package's folder:
//
//   node --disable-warning=ExperimentalWarning test/hunt.ts --rounds 20 --beside 2
//
// Each round makes a render, a still and a description at once, each in a Chrome of its own, of ten
// graphics: scripts that fail in four ways and one that does not, each twice. In every second round
// the scripts are in the pages themselves, and in the others in files. `--beside` is how many more
// graphics are used in the same way all the while: with 2, up to nine Chromes run at once.
//
// It prints when each load began and ended, so that stalls at the same time can be seen, and when
// this program itself stood still, as the whole computer may have then.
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

const clock = () => new Date().toISOString().slice(11, 23);
const print = (text: string) => console.log(`${clock()}  ${text}`);
const inSeconds = (milliseconds: number) => (milliseconds / 1000).toFixed(1);

// The plugin does not say how long a page took to open, so this looks on as it opens one.
const working = new AsyncLocalStorage<{ row: Row; what: string }>();
const launch = puppeteer.launch.bind(puppeteer);
puppeteer.launch = async (options) => {
  const browser = await launch(options);
  const newPage = browser.newPage.bind(browser);
  browser.newPage = async (...given) => {
    const page = await newPage(...given);
    const goto = page.goto.bind(page);
    page.goto = async (...where) => {
      const [began, start] = [performance.now(), clock()];
      const tell = (how: string) => {
        const work = working.getStore();
        if (!work) return;
        const took = performance.now() - began;
        work.row.longest = Math.max(work.row.longest, took);
        print(`load began ${start}, ${how} after ${inSeconds(took)} s: ${work.what}`);
      };
      try {
        const answer = await goto(...where);
        tell("ended");
        return answer;
      } catch (error) {
        // The plugin has given up on it and ended its Chrome.
        tell("NEVER ENDED, given up on");
        throw error;
      }
    };
    return page;
  };
  return browser;
};

const tools = testContext();
// A Chrome that does not start would leave nothing to count, so this fails then.
const first = await launch({ executablePath: tools.chromePath });
const version = await first.version();
await first.close();

const root = await mkdtemp(join(tmpdir(), "mw-hunt-"));
const workDir = join(root, "work");
await mkdir(workDir);
let outputs = 0;

interface Case {
  name: string;
  folder: string;
  /** What is told of its fault. A graphic that draws well has none. */
  refusal: string | undefined;
}

async function newCase(name: string, body: string, file?: string, refusal?: string): Promise<Case> {
  const folder = join(root, "graphics", `${outputs++}`);
  await mkdir(join(folder, "src"), { recursive: true });
  await writeFile(join(folder, "src", "index.html"), pageWith({ body }));
  if (file) await writeFile(join(folder, "src", SCRIPT_FILE), file);
  return { name, folder, refusal };
}

/** Does one piece of work, and counts how it went. */
async function look(
  { name, refusal }: Case,
  what: string,
  start: (ctx: EngineContext) => Promise<unknown>,
) {
  const row = rowOf(name);
  const logged: string[] = [];
  const log = (text: string) => void logged.push(`${clock()}  ${text}`);
  const ctx = { ...tools, workDir, log, logGraphic: (text: string) => log(`page: ${text}`) };
  row.loads++;
  let said: string | undefined;
  try {
    await working.run({ row, what: `${name}, ${what}` }, () => start(ctx));
  } catch (error) {
    said = error instanceof Error ? error.message : String(error);
  }
  const isStall = logged.some((line) => line.includes("did not load in time"));
  const isOdd = !isStall && (refusal ? !said?.includes(refusal) : said !== undefined);
  if (isStall) row.stalls++;
  if (isOdd) row.odd++;
  if (isStall || isOdd) {
    print(`${isStall ? "STALL" : "ODD"} ${name}, ${what}: ${said ?? "it worked"}`);
    for (const line of logged) console.log(`    ${line}`);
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

const total = (): Row => {
  const all = [...rows.values()];
  const sum = (of: "loads" | "stalls" | "odd") => all.reduce((so, row) => so + row[of], 0);
  const longest = Math.max(0, ...all.map((row) => row.longest));
  return { loads: sum("loads"), stalls: sum("stalls"), odd: sum("odd"), longest };
};

const WORKS = "document.title = 'more';";
const inline = (script: string) => `<script>${script}</script>`;
const kinds = { inPages: [] as Case[], inFiles: [] as Case[] };
for (const [way, body] of WAYS) {
  for (const [name, script, refusal] of FAILING_SCRIPTS) {
    kinds.inFiles.push(await newCase(`${way}: fails ${name}`, body, script, refusal));
    const page = inline(script);
    kinds.inPages.push(await newCase(`inline: fails ${name}`, page, undefined, refusal));
  }
  kinds.inFiles.push(await newCase(`${way}: works`, body, WORKS));
  kinds.inPages.push(await newCase("inline: works", inline(WORKS)));
}
const others = {
  inPages: await newCase("beside: inline", inline(WORKS)),
  inFiles: await newCase("beside: file", WAYS[0][1], WORKS),
};

print(`${version}: ${tools.chromePath}`);
print(`Rounds: ${rounds}, of 10 graphics with 3 loads each. Graphics beside them: ${beside}`);
const began = performance.now();
let isOver = false;
let kind: keyof typeof kinds = "inPages";

const BEAT = 100;
let beatAt = performance.now();
const beat = setInterval(() => {
  const late = performance.now() - beatAt - BEAT;
  if (late > 500) print(`This program itself STOOD STILL for ${inSeconds(late)} s`);
  beatAt = performance.now();
}, BEAT);

const lanes = Array.from({ length: beside }, async () => {
  while (!isOver) await useAll(others[kind]);
});
for (let round = 1; round <= rounds; round++) {
  kind = round % 2 === 1 ? "inPages" : "inFiles";
  for (const one of kinds[kind]) await useAll(one);
  const { loads, stalls, odd } = total();
  print(`Round ${round} is done: ${loads} loads so far, ${stalls} stalls, ${odd} odd`);
}
isOver = true;
await Promise.all(lanes);
clearInterval(beat);

const table = [...rows, ["all", total()] as const].map(([name, row]) => {
  const { longest, ...counts } = row;
  return [name, { ...counts, "longest load, s": Number(inSeconds(longest)) }];
});
console.table(Object.fromEntries(table));
print(`It took ${((performance.now() - began) / 60_000).toFixed(1)} minutes`);
await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
