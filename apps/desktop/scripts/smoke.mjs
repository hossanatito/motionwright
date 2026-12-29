// Starts a built MotionWright and checks what its window shows.
//
//   node scripts/smoke.mjs <program> [--screenshots <folder>] [--devtools-port <port>]
//
// First it hides the helper's script and checks that the app says so. Then it puts the script
// back, presses "Try again" beside that message and checks that the helper runs. Then it starts
// the app again and checks that the helper runs by itself. Last, on Windows, it closes the app and
// starts it at once with another port for the previews: see `startAtOnce`.
//
// It needs no network. Without one, the first download of the video tools fails as well and has a
// "Try again" of its own, but the window still says how the helper is doing.
//
// On Linux it reads the window through tauri-driver. On Windows, give --devtools-port, and it
// reads the window through WebView2's debugging port. The app never opens that port itself; it
// has to be opened from outside, before this runs:
// - in an ordinary terminal, set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS to
//   --remote-debugging-port=<port>;
// - in an administrator's terminal WebView2 ignores that variable, so set the machine policy
//   that .github/workflows/windows-app.yml sets.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { APP_DATA, startApp } from "./started-app.ts";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { screenshots: { type: "string" }, "devtools-port": { type: "string" } },
});
if (positionals.length !== 1) throw new Error("Name the program to test.");
const program = resolve(positionals[0]);
const helper = join(dirname(program), "runtime", "helper.mjs");
const hidden = `${helper}.hidden`;

/** How long the window has to open. The first start on a new machine is slow. */
const OPEN_LIMIT_MS = 120_000;
const LIMIT_MS = 30_000;

/** Tries until `attempt` returns something, or fails with what `describe` says. */
async function until(attempt, describe, limit = LIMIT_MS) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const result = await attempt();
    if (result) return result;
    await sleep(200);
  }
  throw new Error(`${await describe()} (waited ${limit / 1000} seconds)`);
}

// `openWithDriver` and `openWithDevTools` start the app and return the same three things:
// `run(script)`, which runs a function body in the window, `screenshot()` and `close()`.

async function openWithDriver() {
  const url = "http://127.0.0.1:4444";
  const driver = spawn(process.env.TAURI_DRIVER ?? "tauri-driver", [], { stdio: "inherit" });
  let driverError;
  driver.on("error", (error) => {
    driverError = error;
  });
  const call = async (method, path, body, limit = LIMIT_MS) => {
    const response = await fetch(`${url}${path}`, {
      method,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(limit),
    });
    const { value } = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${value?.message ?? response.status}`);
    return value;
  };
  const stopDriver = async () => {
    driver.kill();
    // Logged, not thrown, so that it does not hide what went wrong before it.
    await until(
      () => driverError || driver.exitCode !== null || driver.signalCode !== null,
      () => "tauri-driver did not stop",
    ).catch((error) => {
      console.error(error.message);
      driver.kill("SIGKILL");
    });
  };

  try {
    await until(
      () => {
        if (driverError) throw new Error(`tauri-driver: ${driverError.message}`);
        if (driver.exitCode !== null) throw new Error("tauri-driver stopped");
        return fetch(`${url}/status`).then(
          (response) => response.ok,
          () => false,
        );
      },
      () => "tauri-driver did not answer",
    );
    const { sessionId } = await call(
      "POST",
      "/session",
      { capabilities: { alwaysMatch: { "tauri:options": { application: program } } } },
      OPEN_LIMIT_MS,
    );
    const session = `/session/${sessionId}`;
    const run = (script) => call("POST", `${session}/execute/sync`, { script, args: [] });
    return {
      run,
      async screenshot() {
        // The text can be in the page before it has been drawn. Two frames later it has been.
        await run(`return new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done(null))))`);
        return call("GET", `${session}/screenshot`);
      },
      async close() {
        // If the app has crashed, the first error says more than this one.
        await call("DELETE", session).catch((error) => console.error(error.message));
        await stopDriver();
      },
    };
  } catch (error) {
    await stopDriver();
    throw error;
  }
}

/** Connects to a page. The answer is nothing if it refuses, as a page that is loading can. */
function connect(url) {
  const { promise, resolve } = Promise.withResolvers();
  const socket = new WebSocket(url);
  socket.addEventListener("open", () => resolve(socket));
  socket.addEventListener("close", () => resolve(undefined));
  setTimeout(resolve, 5000).unref();
  return promise;
}

/** With `last`, the app has just been closed, and its browser may still be there. */
async function openWithDevTools(port, last) {
  const pages = () =>
    fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })
      .then((response) => response.json())
      .catch(() => undefined);
  if (!last && (await pages())) throw new Error(`Another program is already using port ${port}.`);

  const app = startApp(program);
  const close = async () => {
    // Its window was closed, and what comes next does not wait for the browser.
    if (app.hasEnded()) return;
    app.stop();
    // Logged, not thrown, so that it does not hide what went wrong before it.
    await until(
      async () => !(await pages()),
      () => "The app did not close",
    ).catch((error) => console.error(error.message));
  };

  try {
    let address;
    const socket = await until(
      async () => {
        app.checkRunning();
        const page = (await pages())?.find(
          ({ type, webSocketDebuggerUrl }) =>
            type === "page" && webSocketDebuggerUrl !== last?.address,
        );
        address = page?.webSocketDebuggerUrl;
        return page && connect(address);
      },
      () => `The app's window could not be reached on port ${port}`,
      OPEN_LIMIT_MS,
    );
    const waiting = new Map();
    socket.addEventListener("message", ({ data }) => {
      const { id, result, error } = JSON.parse(data);
      const answer = waiting.get(id);
      waiting.delete(id);
      if (error) answer?.reject(new Error(error.message));
      else answer?.resolve(result);
    });

    let lastId = 0;
    const send = (method, params) => {
      const id = ++lastId;
      const { promise, resolve, reject } = Promise.withResolvers();
      waiting.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
      const late = setTimeout(() => reject(new Error(`${method} was not answered`)), LIMIT_MS);
      return promise.finally(() => clearTimeout(late));
    };
    return {
      async run(script) {
        const { result, exceptionDetails } = await send("Runtime.evaluate", {
          expression: `(() => { ${script} })()`,
          returnByValue: true,
          awaitPromise: true,
        });
        if (exceptionDetails) {
          throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        }
        return result.value;
      },
      screenshot: async () => (await send("Page.captureScreenshot")).data,
      close,
      words: app.words,
      address,
      /** Closes the window as a user does, and waits for the app to end. */
      async closeWindow() {
        const ended = new Promise((done) => app.process.on("exit", done));
        const { stdout } = spawnSync(
          "powershell",
          ["-NoProfile", "-Command", `(Get-Process -Id ${app.process.pid}).CloseMainWindow()`],
          { encoding: "utf8" },
        );
        if (!stdout.includes("True")) throw new Error("The window could not be asked to close.");
        const late = sleep(LIMIT_MS, "late", { ref: false });
        if ((await Promise.race([ended, late])) === "late") throw new Error("The app did not end.");
      },
    };
  } catch (error) {
    console.error(await app.words());
    report();
    await close();
    throw error;
  }
}

