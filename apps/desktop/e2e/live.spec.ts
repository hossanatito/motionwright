// Shows a real graphic in the window, from a host of its own as in the app, and looks at pictures of
// the window. packages/preview-clock/safety/live.ts does the same with the built app.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { testContext } from "../../../packages/engine-api/src/test-tools.ts";
import { hyperframes } from "../../../packages/engine-hyperframes/src/index.ts";
import { checkSeen } from "../../../packages/preview-clock/safety/seen.ts";
import { test } from "./tools.ts";

const FRAME_RATE = { num: 30, den: 1 };
const LENGTH = 120;
const TYPES: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".webm": "video/webm",
  ".woff2": "font/woff2",
};

let root = "";
let address = "";
let entry = "";
const server = createServer(async (request, response) => {
  const path = decodeURIComponent(new URL(request.url ?? "/", "http://local").pathname);
  const bytes = await readFile(join(root, path)).catch(() => undefined);
  if (!bytes) return void response.writeHead(404).end();
  const type = TYPES[extname(path)] ?? "application/octet-stream";
  const headers = { "access-control-allow-origin": "*", "content-type": type };
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
  if (!range) return void response.writeHead(200, headers).end(bytes);
  const [start, end] = [Number(range[1]), Number(range[2] || bytes.length - 1)];
  const part = { ...headers, "content-range": `bytes ${start}-${end}/${bytes.length}` };
  response.writeHead(206, part).end(bytes.subarray(start, end + 1));
});

test.beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mw-live-"));
  const fontsDir = fileURLToPath(
    new URL("../../../packages/engine-hyperframes/fonts/", import.meta.url),
  );
  const ctx = { ...testContext(), fontsDir, workDir: root };
  const folder = join(root, "graphic");
  await hyperframes.create(ctx, {
    ...{ folder, template: "opening-title", length: LENGTH, frameRate: FRAME_RATE },
  });
  const target = {
    ...{ folder, projectFolder: root, values: {}, frameRate: FRAME_RATE },
    size: { width: 1920, height: 1080 },
  };
  const page = await hyperframes.preparePreview(ctx, target);
  entry = `${page.root.slice(root.length)}/${page.entry}`.replaceAll("\\", "/");
  await hyperframes.render(
    ctx,
    { ...target, from: 0, to: LENGTH, format: "webm-alpha", output: join(root, "render.webm") },
    { signal: new AbortController().signal, progress() {} },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
test.afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await rm(root, { recursive: true, force: true });
});

test("a graphic is seen before it is rendered, after that, and while it plays", async ({
  page,
  baseURL,
}, info) => {
  test.setTimeout(180_000);
  // The window is of another site than the graphics.
  await page.goto(`${baseURL?.replace("127.0.0.1", "localhost")}/e2e/window.html?sample=none`);
  await page.getByRole("main").waitFor();
  // Its renders are held back until they are asked for.
  await page.evaluate(
    ({ liveUrl, render }) => {
      const app = window.app;
      const listeners: Parameters<typeof app.onGraphicRendered>[0][] = [];
      let asked: { graphicId: string; key: string } | undefined;
      let url: string | null = null;
      app.onGraphicRendered = async (listener) => {
        listeners.push(listener);
        return () => {};
      };
      app.prepareGraphic = async (graphicId) => {
        asked = { graphicId, key: `${graphicId} 1` };
        return { key: asked.key, liveUrl, renderedUrl: url };
      };
      Object.assign(window, {
        finishRender() {
          url = render;
          for (const listener of listeners) if (asked) listener({ ...asked, url: render });
        },
      });
    },
    {
      liveUrl: `${address.replace("127.0.0.1", "title.localhost")}${entry}`,
      render: `${address}/render.webm`,
    },
  );
  let looks = 0;
  await checkSeen({
    evaluate: (expression) => page.evaluate(expression),
    press: (key) => page.keyboard.press(key),
    picture: async (clip) => (await page.screenshot({ clip })).toString("base64"),
    // Asked twice while it is live, and then until it is there.
    async isRendered() {
      looks++;
      if (looks <= 2) return false;
      await page.evaluate("finishRender()");
      return true;
    },
    async keep(name, picture) {
      await info.attach(name, { body: Buffer.from(picture, "base64"), contentType: "image/png" });
    },
  });
  expect(looks).toBeGreaterThan(2);
});
