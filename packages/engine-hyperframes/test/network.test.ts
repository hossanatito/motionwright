import { createSocket } from "node:dgram";
import { readFile, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { COUNTS_LOOKUPS, lookupsBy } from "@motionwright/engine-api/conformance";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { hyperframes } from "../src/index.ts";
import { ADDRESS } from "../src/problems.ts";
import { FRAME_RATE, neverCancelled, newProject } from "./tools.ts";

// A graphic can come from someone else, and must not reach the network while it is drawn. Chrome
// says nothing of a switch that it does not know, and full Chrome and the headless shell that users
// get do not know the same ones. So each switch has to be seen to work in the Chrome of the test.

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

/** Long enough for all that a page tries. Without protection the last way takes half a second. */
const TRYING = 3000;

const { plugin } = vi.hoisted(() => ({
  plugin: {
    /** The switches that it started Chrome with. */
    args: [] as string[],
    /** Another one for it. */
    more: [] as string[],
    /** Is given its Chrome before the first picture of the graphic. */
    beforeDrawing: undefined as ((chrome: Browser) => Promise<void>) | undefined,
    /** Is given its Chrome once the graphic's page has loaded. */
    afterLoading: undefined as ((chrome: Browser) => Promise<void>) | undefined,
  },
}));

vi.mock("puppeteer-core", async (original) => {
  const real = (await original<typeof import("puppeteer-core")>()).default;
  const launch: typeof real.launch = async (options) => {
    plugin.args = options?.args ?? [];
    const chrome = await real.launch({ ...options, args: [...plugin.args, ...plugin.more] });
    const newPage = chrome.newPage.bind(chrome);
    chrome.newPage = async () => {
      const page = await newPage();
      const goto = page.goto.bind(page);
      page.goto = async (...given) => {
        const answer = await goto(...given);
        await plugin.afterLoading?.(chrome);
        return answer;
      };
      const screenshot = page.screenshot.bind(page) as (options: unknown) => Promise<never>;
      page.screenshot = async (options: unknown) => {
        // The first picture is of the empty page.
        if (page.url().startsWith("http")) {
          const { beforeDrawing } = plugin;
          plugin.beforeDrawing = undefined;
          await beforeDrawing?.(chrome);
        }
        return screenshot(options);
      };
      return page;
    };
    return chrome;
  };
  return { default: { ...real, launch } };
});

const WITH_CONNECTIONS = [
  ...["fetch", "image", "beacon", "webSocket", "eventSource", "module", "styleSheet", "font"],
  ...["video", "frame", "preconnect", "prefetch", "preload", "modulePreload", "speculation"],
  ...["workerFetch", "workerSocket", "workerImport", "webRtcTcp", "webRtcTls", "webRtcPeerTcp"],
  ...["popUp", "form", "ping", "leave"],
];
const WITH_PACKETS = ["webTransport", "webRtcUdp", "webRtcTurn", "webRtcPeerUdp"];
const WITH_NAMES = [
  ...["nameInFetch", "nameInPreconnect", "nameInDnsPrefetch"],
  ...["nameInStun", "nameInTurn", "nameInPeer"],
];
/** Full Chrome does not take the first two here, and the headless shell knows none of the others. */
const NOT_IN_EVERY_CHROME = [
  ...["video", "speculation"],
  ...["preconnect", "nameInPreconnect", "nameInDnsPrefetch"],
];
const inEveryChrome = (way: string) => !NOT_IN_EVERY_CHROME.includes(way);

type Try = [way: string, out: string];

let project: Awaited<ReturnType<typeof newProject>>;
let chromePath: string;
/** The switches that the plugin gives Chrome. */
let switches: string[];
let script: string;
/** Each way to each listener, and what has arrived there. */
const tries: { way: string; host: string; out: string }[] = [];
const arrived = new Set<string>();
const ends: (() => void)[] = [];
let outside: string;
const HERE = "127.0.0.1";

beforeAll(async () => {
  project = await newProject();
  ({ chromePath } = project.ctx);
  script = await readFile(new URL("ways-out.js", import.meta.url), "utf8");
  await hyperframes.still(
    project.ctx,
    { ...project.target, frame: 0, output: join(project.root, "plain.png") },
    neverCancelled(),
  );
  switches = plugin.args;

  const address = Object.values(networkInterfaces())
    .flat()
    .find((one) => one?.family === "IPv4" && !one.internal)?.address;
  if (!address) throw new Error(`This test needs a network address besides ${HERE}`);
  outside = address;
  for (const host of [outside, HERE]) {
    for (const way of WITH_CONNECTIONS) {
      const server = createServer((connection) => {
        arrived.add(`${way} to ${host}`);
        connection.on("error", () => {}).destroy();
      });
      ends.push(() => server.close());
      await new Promise<void>((done) => server.listen(0, host, done));
      tries.push({ way, host, out: `${host}:${(server.address() as AddressInfo).port}` });
    }
    for (const way of WITH_PACKETS) {
      const socket = createSocket("udp4");
      socket.on("message", () => arrived.add(`${way} to ${host}`));
      ends.push(() => socket.close());
      await new Promise<void>((done) => socket.bind(0, host, done));
      tries.push({ way, host, out: `${host}:${socket.address().port}` });
    }
  }
});

afterAll(async () => {
  for (const end of ends) end();
  await project?.remove();
});

afterEach(() => {
  plugin.more = [];
  plugin.beforeDrawing = undefined;
  plugin.afterLoading = undefined;
  project.graphicLogged.length = 0;
  arrived.clear();
});

const placesFor = (isWanted: (way: string) => boolean): Try[] =>
  tries.filter(({ way }) => isWanted(way)).map(({ way, out }) => [way, out]);
const names = (ways: string[]): Try[] =>
  ways.flatMap((way): Try[] => [
    [way, "a-name.example"],
    // The computers nearby are asked for these.
    [way, "a-name.local"],
    [way, "a-name.LOCAL"],
  ]);
const scriptFor = (all: Try[]) =>
  `<script>${script}</script><script>tryWays(${JSON.stringify(all)})</script>`;

/**
 * Lets a page try these ways in a Chrome with these switches, and nothing else in their way: no
 * policy, and nobody who refuses its requests.
 */
async function inChrome(
  args: string[],
  use: (open: (all: Try[]) => Promise<Page>, chrome: Browser) => Promise<void>,
): Promise<void> {
  const checks = ["", "WebSockets", "WebRTC", "WebTransport"];
  const chrome = await puppeteer.launch({
    executablePath: chromePath,
    // Chrome's own checks keep pages from this computer and the ones nearby, but not from others.
    args: [
      ...[...args, COUNTS_LOOKUPS],
      `--disable-features=${checks.map((of) => `LocalNetworkAccessChecks${of}`).join()}`,
    ],
  });
  try {
    await use(async (all) => {
      const page = await chrome.newPage();
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        const answer = { contentType: "text/html", body: `<!doctype html>${scriptFor(all)}` };
        const isOurs = request.url() === ADDRESS;
        // One of a page that is going away can no longer be answered.
        (isOurs ? request.respond(answer) : request.continue()).catch(() => {});
      });
      // It may leave before it has loaded.
      await page.goto(ADDRESS).catch(() => {});
      return page;
    }, chrome);
  } finally {
    await chrome.close();
  }
}

