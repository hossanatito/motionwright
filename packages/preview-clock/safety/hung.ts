// What becomes of a graphic that never ends its work once its frame is gone: whether its process
// goes on and uses a processor core, and whether another page of its host runs then. Each browser does
// it in its own way. If only the frame is taken away, WebView2 lets the process go on for 5 to 15
// seconds, and for good if another page of its host comes. So the stage puts an empty page into the
// frame first (`leave.ts`), and that has to end it.
//
// A page that listens for `beforeunload` can keep the empty page out for ever, as the browser waits for
// its answer. Chrome 159 does so only if the page has had a click or a key, and others always. So an
// engine lets nothing in a preview listen for it. What becomes of a graphic that gets around that is
// only printed here: after a while the stage takes the frame away as it is.
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Browser, CDPSession, Page } from "puppeteer-core";

/**
 * It says that it is there, and then never ends. What comes after the # makes it do otherwise: with
 * `pagehide` and `beforeunload` it listens for that, and a browser may wait for its answer, and with
 * `good` it ends.
 */
export const HUNG_PAGE = `<!doctype html><script>
const how = location.hash.slice(1);
if (how === "pagehide" || how === "beforeunload") addEventListener(how, (event) => event.preventDefault());
parent.postMessage("here", "*");
if (how !== "good") setTimeout(() => { for (;;); }, 200);
</script>`;

interface Case {
  /** Whether an empty page comes first. */
  isEmptied: boolean;
  /** Whether its process has to end. The others are only there to be compared with. */
  hasToEnd: boolean;
  listensFor: "pagehide" | "beforeunload";
  /** So long after it a good page is loaded from its host. */
  againAfterMs?: number;
}

export const CASES: Case[] = [
  { isEmptied: false, hasToEnd: false, listensFor: "pagehide" },
  { isEmptied: true, hasToEnd: true, listensFor: "pagehide" },
  { isEmptied: true, hasToEnd: false, listensFor: "beforeunload" },
  { isEmptied: true, hasToEnd: true, listensFor: "pagehide", againAfterMs: 1000 },
  { isEmptied: true, hasToEnd: true, listensFor: "pagehide", againAfterMs: 10_000 },
];

const LOOK_AFTER_MS = [0, 2000, 5000, 15_000, 30_000];
/** A good page has so long to say that it runs. */
const ANSWER_MS = 30_000;
/** So long the empty page may take, as on the stage. */
const EMPTY_MS = 10_000;
/** So long a browser may take for anything else. Only one that hangs itself takes longer. */
const PATIENCE_MS = 60_000;

/** Fails, and says what took too long, rather than wait for ever. */
async function within<T>(what: string, step: Promise<T>): Promise<T> {
  let limit: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, fail) => {
    limit = setTimeout(
      () => fail(new Error(`${what} took more than ${PATIENCE_MS / 1000} s`)),
      PATIENCE_MS,
    );
  });
  try {
    return await Promise.race([step, late]);
  } finally {
    clearTimeout(limit);
  }
}
/** After this long a process may not use more of a core than this. */
const [REST_AFTER_MS, REST_SHARE] = [5000, 0.05];

interface Processes {
  processInfo: { type: string; id: number; cpuTime: number }[];
}

/** The processes that draw pages, and how many seconds of processor time each has had. */
export async function renderers(session: CDPSession): Promise<Map<number, number>> {
  const { processInfo } = (await within(
    "the browser's list of its processes",
    session.send("SystemInfo.getProcessInfo"),
  )) as Processes;
  return new Map(
    processInfo.filter(({ type }) => type === "renderer").map(({ id, cpuTime }) => [id, cpuTime]),
  );
}

const execute = promisify(execFile);
const run = (program: string, args: string[]) => execute(program, args, { timeout: PATIENCE_MS });

interface Use {
  /** When it was started. Windows soon gives the number of a process that has ended to another one. */
  started: string;
  /** How many seconds of processor time it has had. */
  time: number;
}

/**
 * What the system itself says of a process, or nothing if it has ended. The browser's list leaves out
 * a process that it no longer looks after, though it may run.
 */
