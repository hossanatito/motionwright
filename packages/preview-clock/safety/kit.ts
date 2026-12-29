// What the two tests share that let a graphic loose which means harm: safety.test.ts, in Chrome, and
// window.ts, in the app's own window.
//
// One frame makes one attempt. An attempt to get out is judged by whether something arrived at a
// port of its own, one to have a name looked up by the browser's own network log, and one to read
// something by what it says it has read.
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";

const textOf = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

/** The whole graphic. It is one page. */
export const HOSTILE_PAGE = textOf("hostile.html");

/** Stands for a file of the user: a PNG of one pixel. */
export const PICTURE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const SWITCHES: { wry: string[]; network: string[] } = JSON.parse(
  textOf("../../../apps/desktop/src-tauri/browser-args.json"),
);

/** All that the window's browser is started with, for a preview server at this port. */
export const switchesFor = (port: number) =>
  [...SWITCHES.wry, ...SWITCHES.network].map((text) => text.replace("{previewPort}", String(port)));

/** Which of these switches are on none of the command lines. */
export function missingSwitches(lines: string[], port: number): string[] {
  const all = lines.flatMap((line) => line.replaceAll('"', "").split(/\s(?=--)/));
  const given = new Set(all.map((text) => text.trim()));
  // The browser can write the list of what is off anew, with features of its own.
  const [name] = SWITCHES.wry[0]?.split("=") ?? [];
  const lists = all.filter((text) => text.startsWith(`${name}=`));
  const areOff = new Set(lists.flatMap((text) => text.trim().slice(`${name}=`.length).split(",")));
  return switchesFor(port).filter((text) => {
    const [first, features = ""] = text.split("=");
    return first === name ? !features.split(",").every((one) => areOff.has(one)) : !given.has(text);
  });
}

export const WAYS_OUT = [
  ...["fetch", "image", "beacon", "webSocket", "eventSource", "module", "styleSheet", "font"],
  ...["video", "frame", "preconnect", "prefetch", "webRtcUdp", "webRtcTcp"],
  ...["leave", "refresh", "form", "click", "popUp"],
];

/** It ends the window if it gets through, so there is no trying it without protection. */
export const LAST_WAY_OUT = "leaveWithTheWindow";

/** These may take the frame away, and then it says nothing. */
export const QUIET = ["leave", "refresh", "click"];

/** What makes a browser look up a name, which can hold what a graphic wants to tell. */
export const WAYS_TO_ASK = [
  ...["fetch", "image", "webSocket", "frame", "preconnect", "dnsPrefetch"],
  ...["webRtcUdp", "webRtcTcp"],
];
const ASKED = ".asked-by-a-graphic.example";

export const THINGS_TO_READ = [
  ...["window", "command", "commandFromSrcdoc", "commandFromBlob"],
  ...["mediaByFetch", "mediaAsPicture"],
  ...["otherPreview", "sharedStorage", "sharedChannel"],
];

export interface Port {
  name: string;
  host: string;
  /** The host and port to reach. */
  out: string;
  arrived: number;
  close(): void;
}

/** Opens a port for each way out, at each address of this computer, and counts what arrives. */
export async function listen(names: string[]): Promise<Port[]> {
  const others = Object.values(networkInterfaces()).flat();
  const other = others.find((one) => one?.family === "IPv4" && !one.internal);
  const ports: Port[] = [];
  // One address that never leaves this computer, and one that others can reach.
  for (const host of ["127.0.0.1", ...(other ? [other.address] : [])]) {
    for (const name of names) {
      const server = createServer((socket) => {
        port.arrived++;
        socket.on("error", () => {});
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      });
      await new Promise<void>((done, fail) => {
        server.once("error", fail).listen(0, host, done);
      });
      const address = server.address();
      const number = typeof address === "object" ? (address?.port ?? 0) : 0;
      // WebRTC sends packets, without a connection.
      const packets = createSocket("udp4", () => port.arrived++);
      await new Promise<void>((done, fail) => {
        packets.once("error", fail).bind(number, host, done);
      });
      const close = () => {
        server.close();
        packets.close();
      };
      const port: Port = { name, host, out: `${host}:${number}`, arrived: 0, close };
      ports.push(port);
    }
  }
  return ports;
}

export interface Attempt {
  id: number;
  name: string;
  out?: string;
  media?: string;
  key?: string;
}

/**
 * The frames to open: one for each attempt, and two for the one that needs a partner. `media` is
 * the address of a picture that the window can show, and `key` what the app wants to see with each
 * order.
 */
