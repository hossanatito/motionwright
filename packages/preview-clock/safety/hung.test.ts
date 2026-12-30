// Prints what becomes of a graphic that hangs, in Chrome on this system. See hung.ts. The same is
// done in the app's own window by window.ts.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "vitest";
import { openChrome } from "../test/browser.ts";
import { CASES, HUNG_PAGE, watchHung } from "./hung.ts";

test("what a graphic that hangs leaves behind is known", async () => {
  const server = createServer(({ url }, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(url === "/" ? "<!doctype html><title>The window</title>" : HUNG_PAGE);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const browser = await openChrome([
    "--host-resolver-rules=MAP *.localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ]);
  try {
    const page = await browser.newPage();
    await page.goto(`http://window.localhost:${port}/`);
    const addresses = [...CASES, "other"].map((_, n) => `http://hung${n}.localhost:${port}/page`);
    const rows = await watchHung(browser, page, addresses, "Chrome");
    expect(rows).toHaveLength(CASES.length);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
}, 600_000);
