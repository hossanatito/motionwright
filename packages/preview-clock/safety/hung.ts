// What becomes of a graphic that never ends its work once its frame is gone: whether its process
// goes on, whether it goes on using a processor core, and when its host can be used again. It is
// printed and not judged, because Chrome on each system and WebView2 all do it in their own way.
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Browser, CDPSession, Page } from "puppeteer-core";

/**
 * It says that it is there, and then never ends. What comes after the # makes it do otherwise: with
 * `listens` a browser may wait for its last word, and with `good` it ends.
 */
export const HUNG_PAGE = `<!doctype html><script>
if (location.hash === "#listens") addEventListener("pagehide", () => {});
parent.postMessage("here", "*");
if (location.hash !== "#good") setTimeout(() => { for (;;); }, 200);
</script>`;

/** The ways in which a frame could be taken away. */
type Way = "removed" | "blank first" | "another page first" | "locked first";

interface Case {
  way: Way;
  listens: boolean;
  /** So long after it a good page is loaded from its host. */
  againAfterMs?: number;
}

export const CASES: Case[] = [
  { way: "removed", listens: false },
  { way: "removed", listens: true },
  { way: "blank first", listens: true },
  { way: "another page first", listens: true },
  { way: "locked first", listens: true },
  { way: "removed", listens: true, againAfterMs: 1000 },
  { way: "removed", listens: true, againAfterMs: 10_000 },
];

const LOOK_AFTER_MS = [0, 2000, 5000, 15_000, 30_000];
/** A good page has so long to say that it runs. */
const ANSWER_MS = 30_000;

interface Processes {
  processInfo: { type: string; id: number; cpuTime: number }[];
}

async function renderers(session: CDPSession): Promise<Map<number, number>> {
  const { processInfo } = (await session.send("SystemInfo.getProcessInfo")) as Processes;
  return new Map(
    processInfo.filter(({ type }) => type === "renderer").map(({ id, cpuTime }) => [id, cpuTime]),
  );
}

const run = promisify(execFile);

/**
 * How many seconds of processor time a process has had, by the system's own account, or nothing if it
 * has ended. The browser's list leaves out a process that it no longer looks after, though it may run.
 */
async function timeOf(id: number): Promise<number | undefined> {
  try {
    if (process.platform === "win32") {
      const time = `(Get-Process -Id ${id} -ErrorAction Stop).TotalProcessorTime.TotalSeconds`;
      const script = `(${time}).ToString([cultureinfo]::InvariantCulture)`;
      const { stdout } = await run("powershell", ["-NoProfile", "-Command", script]);
      return Number(stdout);
    }
    const { stdout } = await run("ps", ["-o", "stat=,time=", "-p", String(id)]);
    const [state = "Z", time = "0"] = stdout.trim().split(/\s+/);
    if (state.startsWith("Z")) return undefined;
    // [hours:]minutes:seconds
    return time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
  } catch {
    return undefined;
  }
}

/** Runs in the page. Loads a frame, and answers with how long it took to say that it is there. */
function load(url: string, limitMs: number): Promise<number | null> {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.name = url;
  const start = performance.now();
  return new Promise((done) => {
    const hear = ({ source }: MessageEvent) => {
      if (source !== frame.contentWindow) return;
      removeEventListener("message", hear);
      done(Math.round(performance.now() - start));
    };
    addEventListener("message", hear);
    setTimeout(() => {
      removeEventListener("message", hear);
      done(null);
    }, limitMs);
    frame.src = url;
    document.body.append(frame);
  });
}

/** Runs in the page. */
async function takeAway(url: string, way: string, other: string): Promise<void> {
  const frame = [...document.querySelectorAll("iframe")].find(({ name }) => name === url);
  if (!frame) throw new Error("The frame is not there.");
  if (way === "locked first") frame.setAttribute("sandbox", "");
  if (way === "blank first" || way === "locked first") frame.src = "about:blank";
  if (way === "another page first") frame.src = other;
  if (way !== "removed") await new Promise((done) => setTimeout(done, 1000));
  frame.remove();
}

/** The process that works without a pause, and is not one of the known ones. */
async function findBusy(session: CDPSession, known: Set<number>): Promise<number | undefined> {
  for (const end = Date.now() + 20_000; Date.now() < end; ) {
    const before = await renderers(session);
    await sleep(1000);
    const now = await renderers(session);
    const used = [...now]
      .filter(([id]) => !known.has(id))
      .map(([id, time]) => ({ id, used: time - (before.get(id) ?? time) }))
      .sort((a, b) => b.used - a.used);
    // The others may take their shares of the processor.
    if (used[0] && used[0].used > 0.1 && used[0].used > 3 * (used[1]?.used ?? 0)) return used[0].id;
  }
  return undefined;
}

/**
 * Lets a graphic hang in each of the ways, takes its frame away, and prints what its process does after
 * that. `HUNG_PAGE` has to be at each of the addresses, one for each of the `CASES` and one more, all
 * on hosts of their own.
 */
export async function watchHung(browser: Browser, page: Page, addresses: string[], where: string) {
  const session = await browser.target().createCDPSession();
  const known = new Set<number>();
  const rows: Record<string, unknown>[] = [];
  const watches: Promise<void>[] = [];
  const other = `${addresses[CASES.length]}#good`;
  for (const [index, { way, listens, againAfterMs }] of CASES.entries()) {
    const url = `${addresses[index]}${listens ? "#listens" : ""}`;
    const row: Record<string, unknown> = { way, listens };
    rows.push(row);
    if ((await page.evaluate(load, url, ANSWER_MS)) === null) {
      row.process = "its page never came";
      continue;
    }
    const id = await findBusy(session, known);
    if (id === undefined) {
      row.process = "not found";
      continue;
    }
    known.add(id);
    await page.evaluate(takeAway, url, way, other);
    const gone = Date.now();
    let before = { at: gone, time: undefined as number | undefined };
    const watch = async () => {
      for (const after of LOOK_AFTER_MS) {
        await sleep(Math.max(0, gone + after - Date.now()));
        const isListed = (await renderers(session)).has(id);
        const time = await timeOf(id);
        const at = Date.now();
        const share = ((time ?? 0) - (before.time ?? 0)) / ((at - before.at) / 1000);
        const used = before.time === undefined ? "" : `, ${Math.round(share * 100)}% of a core`;
        const place = isListed ? "there" : "there, but the browser has let go of it";
        row[`${after / 1000} s`] = time === undefined ? "ended" : place + used;
        before = { at, time };
      }
    };
    const again = async () => {
      if (againAfterMs === undefined) return;
      await sleep(againAfterMs);
      const took = await page.evaluate(load, `${addresses[index]}#good`, ANSWER_MS);
      row["its host again"] =
        `after ${againAfterMs / 1000} s: ${took === null ? `silent for ${ANSWER_MS / 1000} s` : `ran in ${took} ms`}`;
    };
    watches.push(watch(), again());
  }
  await Promise.all(watches);
  console.log(`What becomes of a graphic that hangs, in ${where} on ${process.platform}:`);
  for (const row of rows) console.log(JSON.stringify(row));
  await session.detach();
  return rows;
}