/** On Windows, prints what is running and takes a picture of the desktop. */
function report() {
  if (process.platform !== "win32") return;
  const script = fileURLToPath(new URL("windows/report.ps1", import.meta.url));
  const picture = values.screenshots ? [join(values.screenshots, "desktop-at-failure.png")] : [];
  spawnSync("pwsh", ["-NoProfile", "-File", script, ...picture], {
    stdio: "inherit",
    timeout: 60_000,
  });
}

/** Starts the app, runs `check` with its window, and closes it, unless `check` has done that. */
async function withApp(check, last) {
  const port = values["devtools-port"];
  const app = await (port ? openWithDevTools(port, last) : openWithDriver());
  const text = () => app.run(`return document.body?.innerText ?? ""`);
  try {
    return await check({
      /** Presses a button in the part of the window that `selector` finds. */
      async click(selector, label) {
        const isPressed = await app.run(`
          const button = [...document.querySelectorAll(${JSON.stringify(`${selector} button`)})]
            .find((button) => button.innerText === ${JSON.stringify(label)});
          button?.click();
          return button !== undefined;`);
        if (!isPressed) throw new Error(`There is no "${label}" in ${selector}`);
      },
      waitFor(expected) {
        let seen;
        return until(
          async () => {
            // Reading fails while the page is still loading, so that is tried again too.
            seen = await text().catch((error) => `(It could not be read: ${error.message})`);
            return seen.includes(expected);
          },
          () => `Expected "${expected}", but the window shows:\n${seen}\n`,
        );
      },
      async screenshot(name) {
        if (!values.screenshots) return;
        await mkdir(values.screenshots, { recursive: true });
        const image = Buffer.from(await app.screenshot(), "base64");
        await writeFile(join(values.screenshots, `${name}.png`), image);
      },
      app,
    });
  } catch (error) {
    if (app.words) console.error(await app.words());
    report();
    throw error;
  } finally {
    await app.close();
  }
}

if (!existsSync(helper)) throw new Error(`There is no helper at ${helper}`);

await rename(helper, hidden);
try {
  await withApp(async (app) => {
    await app.waitFor("MotionWright couldn't start its video engine");
    await app.waitFor("A file it needs is missing");
    await app.screenshot("failed");
    await rename(hidden, helper);
    await app.click(".helper-problem", "Try again");
    await app.waitFor("The video engine is running");
  });
} finally {
  if (existsSync(hidden)) await rename(hidden, helper);
}
console.log("The app explains a missing helper and recovers with Try again.");

await withApp(async (app) => {
  await app.waitFor("The video engine is running");
  await app.screenshot("ready");
});
console.log("The app becomes ready.");

/** What the app writes when its window is refused at first. src/window.rs has the same words. */
const REFUSED = "The window could not be opened yet";

/**
 * Starts the app right after it has been closed, with another port for the previews. WebView2
 * refuses the window for as long as the last browser is still there, because the port is one of
 * its arguments. The app has to wait for that and open its window. That the window was really
 * refused is in what the app wrote, so this tries until it was.
 */
async function startAtOnce() {
  const tries = 10;
  for (let count = 1; count <= tries; count += 1) {
    let last;
    await withApp(async ({ app, waitFor }) => {
      await waitFor("The video engine is running");
      // Without this file, the next start takes a new port.
      await rm(join(APP_DATA, "preview-port"));
      await app.closeWindow();
      last = app;
    });
    const wasRefused = await withApp(async ({ app, waitFor }) => {
      await waitFor("The video engine is running");
      return (await app.words()).includes(REFUSED);
    }, last);
    if (wasRefused) return;
    console.log(`The browser had already ended at start ${count}.`);
  }
  throw new Error(`The last browser had ended before each of ${tries} starts: nothing is proved.`);
}

if (process.platform === "win32") {
  await startAtOnce();
  console.log("The app opens its window right after the last one, though it was refused at first.");
}
