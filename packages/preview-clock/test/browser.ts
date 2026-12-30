// Runs the preview in a real Chrome: a small server for the files, and a page with the package.
import { createReadStream, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome, testContext } from "@motionwright/engine-api/test-tools";
import { build } from "esbuild";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".wav": "audio/wav",
  ".webm": "video/webm",
};

/** Holds back or refuses files, so that a test can act out what goes wrong. */
export interface Trouble {
  /** Told of each request and its first byte; answers with how long to wait, or "refuse". */
  before?(path: string, start: number, size: number): Promise<void> | "refuse" | undefined;
  /** How many bytes are given at once. */
  most?: number;
}

export interface Server {
  address: string;
  close(): Promise<void>;
}

/** Serves a folder, in pieces when asked for them, as the app's own server for media does. */
export async function serve(folder: string, trouble: Trouble = {}): Promise<Server> {
  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const path = decodeURIComponent(new URL(request.url ?? "/", "http://local").pathname);
    const file = resolve(folder, `.${path}`);
    const isInside = file.startsWith(folder + sep);
    const known = isInside ? statSync(file, { throwIfNoEntry: false }) : undefined;
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    const wait = trouble.before?.(path, Number(range?.[1] ?? 0), known?.size ?? 0);
    if (!known?.isFile() || wait === "refuse") return void response.writeHead(404).end();
    await wait;
    const headers: Record<string, string> = {
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "Content-Range",
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
    };
    if (!range) {
      response.writeHead(200, { ...headers, "content-length": known.size });
      return void createReadStream(file).pipe(response);
    }
    const start = Number(range[1]);
    if (start >= known.size) {
      return void response.writeHead(416, { "content-range": `bytes */${known.size}` }).end();
    }
    const asked = range[2] ? Number(range[2]) : known.size - 1;
    // As the app does it: never more than 4 MiB at once.
    const { most = 4 * 1024 * 1024 } = trouble;
    const end = Math.min(asked, known.size - 1, start + most - 1);
    response.writeHead(206, {
      ...headers,
      "content-length": end - start + 1,
      "content-range": `bytes ${start}-${end}/${known.size}`,
    });
    createReadStream(file, { start, end }).pipe(response);
  };
  const server = createServer((request, response) => {
    answer(request, response).catch(() => response.destroy());
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

/** One of the pages in this folder as plain JavaScript. */
export async function bundle(name: string): Promise<string> {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(`./${name}.ts`, import.meta.url))],
    ...{ bundle: true, write: false, format: "esm", target: "chrome120", logLevel: "warning" },
  });
  return outputFiles[0]?.text ?? "";
}

/** A folder that is there for as long as a test runs. */
export async function temporaryFolder(): Promise<{ folder: string; remove(): Promise<void> }> {
  const folder = await mkdtemp(join(tmpdir(), "motionwright-preview-"));
  return { folder, remove: () => rm(folder, { recursive: true, force: true }) };
}

/** Sound may start without a click, as in the app's own window. */
export function openChrome(args: string[] = []) {
  const { chromePath } = testContext();
  return launchChrome(chromePath, {
    args: ["--autoplay-policy=no-user-gesture-required", ...args],
  });
}
