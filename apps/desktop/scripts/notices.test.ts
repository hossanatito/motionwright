// @vitest-environment node
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  bundleComponents,
  crateComponents,
  engineComponents,
  fontComponents,
  isAllowed,
  sortCrates,
  stdComponents,
  unknownFiles,
  writeNotices,
} from "./notices.mjs";
import { recordBundle } from "./record-bundle.mjs";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mw-notices-"));
});
afterEach(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

async function put(file: string, text: string) {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), text);
}
const words = (who: string) => `Copyright ${who}\n\n${"Permission is hereby granted. ".repeat(12)}`;
const allowed = {
  MIT: { note: "" },
  "Apache-2.0": { note: "" },
  "MPL-2.0": { note: "weak copyleft", only: ["cssparser"] },
};
const NONE = { allowed, borrowed: [] };

const npm = (name: string, more = {}) =>
  put(
    `node_modules/${name}/package.json`,
    JSON.stringify({ name, version: "1.2.3", license: "MIT", ...more }),
  );
const bundle = (name: string) => bundleComponents({ ...NONE, repo: root, modules: [name] });

test("a licence expression needs every part of an AND and one of an OR", () => {
  expect(isAllowed("MIT", "a", allowed)).toBe(true);
  expect(isAllowed("GPL-3.0-only", "a", allowed)).toBe(false);
  expect(isAllowed("GPL-3.0-only OR MIT", "a", allowed)).toBe(true);
  expect(isAllowed("GPL-3.0-only/MIT", "a", allowed)).toBe(true);
  expect(isAllowed("MIT AND GPL-3.0-only", "a", allowed)).toBe(false);
  expect(isAllowed("(MIT OR Apache-2.0) AND GPL-3.0-only", "a", allowed)).toBe(false);
  expect(isAllowed("", "a", allowed)).toBe(false);
  expect(isAllowed("MIT OR", "a", allowed)).toBe(false);
});

test("a copyleft licence is allowed only for the packages that have been looked at", () => {
  expect(isAllowed("MPL-2.0", "cssparser", allowed)).toBe(true);
  expect(isAllowed("MPL-2.0", "another", allowed)).toBe(false);
});

test("a bundled package is listed with its licence text, with plain line ends", async () => {
  await npm("thing");
  await put("node_modules/thing/LICENSE", words("Ann").replaceAll("\n", "\r\n"));
  await put("node_modules/thing/index.js", "");
  const { components, problems } = await bundle("node_modules/thing/index.js");
  expect(problems).toEqual([]);
  expect(components).toMatchObject([{ name: "thing", version: "1.2.3", license: "MIT" }]);
  expect(components[0]?.texts).toEqual([words("Ann").trim()]);
});

test("a package without a licence text is a problem", async () => {
  await npm("bare");
  await put("node_modules/bare/index.js", "");
  const { problems } = await bundle("node_modules/bare/index.js");
  expect(problems).toEqual([
    "bare 1.2.3 comes with no licence text. See scripts/licences/borrowed.json.",
  ]);
});

test("a licence that nobody has looked at is a problem", async () => {
  await npm("strict", { license: "GPL-3.0-only" });
  await put("node_modules/strict/LICENSE", words("Ben"));
  await put("node_modules/strict/index.js", "");
  const { problems } = await bundle("node_modules/strict/index.js");
  expect(problems).toEqual([
    "strict 1.2.3 is under GPL-3.0-only, which is not in scripts/licences/allowed.json",
  ]);
});

