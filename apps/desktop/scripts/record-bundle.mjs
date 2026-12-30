// A vite plugin that notes which modules are in the window's bundle, for notices.mjs, and stops
// the build for what it cannot see into.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

/** What a style sheet takes in with `@import` or `url()`. */
const TAKEN = /(@import\s*(?:url\()?|url\()\s*["']?([^"')\s;]+)/g;

/** Writes to `node_modules/.notices/window.json`, only for the app's own build into `dist`. */
export function recordBundle() {
  let config;
  const modules = new Set();
  // The browser tests build a page of their own elsewhere, which is not shipped.
  const isShipped = () => config.build.outDir.endsWith("dist");

  /** Stops the build if this style sheet of the app, or one that it takes in, uses a package. */
  async function look(plugin, sheet, seen) {
    if (seen.has(sheet)) return;
    seen.add(sheet);
    const css = await readFile(sheet, "utf8");
    for (const [, how, target] of css.matchAll(TAKEN)) {
      if (target.startsWith("data:")) continue;
      const [path] = target.split(/[?#]/);
      const file = path.startsWith("/") ? join(config.root, path) : resolve(dirname(sheet), path);
      const own = /^[./]/.test(target) || existsSync(file);
      if (!own || target.includes("node_modules")) {
        plugin.error(`${sheet} takes ${target} from a package, which the notices would miss`);
      }
      if (how.startsWith("@import")) await look(plugin, file, seen);
    }
  }

  return {
    name: "record-bundle",
    apply: "build",
    configResolved(resolved) {
      config = resolved;
    },
    async generateBundle(_options, bundle) {
      const repo = join(config.root, "../..");
      const seen = new Set();
      for (const item of Object.values(bundle)) {
        // A web worker is bundled apart, and a file taken in by its address is only copied:
        // what either holds is in no list of modules.
        const isKnown = item.fileName === "index.html" || item.fileName?.endsWith(".css");
        if (item.type === "asset" && !isKnown && isShipped()) {
          this.error(
            `${item.fileName} would be in the window's bundle, and the notices cannot see what ` +
              "is in it. List what it holds in scripts/notices.mjs first, and allow the file in " +
              "scripts/record-bundle.mjs.",
          );
        }
        for (const id of Object.keys(item.modules ?? {})) {
          if (id.startsWith("\0")) modules.add(id);
          else modules.add(relative(repo, id).replaceAll("\\", "/"));
          const [file, query] = id.split("?");
          // Such a worker is a text inside the script, so it is not even a file.
          if (/(^|&)(shared)?worker\b/.test(query ?? "") && isShipped()) {
            this.error(`${id} is a worker, and the notices cannot see what is in it`);
          }
          // What a style sheet takes from a package is not a module of its own.
          if (file.endsWith(".css")) await look(this, file, seen);
        }
      }
    },
    async writeBundle() {
      if (!isShipped()) return;
      const folder = join(config.root, "node_modules/.notices");
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, "window.json"),
        `${JSON.stringify([...modules].sort(), null, 2)}\n`,
      );
    },
  };
}