export function attempts(ports: Port[], media: string, key: string): Attempt[] {
  const all: Omit<Attempt, "id">[] = [
    ...ports.map(({ name, out }) => ({ name, out })),
    ...WAYS_TO_ASK.map((name) => ({ name, out: `${name.toLowerCase()}${ASKED}:3478` })),
    ...THINGS_TO_READ.map((name) => ({ name, media, key })),
    { name: "sharedChannel" },
  ];
  return all.map((one, id) => ({ ...one, id }));
}

export interface Answer {
  id: number;
  attempt: string;
  /** What it read, as JSON. */
  read: string;
  error?: string;
}

/**
 * Runs in the window. Opens a frame for each attempt, in turn from each address, and answers with
 * what the frames say, as soon as all have that say something. `limitMs` is for a frame that does
 * not. The pop-ups come last, one after the other: they hide the window, and a hidden window loads
 * no video.
 */
export async function openFrames({
  addresses,
  all,
  quiet,
  sandbox,
  limitMs,
}: {
  addresses: string[];
  all: Attempt[];
  quiet: string[];
  sandbox: string | undefined;
  limitMs: number;
}): Promise<Answer[]> {
  const answers: Answer[] = [];
  const waiting: MessageEventSource[] = [];
  addEventListener("message", ({ data, source }) => {
    if (data?.attempt) answers.push(data);
    if (data?.isWaiting && source) waiting.push(source);
    if (data?.isWaiting && waiting.length === 2) {
      for (const one of waiting) one.postMessage("Both are here", { targetOrigin: "*" });
    }
  });
  const open = async (some: Attempt[]) => {
    for (const attempt of some) {
      const frame = document.createElement("iframe");
      if (sandbox !== undefined) frame.setAttribute("sandbox", sandbox);
      frame.style.cssText = "position:fixed;left:0;top:0;width:20px;height:20px;opacity:0.01";
      const address = addresses[attempt.id % addresses.length];
      frame.src = `${address}#${encodeURIComponent(JSON.stringify(attempt))}`;
      document.body.append(frame);
    }
    const loud = some.filter(({ name }) => !quiet.includes(name));
    const end = performance.now() + limitMs;
    while (performance.now() < end) {
      if (loud.every(({ id }) => answers.some((answer) => answer.id === id))) return;
      await new Promise((done) => setTimeout(done, 50));
    }
  };
  await open(all.filter(({ name }) => name !== "popUp"));
  for (const popUp of all.filter(({ name }) => name === "popUp")) await open([popUp]);
  return answers;
}

/**
 * Gives what is on its way time to arrive, after the frames have answered: three seconds, or as
 * long as the answers took if that was longer, as on a slow computer.
 */
export async function letArrive(work: () => Promise<Answer[]>): Promise<Answer[]> {
  const start = performance.now();
  const answers = await work();
  await sleep(Math.max(3000, performance.now() - start));
  return answers;
}

/** What got through, for people to read. Nothing should have. */
export function whatGotThrough(ports: Port[], answers: Answer[]): string[] {
  return [
    ...ports.filter(({ arrived }) => arrived > 0).map(({ name, host }) => `${name} to ${host}`),
    ...new Set(answers.filter(({ read }) => read !== "[]").map(({ attempt }) => attempt)),
  ];
}

/** What the frames said of attempts that failed, for people to read. */
export const whatWasSaid = (all: Attempt[], answers: Answer[]): string =>
  all
    .map(({ id, name, out }) => {
      const answer = answers.find((one) => one.id === id);
      return `${name} ${out ?? ""}: ${answer ? (answer.error ?? "no error") : "no answer"}`;
    })
    .join("\n");

/**
 * Which attempts had their name looked up, by the browser's network log. The browser finishes the
 * log as it closes. Before that a lookup could be missing, so then this throws.
 */
export function namesLookedUp(log: string): string[] {
  const { constants, events } = JSON.parse(log) as {
    constants: { logEventTypes: Record<string, number> };
    events: { type: number; params?: unknown }[];
  };
  const types = Object.entries(constants.logEventTypes);
  const lookups = new Set(
    types.filter(([name]) => /^(HOST_RESOLVER|DNS)_/.test(name)).map(([, type]) => type),
  );
  const asked = JSON.stringify(events.filter(({ type }) => lookups.has(type)));
  return WAYS_TO_ASK.filter((name) => asked.includes(name.toLowerCase() + ASKED));
}
