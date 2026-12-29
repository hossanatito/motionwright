// A well-behaved stand-in helper. It is one file so that tests can copy it elsewhere.
import { spawn } from "node:child_process";
import { closeSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";

// With PORT set it holds a connection open, so a test can see when the process ends.
// The connection also keeps it running after standard input closes.
if (process.env.PORT) connect(Number(process.env.PORT), "127.0.0.1").on("error", () => {});

// With CHILD_PORT set it starts a program that stays and holds a connection open too, as an
// engine starts Chrome.
if (process.env.CHILD_PORT) {
  const stay = `require("node:net").connect(${process.env.CHILD_PORT}, "127.0.0.1")
    .on("error", () => {}).on("close", () => process.exit()); setInterval(() => {}, 1000);`;
  spawn(process.execPath, ["-e", stay], { stdio: "ignore" });
}

const line = (message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
const send = (message) => process.stdout.write(line(message));
const cancelled = [];
let held;
let working;
let stopped = false;
let pings = 0;

const input = createInterface({ input: process.stdin });
input.on("close", () => {
  if (!process.env.MARK) return;
  // With CLEANUP_MS set it takes that long to leave, as a helper with a job to clean up does.
  setTimeout(
    () => writeFileSync(process.env.MARK, "input closed"),
    Number(process.env.CLEANUP_MS ?? 0),
  );
});
input.on("line", (text) => {
  const { id, method, params } = JSON.parse(text);
  if (method === "helper/hello") {
    send({ id, result: { protocol: 1, helperVersion: "9.8.7", nodeVersion: process.version } });
  } else if (method === "job/cancel") {
    cancelled.push(params.requestId);
    // "work" takes a moment to stop, and only then answers.
    if (params.requestId === working) {
      setTimeout(() => {
        stopped = true;
        send({ id: working, error: { code: -32001, message: "cancelled" } });
      }, 300);
    }
  } else if (method === "cancelled-so-far") {
    send({ id, result: cancelled });
  } else if (method === "echo") {
    send({ id, result: params });
  } else if (method === "env") {
    send({ id, result: process.env[params] ?? null });
  } else if (method === "pair") {
    // Holds the first of two requests and answers the second one first.
    if (held === undefined) held = { id, result: params };
    else {
      send({ id, result: params });
      send(held);
    }
  } else if (method === "close-output") {
    // Stays running, but can no longer answer.
    closeSync(1);
    setInterval(() => {}, 1000);
  } else if (method === "helper/ping") {
    pings++;
    send({ id, result: null });
  } else if (method === "pings-so-far") {
    send({ id, result: pings });
  } else if (method === "get-stuck") {
    // Never comes back, as a loop without an end does not.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  } else if (method === "log") {
    process.stderr.write(`${params}\n`);
    send({ id, result: null });
  } else if (method === "leave") {
    process.exit(1);
  } else if (method === "noisy") {
    process.stdout.write("a stray line\n\n[1,2]\n");
    process.stdout.write(Buffer.from([0xff, 0xfe, 0x0a]));
    send({ method: "job/progress", params: { requestId: id, done: 1, total: 2 } });
    send({ id: 999999, result: "nobody asked" });
    send({ id, result: "heard" });
  } else if (method === "count") {
    for (let done = 1; done <= params; done++) {
      send({ method: "job/progress", params: { requestId: id, done, total: params } });
    }
    send({ id, result: "counted" });
  } else if (method === "work") {
    working = id;
    const message = "drawing";
    send({ method: "job/progress", params: { requestId: id, done: 1, total: 9, message } });
  } else if (method === "has-stopped") {
    send({ id, result: stopped });
  } else if (method === "refuse") {
    send({ id, error: { code: -32601, message: "unknown method: refuse" } });
  } else if (method === "give-up") {
    send({ id, error: { code: -32001, message: "cancelled" } });
  } else if (method === "never-stops") {
    send({ id, error: { code: -32002, message: "cancelled, but still running" } });
  }
  // Anything else is never answered.
});
