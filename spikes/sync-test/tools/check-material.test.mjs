import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { WITH_ALPHA, markerProblems } from "./check-material.mjs";
import { ROOT, ffmpeg } from "./lib.mjs";
import { makeFootage } from "./make-footage.mjs";

let folder;

before(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), "sync-test-"));
});

after(() => rm(folder, { recursive: true, force: true }));

const runCheck = (root, ...args) =>
  spawnSync(process.execPath, [path.join(root, "tools", "check-material.mjs"), ...args], { encoding: "utf8", windowsHide: true });

test("the check still runs when started through a linked folder", async () => {
  const link = path.join(folder, "linked");
  await symlink(ROOT, link, "junction");
  const result = runCheck(link, path.join(folder, "nothing-here"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not be read/);
});

test("material of another length than asked for is refused", async () => {
  await writeFile(path.join(folder, "manifest.json"), JSON.stringify({ seconds: 4, frames: 120, sampleFrames: [0, 45] }));
  const result = runCheck(ROOT, folder, "--seconds", "60");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /it is 4 seconds long, not 60/);
});

test("a marker on a see-through strip is refused, even when it can be read", async () => {
  const footage = await makeFootage({ seconds: 1, out: folder });
  const withAlpha = async (alpha) => {
    const file = path.join(folder, `alpha-${alpha}.webm`);
    await ffmpeg([
      ...["-i", footage, "-vf", `format=yuva420p,lut=a=${alpha}`, "-c:v", "libvpx-vp9", "-auto-alt-ref", "0"],
      ...["-deadline", "realtime", "-cpu-used", "8", "-crf", "20", "-b:v", "0", file],
    ]);
    return markerProblems("test", file, ["footage"], 30, WITH_ALPHA);
  };
  assert.deepEqual(await withAlpha(255), []);
  assert.match((await withAlpha(128)).join(), /strip is see-through on 30 frames/);
});
