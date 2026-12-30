// A vite plugin that notes which modules are in the window's bundle, for notices.mjs.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

/** What a style sheet takes in with `@import` or `url()`. */
const TAKEN = /(?:@import\s+(?:url\()?|url\()\s*["']?([^"')\s;]+)/g;

/** Writes to `node_modules/.notices/window.json`, only for the app's own build into `dist`. */
export function recordBundle() {
  let config;
  const modules = new Set();
  return {
    name: "record-bundle",
    apply: "build",
    configResolved(resolved) {
      config = resolved;
    },
    async generateBundle(_options, bundle) {
      const repo = join(config.root, "../..");
      for (const chunk of Object.values(bundle)) {
        for (const id of Object.keys(chunk.modules ?? {})) {
          if (id.startsWith("\0")) modules.add(id);
          else modules.add(relative(repo, id).replaceAll("\\", "/"));
          // What a style sheet takes from a package is not a module of its own.
          const [file, query] = id.split("?");
          if (query || !file.endsWith(".css")) continue;
          const css = await readFile(file, "utf8");
          for (const [, target] of css.matchAll(TAKEN)) {
            const own = /^([./]|data:)/.test(target) || existsSync(join(dirname(file), target));
            if (own && !target.includes("node_modules")) continue;
            this.error(`${file} takes ${target} from a package, which the notices would miss`);
          }
        }
      }
    },
    async writeBundle() {
      if (!config.build.outDir.endsWith("dist")) return;
      const folder = join(config.root, "node_modules/.notices");
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, "window.json"),
        `${JSON.stringify([...modules].sort(), null, 2)}\n`,
      );
    },
  };
}
