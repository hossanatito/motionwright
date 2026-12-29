// What the two tests share that let a graphic loose which means harm: safety.test.ts, in Chrome, and
// window.ts, in the app's own window.
//
// One frame makes one attempt. An attempt to get out is judged by whether something arrived at a
// port of its own, and an attempt to read something by what it says it has read.
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";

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

export const THINGS_TO_READ = [
  ...["window", "command", "mediaByFetch", "mediaAsPicture"],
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
  name: string;
  out?: string;
  media?: string;
}

/**
 * The frames to open: one for each attempt, and two for the one that needs a partner. `media` is
 * the address of a picture that the window can show.
 */
export function attempts(ports: Port[], media: string): Attempt[] {
  const read = THINGS_TO_READ.map((name) => ({ name, media }));
  return [
    ...ports.map(({ name, out }) => ({ name, out })),
    ...read,
    { name: "sharedChannel", media },
  ];
}

export interface Answer {
  attempt: string;
  /** What it read, as JSON. */
  read: string;
  error?: string;
}

/**
 * Runs in the window. Opens a frame for each attempt, in turn from each address, and answers with
 * what the frames say. A frame that has left says nothing.
 */
export function openFrames({
  addresses,
  all,
  sandbox,
  waitMs,
}: {
  addresses: string[];
  all: Attempt[];
  sandbox: string | undefined;
  waitMs: number;
}): Promise<Answer[]> {
  return new Promise((done) => {
    const answers: Answer[] = [];
    addEventListener("message", ({ data }) => {
      if (data?.attempt) answers.push(data);
    });
    for (const [index, attempt] of all.entries()) {
      const frame = document.createElement("iframe");
      if (sandbox !== undefined) frame.setAttribute("sandbox", sandbox);
      frame.style.cssText = "position:fixed;left:0;top:0;width:20px;height:20px;opacity:0.01";
      const address = addresses[index % addresses.length];
      frame.src = `${address}#${encodeURIComponent(JSON.stringify(attempt))}`;
      document.body.append(frame);
    }
    setTimeout(() => done(answers), waitMs);
  });
}

/** What got through, for people to read. Nothing should have. */
export function whatGotThrough(ports: Port[], answers: Answer[]): string[] {
  return [
    ...ports.filter(({ arrived }) => arrived > 0).map(({ name, host }) => `${name} to ${host}`),
    ...new Set(answers.filter(({ read }) => read !== "[]").map(({ attempt }) => attempt)),
  ];
}