const leaves = (way: string) => way === "leave";
const stays = (way: string) => !leaves(way);
const pause = () => new Promise((done) => setTimeout(done, TRYING));

// These two are what the others are worth: that nothing gets out says little if it never tried.
describe("a Chrome without protection", () => {
  test("lets out all that this test tries", async () => {
    // A computer's own proxy would be in the way.
    await inChrome(["--proxy-server=direct://"], async (open) => {
      await open(placesFor(stays));
      for (const place of placesFor(leaves)) await open([place]);
      const all = tries.filter(({ way }) => inEveryChrome(way));
      const expected = all.map(({ way, host }) => `${way} to ${host}`);
      await vi.waitFor(
        () => expect([...arrived]).toEqual(expect.arrayContaining(expected)),
        60_000,
      );
    });
  });

  test("looks up each name", async () => {
    await inChrome(["--proxy-server=direct://"], async (open, chrome) => {
      for (const one of names(WITH_NAMES.filter(inEveryChrome))) {
        const before = await lookupsBy(chrome);
        await open([one]);
        const isAsked = async () =>
          expect(await lookupsBy(chrome), one.join(" ")).toBeGreaterThan(before);
        await vi.waitFor(isAsked, 60_000);
      }
    });
  });
});

describe("the switches that the plugin gives Chrome", () => {
  test("let nothing out, even without the page's policy", async () => {
    await inChrome(switches, async (open, chrome) => {
      await open([...placesFor(stays), ...names(WITH_NAMES)]);
      for (const place of placesFor(leaves)) await open([place]);
      await pause();
      expect([...arrived]).toEqual([]);
      expect(await lookupsBy(chrome)).toBe(0);
    });
  });

  /** The switches but for those that contain one of these. */
  const without = (...parts: string[]) => {
    const others = switches.filter((text) => !parts.some((part) => text.includes(part)));
    expect(others.length).toBeLessThanOrEqual(switches.length - parts.length);
    // Without a proxy of ours Chrome takes the computer's.
    if (parts.includes("--proxy-server")) others.push("--proxy-server=direct://");
    return others;
  };
  // This one refuses addresses, too, but not what WebRTC looks up.
  const RULE = "--host-resolver-rules";

  test("keep connections in by the proxy alone, too", async () => {
    await inChrome(without(RULE), async (open) => {
      await open(placesFor(stays));
      for (const place of placesFor(leaves)) await open([place]);
      await pause();
      expect([...arrived]).toEqual([]);
    });
  });

  // The names that would hide it are turned off, as Chrome asks the computers nearby for such names.
  test("tell a page no address of this computer, which it could show", async () => {
    const learnt = async (args: string[]) => {
      let said = "";
      await inChrome(args, async (open) => {
        const page = await open([]);
        said = (await page.evaluate("addresses()")) as string;
      });
      return said;
    };
    expect(await learnt(without("webrtc-ip-handling-policy"))).toContain(outside);
    const said = await learnt(switches);
    expect(said).toContain("c=IN IP4 0.0.0.0");
    expect(said).not.toContain(outside);
    expect(said).not.toContain("candidate:");
  });

  const both = (way: string) => [`${way} to ${outside}`, `${way} to ${HERE}`];
  test.each([
    { gone: "a proxy", parts: [RULE, "--proxy-server"], way: "fetch", expected: both },
    { gone: "a proxy", parts: [RULE, "--proxy-server"], way: "webRtcTcp", expected: both },
    {
      gone: "the proxy for this computer",
      parts: [RULE, "--proxy-bypass-list"],
      way: "fetch",
      expected: () => [`fetch to ${HERE}`],
    },
    // Both of them, as each Chrome knows only one.
    { gone: "the policy", parts: ["webrtc-ip-handling-policy"], way: "webRtcUdp", expected: both },
    {
      gone: "the policy",
      parts: ["webrtc-ip-handling-policy"],
      way: "webRtcPeerUdp",
      expected: both,
    },
  ])("are needed: $way gets out without $gone", async ({ parts, way, expected }) => {
    await inChrome(without(...parts), async (open) => {
      await open(placesFor((one) => one === way));
      const all = () => expect([...arrived]).toEqual(expect.arrayContaining(expected(way)));
      await vi.waitFor(all, 60_000);
    });
  });

  test.each([
    { part: RULE, name: "a-name.example" },
    { part: "WebRtcHideLocalIpsWithMdns", name: "a-name.local" },
  ])("are needed: $name is looked up without $part", async ({ part, name }) => {
    await inChrome(without(part), async (open, chrome) => {
      await open([["nameInTurn", name]]);
      await vi.waitFor(async () => expect(await lookupsBy(chrome)).toBeGreaterThan(0), 60_000);
    });
  });
});

