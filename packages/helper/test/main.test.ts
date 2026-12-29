import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const hello = '{"jsonrpc":"2.0","id":1,"method":"helper/hello","params":{"protocol":1}}\n';

/** Builds the helper, sends it one message and closes its input. */
function runHelper(nodeOptions: string[] = [], input = hello) {
  execFileSync(process.execPath, [file("../build.mjs")]);
  return spawnSync(process.execPath, [...nodeOptions, file("../dist/helper.mjs")], {
    input,
    encoding: "utf8",
    timeout: 30_000,
  });
}

it("builds into one file that answers hello and exits when its input closes", () => {
  const run = runHelper();
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout)).toMatchObject({ id: 1, result: { protocol: 1 } });
}, 60_000);

it("sends console.log to standard error, not to the app", () => {
  // Loaded ahead of the helper, this logs after the helper has set itself up.
  const logAtExit = 'process.on("exit", () => console.log("stray log"));';
  const run = runHelper(["--import", `data:text/javascript,${encodeURIComponent(logAtExit)}`]);
  expect(run.status).toBe(0);
  expect(run.stderr).toContain("stray log");
  expect(run.stdout).not.toContain("stray log");
}, 60_000);

it("has the engines, and loads them without a word on standard output", () => {
  const run = runHelper([], '{"jsonrpc":"2.0","id":1,"method":"engine/list"}\n');
  expect(JSON.parse(run.stdout)).toMatchObject({ id: 1, result: [{ id: "hyperframes" }] });
}, 60_000);
