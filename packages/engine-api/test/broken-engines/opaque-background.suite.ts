import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { plainEngine } from "../plain-engine/engine.js";
import { testBrokenEngine } from "./broken.js";

testBrokenEngine("opaque background", {
  async create(ctx, request) {
    await plainEngine.create(ctx, request);
    const file = join(request.folder, "src", "index.html");
    const page = await readFile(file, "utf8");
    await writeFile(file, page.replace("body {", "body { background: white;"));
  },
});