test("others' code inside a package must be known", async () => {
  await npm("outer");
  await put("node_modules/outer/LICENSE", words("Cy"));
  await put("node_modules/outer/vendor/inner.js", "");
  const { problems } = await bundle("node_modules/outer/vendor/inner.js");
  expect(problems).toEqual([expect.stringMatching(/others' code.*vendor\/inner\.js/)]);
});

test("a file that is neither the app's nor a package's is a problem", async () => {
  await put("somewhere/loose.js", "");
  const { problems } = await bundle("somewhere/loose.js");
  expect(problems).toEqual([expect.stringContaining("somewhere/loose.js")]);
});

const crate = async (name: string, files: Record<string, string>, license = "MIT") => {
  for (const [file, text] of Object.entries(files)) await put(`${name}/${file}`, text);
  await mkdir(join(root, name), { recursive: true });
  return { name, version: "0.1.0", license, folder: join(root, name) };
};

test("a crate is listed with every licence file in it", async () => {
  const one = await crate("one", {
    "LICENSE-MIT": words("Di"),
    "src/tables/LICENSE-UNICODE": words("Unicode"),
    "tests/LICENSE": words("only for tests"),
    "src/license.rs": "not a licence",
  });
  const { components, problems } = await crateComponents({ ...NONE, crates: [one] });
  expect(problems).toEqual([]);
  expect(components[0]?.texts).toEqual([words("Di").trim(), words("Unicode").trim()]);
});

test("a crate without a licence text is a problem, a NOTICE alone is none", async () => {
  const none = await crate("none", { NOTICE: words("Ed") });
  const { problems } = await crateComponents({ ...NONE, crates: [none] });
  expect(problems).toEqual([
    "none 0.1.0 comes with no licence text. See scripts/licences/borrowed.json.",
  ]);
});

test("a text fetched from the project counts for that version only", async () => {
  const bare = await crate("bare", {});
  await put("texts/bare.txt", words("Fay"));
  const entry = { for: "bare", version: "0.1.0", file: "bare.txt", from: "https://example.org/x" };
  const given = { allowed, borrowed: [entry], texts: join(root, "texts"), crates: [bare] };
  const found = await crateComponents(given);
  expect(found.problems).toEqual([]);
  expect(found.components[0]).toMatchObject({ from: entry.from, texts: [words("Fay").trim()] });

  const newer = await crateComponents({ ...given, crates: [{ ...bare, version: "0.2.0" }] });
  expect(newer.problems).toEqual([
    "bare 0.2.0 comes with no licence text. See scripts/licences/borrowed.json.",
  ]);
});

test("every family of the app's own font folder needs a licence", async () => {
  await put("public/fonts/fresh/latin.woff2", "");
  const { problems } = await fontComponents({
    ...NONE,
    publicFolder: join(root, "public"),
    css: "",
    engineFonts: [],
    runtimeFonts: join(root, "none"),
  });
  expect(problems).toEqual([expect.stringContaining("public/fonts/fresh")]);
});

test("the Rust library lists what is in it for Windows, from Rust's own notices", async () => {
  const sysroot = join(root, "sysroot");
  const lib = "sysroot/lib/rustlib/x86_64-pc-windows-msvc/lib";
  for (const name of ["std", "cfg_if", "test"]) await put(`${lib}/lib${name}-0123abc.rlib`, "");
  await put(
    "sysroot/share/doc/rust/COPYRIGHT-library.html",
    `<h2 id="in-tree-files">x</h2><p><b>License:</b> MIT</p><p><b>Copyright:</b> The Rust Project</p>
<h2 id="out-of-tree-dependencies">y</h2>
<h3>📦 cfg-if-1.0.4</h3><p><b>License:</b> MIT</p><details><summary><code>LICENSE-MIT</code></summary>
<pre>
Copyright &#60;Gil&#62; ${"Permission is hereby granted. ".repeat(12)}
</pre></details>`,
  );
  await put("sysroot/share/doc/rust/licenses/MIT.txt", words("<holders>"));
  const { components, problems } = await stdComponents({ ...NONE, sysroot, version: "1.0.0" });
  expect(problems).toEqual([]);
  expect(components.map(({ name }) => name)).toEqual(["Rust standard library", "cfg-if"]);
  expect(components[1]?.texts[0]).toContain("Copyright <Gil>");

  await put(`${lib}/libunheard-0123abc.rlib`, "");
  const more = await stdComponents({ ...NONE, sysroot, version: "1.0.0" });
  expect(more.problems).toEqual([expect.stringContaining("unheard")]);
});

const part = (name: string, text = words("Hal")) => ({
  group: "The window",
  name,
  version: "1.0.0",
  license: "MIT",
  texts: [text],
});

test("the file is the same each time, whatever the order, and holds each text once", async () => {
  const out = join(root, "NOTICES.txt");
  await writeNotices({ file: out, components: [part("b"), part("a")], problems: [] });
  const first = await readFile(out, "utf8");
  await writeNotices({ file: out, components: [part("a"), part("b"), part("a")], problems: [] });
  expect(await readFile(out, "utf8")).toBe(first);
  expect(first.split("Copyright Hal")).toHaveLength(2);
  expect(first.indexOf("a 1.0.0")).toBeLessThan(first.indexOf("b 1.0.0"));
  expect(first).not.toContain("\r");
});

test("with a problem no file is written, and an old one does not stay", async () => {
  const out = join(root, "NOTICES.txt");
  await put("NOTICES.txt", "from before");
  const writing = writeNotices({ file: out, components: [part("a")], problems: ["x", "y"] });
  await expect(writing).rejects.toThrow(/x\n.*y/);
  expect(existsSync(out)).toBe(false);
});

test("GSAP and Remotion are never to be shipped", async () => {
  const out = join(root, "NOTICES.txt");
  for (const name of ["gsap", "@remotion/player"]) {
    const writing = writeNotices({ file: out, components: [part(name)], problems: [] });
    await expect(writing).rejects.toThrow(/must not be in the installer/);
  }
});

/** Runs the plugin's look at a bundle, in an app with this style sheet as `src/a.css`. */
async function recorded(css: string, more: Record<string, object> = {}, outDir = "dist") {
  await put("apps/desktop/src/a.css", css);
  const plugin = recordBundle() as unknown as {
    configResolved(config: object): void;
    generateBundle: (this: object, options: object, bundle: object) => Promise<void>;
  };
  plugin.configResolved({ root: join(root, "apps/desktop"), build: { outDir } });
  const error = (message: string) => {
    throw new Error(message);
  };
  const modules = { [join(root, "apps/desktop/src/a.css")]: {} };
  await plugin.generateBundle.call({ error }, {}, { a: { type: "chunk", modules }, ...more });
}

test("a style sheet that takes from a package is noticed", async () => {
  await put("apps/desktop/src/b.css", "");
  await put("apps/desktop/src/fonts/own.woff2", "");
  const run = recorded;
  await run('@import "./b.css"; a { src: url("fonts/own.woff2"), url(data:x); }');
  await expect(run('@import "some-package/x.css";')).rejects.toThrow(/some-package/);
  await expect(run('a { src: url("../../node_modules/f/a.woff2") }')).rejects.toThrow(/a\.woff2/);
});

test("a text that the engine's build had to make up does not count as the package's", async () => {
  const entry = { name: "made", version: "1.0.0", license: "Apache-2.0", text: words("Ida") };
  const own = await engineComponents({ ...NONE, list: [entry] });
  expect(own.problems).toEqual([]);

  const list = [{ ...entry, composed: true }];
  const found = await engineComponents({ ...NONE, list });
  expect(found.problems).toEqual([
    "made 1.0.0 comes with no licence text. See scripts/licences/borrowed.json.",
  ]);

  await put("texts/made.txt", words("Jo"));
  const borrowed = [{ for: "made", version: "1.0.0", file: "made.txt", from: "https://x.invalid" }];
  const given = { allowed, borrowed, texts: join(root, "texts"), list };
  const helped = await engineComponents(given);
  expect(helped.problems).toEqual([]);
  expect(helped.components[0]?.texts).toEqual([words("Jo").trim()]);
});

// ---- What lands in the installer ----

const ENGINE = "src-tauri/resources/runtime/node_modules/@motionwright/engine-hyperframes";
const tauri = {
  bundle: {
    resources: { "resources/runtime/": "runtime/", "../../../LICENSE": "LICENSE.txt" },
    windows: { nsis: { installMode: "currentUser" } },
  },
};

/** What `unknownFiles` says of a desktop folder that holds what the app's does, and `more`. */
async function installed(more: Record<string, string> = {}) {
  const files: Record<string, string> = {
    "src-tauri/tauri.conf.json": JSON.stringify(tauri),
    "src/fonts.css": 'a { src: url("/fonts/ibm-plex-sans/latin-400.woff2"); }',
    "public/icons/down.svg": "",
    "public/fonts/ibm-plex-sans/LICENSE.txt": "",
    "public/fonts/ibm-plex-sans/latin-400.woff2": "",
    "src-tauri/resources/runtime/helper.mjs": "",
    "src-tauri/resources/runtime/node.exe": "",
    "src-tauri/resources/runtime/node-LICENSE.txt": "",
    "src-tauri/resources/runtime/fonts/fonts.css":
      '@font-face { src: url("cairo/arabic.woff2"); } @font-face { src: url("figtree/latin.woff2"); }',
    "src-tauri/resources/runtime/fonts/cairo/LICENSE.txt": "",
    "src-tauri/resources/runtime/fonts/cairo/arabic.woff2": "",
    "src-tauri/resources/runtime/fonts/figtree/LICENSE.txt": "",
    "src-tauri/resources/runtime/fonts/figtree/latin.woff2": "",
    [`${ENGINE}/package.json`]: "{}",
    [`${ENGINE}/font-licences.json`]: "[]",
    [`${ENGINE}/lib/index.js`]: "",
    [`${ENGINE}/assets/hyperframes.js`]: "",
    [`${ENGINE}/templates/end-card/index.html`]: "",
    ...more,
  };
  for (const [file, text] of Object.entries(files)) await put(`desktop/${file}`, text);
  const desktop = join(root, "desktop");
  return unknownFiles(desktop, join(desktop, "src-tauri/resources/runtime"));
}

test("what the app really puts into the installer is known", async () => {
  expect(await installed()).toEqual([]);
});

test.each([
  ["a library in the engine's folder", `${ENGINE}/assets/gsap.min.js`],
  ["a library in the window's public folder", "public/lib/thing.js"],
  ["a loose font", "src-tauri/resources/runtime/fonts/loose.woff2"],
  ["an extra font in a known family", "src-tauri/resources/runtime/fonts/figtree/other.woff2"],
  ["an extra font of the window", "public/fonts/ibm-plex-sans/other.woff2"],
  ["a file beside the runtime folder", "src-tauri/resources/thing.dll"],
  ["the engine's own list of licences", `${ENGINE}/licences.json`],
  ["settings for Windows alone", "src-tauri/tauri.windows.conf.json"],
])("%s stops the build", async (_case, file) => {
  expect(await installed({ [file]: "{}" })).toEqual([
    expect.stringContaining(file.split("/").at(-1) as string),
  ]);
});

test("a Tauri setting that adds to the installer stops the build", async () => {
  const bundle = { ...tauri.bundle, windows: { webviewInstallMode: { type: "offlineInstaller" } } };
  const more = { "src-tauri/tauri.conf.json": JSON.stringify({ bundle }) };
  expect(await installed(more)).toEqual([expect.stringContaining("webviewInstallMode")]);
});

test("a licence text that is empty is no licence text", async () => {
  const entry = { name: "hollow", version: "1.0.0", license: "MIT", text: "" };
  const { problems } = await engineComponents({ ...NONE, list: [entry] });
  expect(problems).toEqual([
    "hollow 1.0.0 comes with no licence text. See scripts/licences/borrowed.json.",
  ]);
});

test("a crate copied in by path is not taken for the app's own", () => {
  const made = (name: string, folder: string) => ({
    name,
    version: "1.0.0",
    source: null,
    manifest_path: join(root, folder, "Cargo.toml"),
  });
  const packages = [made("mw-own", "crates/mw-own"), made("copied", "vendor/copied")];
  const tree = "mw-own v1.0.0 (/x)|Apache-2.0\ncopied v1.0.0 (/y)|MIT\n";
  const { crates, problems } = sortCrates(tree, packages, root);
  expect(crates).toEqual([]);
  expect(problems).toEqual([expect.stringContaining("copied 1.0.0")]);
});

const asset = (fileName: string) => ({ [fileName]: { type: "asset", fileName } });

test.each([
  ["a web worker, which is bundled apart", "assets/w-1a2b.js"],
  ["a file taken in by its address", "assets/x-1a2b.wasm"],
])("%s stops the build", async (_case, file) => {
  await expect(recorded("", asset(file))).rejects.toThrow(file);
});

test("the page and its style sheet are the files the app's bundle may have", async () => {
  await recorded("", { ...asset("index.html"), ...asset("assets/index-1a2b.css") });
  // The browser tests' own build has pictures and films, and is not shipped.
  await recorded("", asset("assets/clip-1a2b.mp4"), "node_modules/.e2e");
});

test("a worker put inside the script stops the build", async () => {
  const modules = { [`${join(root, "apps/desktop/src/w.ts")}?worker&inline`]: {} };
  await expect(recorded("", { b: { type: "chunk", modules } })).rejects.toThrow(/worker/);
});

test("a style sheet that the app's own style sheet takes in is read too", async () => {
  await put("apps/desktop/src/deeper/c.css", '@import "evilpkg/x.css";');
  await put("apps/desktop/src/b.css", '@import url("./deeper/c.css");');
  await expect(recorded('@import "./b.css";')).rejects.toThrow(/c\.css takes evilpkg/);
});

test.each([
  ["features", { features: ["extra"] }],
  ["beforeBundleCommand", { beforeBundleCommand: "add-things" }],
])("build.%s in tauri.conf.json stops the build", async (key, build) => {
  const more = { "src-tauri/tauri.conf.json": JSON.stringify({ ...tauri, build }) };
  expect(await installed(more)).toEqual([expect.stringContaining(`build.${key}`)]);
});

test("a starter graphic may have a digit in its name", async () => {
  expect(await installed({ [`${ENGINE}/templates/title-2/index.html`]: "" })).toEqual([]);
});
