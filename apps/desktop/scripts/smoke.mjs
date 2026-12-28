// Starts a built MotionWright through tauri-driver and checks what its window shows.
//
//   node scripts/smoke.mjs <program> [--native-driver <path>] [--screenshots <folder>]
//
// First it hides the helper's script and checks that the app says so. Then it puts the script
// back, presses "Try again" and checks that the app becomes ready. Last, it starts the app
// again and checks that it becomes ready by itself.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { "native-driver": { type: "string" }, screenshots: { type: "string" } },
});
if (positionals.length !== 1) throw new Error("Name the program to test.");
const program = resolve(positionals[0]);
const helper = join(dirname(program), "runtime", "helper.mjs");
const hidden = `${helper}.hidden`;

const DRIVER = "http://127.0.0.1:4444";
const LIMIT_MS = 30_000;

/** Calls the driver. The answer is `value` in the WebDriver standard. */
async function call(method, path, body) {
  const response = await fetch(`${DRIVER}${path}`, {
    method,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(LIMIT_MS),
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${value?.message ?? response.status}`);
  return value;
}

/** Tries until `attempt` returns something, or fails with what `describe` says. */
async function until(attempt, describe) {
  const end = Date.now() + LIMIT_MS;
  while (Date.now() < end) {
    const result = await attempt();
    if (result) return result;
    await sleep(200);
  }
  throw new Error(`${await describe()} (waited ${LIMIT_MS / 1000} seconds)`);
}

/** Starts the app, runs `check` with its window, and closes it. */
async function withApp(check) {
  const { sessionId } = await call("POST", "/session", {
    capabilities: { alwaysMatch: { "tauri:options": { application: program } } },
  });
  const session = `/session/${sessionId}`;
  const run = (script) => call("POST", `${session}/execute/sync`, { script, args: [] });
  const text = () => run("return document.body.innerText");
  try {
    await check({
      click: (label) =>
        run(`[...document.querySelectorAll("button")]
          .find((button) => button.innerText === ${JSON.stringify(label)}).click()`),
      waitFor: (expected) =>
        until(
          async () => (await text()).includes(expected),
          async () => `Expected "${expected}", but the window shows:\n${await text()}\n`,
        ),
      async screenshot(name) {
        if (!values.screenshots) return;
        // The text can be in the page before it has been drawn. Two frames later it has been.
        await call("POST", `${session}/execute/async`, {
          script: `const done = arguments[0];
            requestAnimationFrame(() => requestAnimationFrame(() => done()));`,
          args: [],
        });
        await mkdir(values.screenshots, { recursive: true });
        const image = Buffer.from(await call("GET", `${session}/screenshot`), "base64");
        await writeFile(join(values.screenshots, `${name}.png`), image);
      },
    });
  } finally {
    // If the app has crashed, the first error says more than this one.
    await call("DELETE", session).catch((error) => console.error(error.message));
  }
}

if (!existsSync(helper)) throw new Error(`There is no helper at ${helper}`);

const nativeDriver = values["native-driver"];
const driver = spawn(
  process.env.TAURI_DRIVER ?? "tauri-driver",
  nativeDriver ? ["--native-driver", nativeDriver] : [],
  { stdio: "inherit" },
);
const driverStopped = new Promise((_resolve, reject) => {
  driver.on("error", (error) => reject(new Error(`tauri-driver: ${error.message}`)));
  driver.on("exit", (code) => reject(new Error(`tauri-driver stopped with code ${code}`)));
});

async function smoke() {
  await until(
    () =>
      fetch(`${DRIVER}/status`).then(
        (response) => response.ok,
        () => false,
      ),
    () => "tauri-driver did not answer",
  );

  await rename(helper, hidden);
  try {
    await withApp(async (app) => {
      await app.waitFor("MotionWright couldn't start its video engine");
      await app.waitFor("A file it needs is missing");
      await app.screenshot("failed");
      await rename(hidden, helper);
      await app.click("Try again");
      await app.waitFor("MotionWright is ready");
    });
  } finally {
    if (existsSync(hidden)) await rename(hidden, helper);
  }
  console.log("The app explains a missing helper and recovers with Try again.");

  await withApp(async (app) => {
    await app.waitFor("MotionWright is ready");
    await app.screenshot("ready");
  });
  console.log("The app becomes ready.");
}

try {
  await Promise.race([smoke(), driverStopped]);
} finally {
  driverStopped.catch(() => {});
  driver.kill();
}