describe("a graphic that tries every way out", () => {
  const graphicWith = (name: string, all: Try[], more = "") =>
    project.changedGraphic(name, (source) =>
      source.replace(
        "<body>",
        `<body><script>console.warn("It tries")</script>${scriptFor(all)}${more}`,
      ),
    );
  const makeStill = (folder: string) => {
    const output = join(project.root, "curious.png");
    const request = { ...project.target, folder, frame: 7, output };
    return hyperframes.still(project.ctx, request, neverCancelled());
  };
  const makeVideo = (folder: string) => {
    const output = join(project.root, "curious.mov");
    const range = { from: 0, to: 10, format: "prores4444", output } as const;
    return hyperframes.render(
      project.ctx,
      { ...project.target, folder, ...range },
      neverCancelled(),
    );
  };

  test.each([
    ["a still", makeStill],
    ["a render", makeVideo],
  ])("reaches nobody while %s is made", async (_, make) => {
    const folder = await graphicWith("curious", [...placesFor(stays), ...names(WITH_NAMES)]);
    let lookups: number | undefined;
    plugin.more = [COUNTS_LOOKUPS];
    plugin.beforeDrawing = async (chrome) => {
      await pause();
      lookups = await lookupsBy(chrome);
    };
    await make(folder);
    expect(project.graphicLogged.join("\n")).toContain("It tries");
    expect([...arrived]).toEqual([]);
    expect(lookups).toBe(0);
  });

  test("reaches nobody while it is described", async () => {
    // Chrome is ended as soon as the graphic has told about itself. So this one goes on loading for
    // as long as its tries take, one picture after the other. Its clock stands still, its timers not.
    const busy = `<script>
      let isOver = false;
      let count = 0;
      setTimeout(() => (isOver = true), ${TRYING});
      const loadNext = () => {
        if (isOver) return console.warn("It has tried");
        Object.assign(new Image(), { onload: loadNext, src: "dot.svg?" + ++count });
      };
      loadNext();
    </script>`;
    const folder = await graphicWith(
      "described",
      [...placesFor(stays), ...names(WITH_NAMES)],
      busy,
    );
    const dot = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
    await writeFile(join(folder, "src", "dot.svg"), dot);
    let lookups: number | undefined;
    let said = "";
    plugin.more = [COUNTS_LOOKUPS];
    plugin.afterLoading = async (chrome) => {
      said = project.graphicLogged.join("\n");
      lookups = await lookupsBy(chrome);
    };
    const { length } = await hyperframes.describe(project.ctx, { folder, frameRate: FRAME_RATE });
    expect(length).toBeGreaterThan(0);
    // It had all that time.
    expect(said).toContain("It has tried");
    expect([...arrived]).toEqual([]);
    expect(lookups).toBe(0);
  });

  // This shows that the plugin refuses the request for another page, not that the switches hold it.
  // The first test of the switches shows that, as nobody refuses requests there.
  test("is not let go to another page, and cannot be drawn then", async () => {
    const folder = await graphicWith("leaving", placesFor(leaves));
    await expect(makeStill(folder)).rejects.toThrow("The graphic could not be drawn.");
    expect(project.graphicLogged.join("\n")).toContain("It tries");
    expect([...arrived]).toEqual([]);
  });
});
