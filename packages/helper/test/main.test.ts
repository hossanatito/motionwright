import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

it("builds into one file that answers hello and exits when its input closes", () => {
  execFileSync(process.execPath, [file("../build.mjs")]);
  const run = spawnSync(process.execPath, [file("../dist/helper.mjs")], {
    input: '{"jsonrpc":"2.0","id":1,"method":"helper/hello","params":{"protocol":1}}\n',
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout)).toMatchObject({ id: 1, result: { protocol: 1 } });
}, 60_000);
