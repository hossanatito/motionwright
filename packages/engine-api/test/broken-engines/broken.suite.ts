import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineEngineTests, testContext } from "../../src/conformance.js";
import type { Engine } from "../../src/index.js";
import { plainEngine } from "../plain-engine/engine.js";

/** Copies of the plain engine, each with one fault an engine could really have. */
const brokenEngines: Record<string, Engine> = {
  "opaque background": {
    ...plainEngine,
    async create(ctx, request) {
      await plainEngine.create(ctx, request);
      const file = join(request.folder, "src", "index.html");
      const page = await readFile(file, "utf8");
      await writeFile(file, page.replace("body {", "body { background: white;"));
    },
  },
  "off-by-one range": {
    ...plainEngine,
    render: (ctx, request, job) =>
      plainEngine.render(ctx, { ...request, from: request.from + 1, to: request.to + 1 }, job),
  },
  "ignores cancel": {
    ...plainEngine,
    render: (ctx, request, job) =>
      plainEngine.render(ctx, request, { ...job, signal: new AbortController().signal }),
  },
};

for (const [name, engine] of Object.entries(brokenEngines)) {
  defineEngineTests(name, async () => ({ engine, ctx: testContext() }));
}