export async function useOf(id: number, started?: string): Promise<Use | undefined> {
  try {
    let use: Use;
    if (process.platform === "win32") {
      const script =
        `$one = Get-Process -Id ${id} -ErrorAction Stop; ` +
        `"$($one.StartTime.Ticks) $([long]$one.TotalProcessorTime.TotalMilliseconds)"`;
      const { stdout } = await run("powershell", ["-NoProfile", "-Command", script]);
      const [ticks = "", milliseconds] = stdout.trim().split(" ");
      use = { started: ticks, time: Number(milliseconds) / 1000 };
    } else {
      const { stdout } = await run("ps", ["-o", "stat=,time=,lstart=", "-p", String(id)]);
      const [state = "Z", time = "0", ...start] = stdout.trim().split(/\s+/);
      if (state.startsWith("Z")) return undefined;
      // [hours:]minutes:seconds
      const seconds = time.split(":").reduce((sum, part) => sum * 60 + Number(part), 0);
      use = { started: start.join(" "), time: seconds };
    }
    return started === undefined || use.started === started ? use : undefined;
  } catch (error) {
    // No answer at all is not the same as no such process.
    if ((error as { killed?: boolean }).killed) throw error;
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

/**
 * Runs in the page. Answers with how long the empty page took to come, or with nothing if it did not
 * within the limit, or was not to.
 */
async function takeAway(url: string, isEmptied: boolean, limitMs: number): Promise<number | null> {
  const frame = [...document.querySelectorAll("iframe")].find(({ name }) => name === url);
  if (!frame) throw new Error("The frame is not there.");
  const start = performance.now();
  const took = await new Promise<number | null>((done) => {
    if (!isEmptied) return done(null);
    const onLoad = () => done(Math.round(performance.now() - start));
    frame.addEventListener("load", onLoad, { once: true });
    setTimeout(() => done(null), limitMs);
    frame.src = "about:blank";
  });
  frame.remove();
  return took;
}

/** The process that works without a pause, and is not one of the known ones. */
export async function findBusy(
  session: CDPSession,
  known: Set<number>,
): Promise<number | undefined> {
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
 * Lets a graphic hang in each of the cases, takes its frame away, and prints what its process does after
 * that, also if something fails on the way. `HUNG_PAGE` has to be at each of the addresses, one for each of the `CASES`, all on hosts of
 * their own. Answers with what is wrong.
 */
export async function watchHung(browser: Browser, page: Page, addresses: string[], where: string) {
  const session = await browser.target().createCDPSession();
  const known = new Set<number>();
  const rows: Record<string, unknown>[] = [];
  const faults: string[] = [];
  const watches: Promise<void>[] = [];
  const examine = async (index: number, one: Case, fail: (what: string) => void) => {
    const { isEmptied, hasToEnd, listensFor, againAfterMs } = one;
    const url = `${addresses[index]}#${listensFor}`;
    const row: Record<string, unknown> = { isEmptied, listensFor };
    rows.push(row);
    const opened = within("opening its page", page.evaluate(load, url, ANSWER_MS));
    if ((await opened) === null) return fail("its page never came");
    const id = await findBusy(session, known);
    const first = id === undefined ? undefined : await useOf(id);
    if (id === undefined || !first) return fail("its process was not found");
    known.add(id);
    const left = page.evaluate(takeAway, url, isEmptied, EMPTY_MS);
    const took = await within("taking its frame away", left);
    const gone = Date.now();
    if (isEmptied) {
      row["the empty page"] = took === null ? `not in ${EMPTY_MS / 1000} s` : `in ${took} ms`;
      if (took === null && hasToEnd) fail("the empty page never came");
    }
    const watch = async () => {
      let before = { at: gone, use: undefined as Use | undefined };
      for (const after of LOOK_AFTER_MS) {
        await sleep(Math.max(0, gone + after - Date.now()));
        const isListed = (await renderers(session)).has(id);
        const use = await useOf(id, first.started);
        const at = Date.now();
        const share = ((use?.time ?? 0) - (before.use?.time ?? 0)) / ((at - before.at) / 1000);
        const used = before.use ? `, ${Math.round(share * 100)}% of a core` : "";
        const place = isListed ? "there" : "there, but the browser has let go of it";
        row[`${after / 1000} s`] = use ? place + used : "ended";
        if (hasToEnd && after > REST_AFTER_MS && use && share > REST_SHARE) {
          fail(`its process still works after ${after / 1000} s`);
        }
        before = { at, use };
      }
    };
    const again = async () => {
      if (againAfterMs === undefined) return;
      await sleep(againAfterMs);
      const answer = page.evaluate(load, `${addresses[index]}#good`, ANSWER_MS);
      const took = await within("another page of its host", answer);
      const said = took === null ? `silent for ${ANSWER_MS / 1000} s` : `ran in ${took} ms`;
      row["its host again"] = `after ${againAfterMs / 1000} s: ${said}`;
      if (took === null) fail("another page of its host does not run");
    };
    for (const step of [watch(), again()]) watches.push(step.catch((error) => fail(`${error}`)));
  };
  for (const [index, one] of CASES.entries()) {
    const fail = (what: string) => faults.push(`case ${index + 1}: ${what}`);
    try {
      await examine(index, one, fail);
    } catch (error) {
      fail(`${error}`);
      // Whatever does not answer now will not for the next one either.
      break;
    }
  }
  await Promise.all(watches);
  console.log(`What becomes of a graphic that hangs, in ${where} on ${process.platform}:`);
  for (const row of rows) console.log(JSON.stringify(row));
  await session.detach().catch(() => {});
  return faults;
}

/** Fails if a process still works so long after its graphic has left. */
export async function checkEnded(id: number, { started }: Use, what: string): Promise<void> {
  await sleep(REST_AFTER_MS);
  const before = await useOf(id, started);
  await sleep(2000);
  const now = await useOf(id, started);
  const share = now && before ? (now.time - before.time) / 2 : 0;
  console.log(
    `${what}: its process ${now ? `uses ${Math.round(share * 100)}% of a core` : "has ended"}.`,
  );
  if (share > REST_SHARE) throw new Error(`${what}, and its process still works.`);
}
