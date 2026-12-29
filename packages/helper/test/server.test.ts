import { PassThrough } from "node:stream";
import { RenderCancelled } from "@motionwright/engine-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Handler } from "../src/server.ts";

type Message = Record<string, unknown>;

function start(handlers: Record<string, Handler> = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received: Message[] = [];
  let buffered = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) received.push(JSON.parse(line) as Message);
  });
  const server = createServer({ input, output, handlers });
  return {
    input,
    server,
    received,
    send(message: object) {
      input.write(`${JSON.stringify(message)}\n`);
    },
    async replies(count: number): Promise<Message[]> {
      await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(count));
      return received;
    },
  };
}

const request = (id: number, method: string, params?: unknown) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

const echo: Handler = async (params) => params;

const untilAborted: Handler = (_params, job) =>
  new Promise((_resolve, reject) => {
    job.signal.addEventListener("abort", () => reject(new Error("aborted")));
  });

describe("helper server", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("answers hello with the protocol and versions", async () => {
    const t = start();
    t.send(request(1, "helper/hello", { protocol: 1 }));
    expect(await t.replies(1)).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        result: { protocol: 1, helperVersion: "0.1.0", nodeVersion: process.version },
      },
    ]);
  });

  it("answers two requests that arrive in one chunk", async () => {
    const t = start({ echo });
    t.input.write(
      `${JSON.stringify(request(1, "echo", "a"))}\n${JSON.stringify(request(2, "echo", "b"))}\n`,
    );
    expect(await t.replies(2)).toMatchObject([
      { id: 1, result: "a" },
      { id: 2, result: "b" },
    ]);
  });

  it("reads a message split across chunks, even inside a character", async () => {
    const t = start({ echo });
    const bytes = Buffer.from(`${JSON.stringify(request(1, "echo", "Zoë 🎬 \u2028 end"))}\r\n`);
    const insideE = bytes.indexOf(Buffer.from("ë")) + 1;
    const insideEmoji = bytes.indexOf(Buffer.from("🎬")) + 2;
    t.input.write(bytes.subarray(0, insideE));
    t.input.write(bytes.subarray(insideE, insideEmoji));
    t.input.write(bytes.subarray(insideEmoji));
    expect(await t.replies(1)).toMatchObject([{ id: 1, result: "Zoë 🎬 \u2028 end" }]);
  });

  it("answers null when a handler returns nothing", async () => {
    const t = start({ nothing: async () => undefined });
    t.send(request(1, "nothing"));
    expect(await t.replies(1)).toEqual([{ jsonrpc: "2.0", id: 1, result: null }]);
  });

  it("answers -32601 for an unknown method", async () => {
    const t = start();
    t.send(request(1, "no/such"));
    t.send(request(2, "toString"));
    expect(await t.replies(2)).toMatchObject([
      { id: 1, error: { code: -32601 } },
      { id: 2, error: { code: -32601 } },
    ]);
  });

  it("answers -32700 for an unreadable line and carries on", async () => {
    const t = start({ echo });
    t.input.write("this is not JSON\n");
    t.send(request(2, "echo", "still here"));
    expect(await t.replies(2)).toMatchObject([
      { id: null, error: { code: -32700 } },
      { id: 2, result: "still here" },
    ]);
  });

  it("answers -32600 for JSON that is not a message and carries on", async () => {
    const t = start({ echo });
    t.input.write("null\n");
    t.send(request(2, "echo", "ok"));
    expect(await t.replies(2)).toMatchObject([
      { id: null, error: { code: -32600 } },
      { id: 2, result: "ok" },
    ]);
  });

  it("answers -32600 with the message's own id when it has one", async () => {
    const t = start();
    t.send({ jsonrpc: "2.0", id: 5 });
    t.send({ jsonrpc: "2.0", id: "six", method: 7 });
    t.send({ jsonrpc: "2.0", id: {} });
    expect(await t.replies(3)).toMatchObject([
      { id: 5, error: { code: -32600 } },
      { id: "six", error: { code: -32600 } },
      { id: null, error: { code: -32600 } },
    ]);
  });

  it("aborts the signal on cancel and answers -32001", async () => {
    let signal: AbortSignal | undefined;
    const t = start({
      wait: (params, job) => {
        signal = job.signal;
        return untilAborted(params, job);
      },
    });
    t.send(request(1, "wait"));
    t.send({ jsonrpc: "2.0", method: "job/cancel", params: { requestId: 1 } });
    expect(await t.replies(1)).toEqual([
      { jsonrpc: "2.0", id: 1, error: { code: -32001, message: "cancelled" } },
    ]);
    expect(signal?.aborted).toBe(true);
  });

  const cancel = (id: number) => ({
    jsonrpc: "2.0",
    method: "job/cancel",
    params: { requestId: id },
  });
  const cancelledReply = (id: number) => ({
    jsonrpc: "2.0",
    id,
    error: { code: -32001, message: "cancelled" },
  });
  const gaveUpReply = (id: number) => ({
    jsonrpc: "2.0",
    id,
    error: { code: -32002, message: "gave up waiting" },
  });

  /** A handler that does not stop when told to: the test says when it is over. */
  function stubbornHandler() {
    const running = { finish: (_result: string) => {}, job: undefined as Job | undefined };
    const handler: Handler = (_params, job) =>
      new Promise((resolve) => {
        running.finish = resolve;
        running.job = job;
      });
    return { running, handler };
  }
  type Job = Parameters<Handler>[1];

  /** Lets what has been written arrive, without moving the clock. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it("answers a cancelled request only once its handler has settled", async () => {
    vi.useFakeTimers();
    const { running, handler } = stubbornHandler();
    const t = start({ echo, stubborn: handler });
    t.send(request(1, "stubborn"));
    t.send(cancel(1));
    await vi.advanceTimersByTimeAsync(5999);
    expect(t.received).toEqual([]);
    running.job?.progress(1, 1);
    running.finish("too late");
    await settle();
    expect(t.received).toEqual([cancelledReply(1)]);
    // Nothing is left waiting that would keep the helper running.
    expect(vi.getTimerCount()).toBe(0);
    t.send(request(2, "echo", "next"));
    await settle();
    expect(t.received).toMatchObject([{ id: 1 }, { id: 2, result: "next" }]);
  });

  it("answers -32002 after 6 seconds if a cancelled handler does not settle", async () => {
    vi.useFakeTimers();
    const { running, handler } = stubbornHandler();
    const t = start({ echo, stubborn: handler });
    t.send(request(1, "stubborn"));
    t.send(cancel(1));
    // A second cancel does nothing, and does not start the wait again.
    await vi.advanceTimersByTimeAsync(3000);
    t.send(cancel(1));
    await vi.advanceTimersByTimeAsync(2999);
    expect(t.received).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.received).toEqual([gaveUpReply(1)]);
    running.finish("too late");
    t.send(cancel(1));
    t.send(request(2, "echo", "next"));
    await settle();
    expect(t.received).toMatchObject([{ id: 1 }, { id: 2, result: "next" }]);
  });

  it("answers -32002 at once when a cancelled handler says that something still runs", async () => {
    const t = start({
      left: (_params, job) =>
        new Promise((_resolve, reject) => {
          job.signal.addEventListener("abort", () =>
            // As it comes from an engine with its own copy of the class.
            reject(Object.assign(new Error(), { name: "RenderCancelled", stopped: false })),
          );
        }),
      ended: (_params, job) =>
        new Promise((_resolve, reject) => {
          job.signal.addEventListener("abort", () => reject(new RenderCancelled()));
        }),
    });
    t.send(request(1, "left"));
    t.send(request(2, "ended"));
    t.send(cancel(1));
    t.send(cancel(2));
    const replies = [...(await t.replies(2))].sort((a, b) => Number(a.id) - Number(b.id));
    expect(replies).toMatchObject([
      { id: 1, error: { code: -32002 } },
      { id: 2, error: { code: -32001 } },
    ]);
  });

  it("waits for cancelled jobs to settle before closed resolves", async () => {
    vi.useFakeTimers();
    const { running, handler } = stubbornHandler();
    const t = start({ stubborn: handler });
    let closed = false;
    void t.server.closed.then(() => {
      closed = true;
    });
    t.send(request(1, "stubborn"));
    t.input.end();
    await vi.advanceTimersByTimeAsync(5000);
    expect(running.job?.signal.aborted).toBe(true);
    expect(closed).toBe(false);
    running.finish("cleaned up");
    await settle();
    expect(closed).toBe(true);
    expect(t.received).toEqual([cancelledReply(1)]);
  });

  it("gives up on jobs that have not settled 6 seconds after input closes", async () => {
    vi.useFakeTimers();
    const t = start({ stubborn: stubbornHandler().handler });
    let closed = false;
    void t.server.closed.then(() => {
      closed = true;
    });
    t.send(request(1, "stubborn"));
    t.input.end();
    await vi.advanceTimersByTimeAsync(5999);
    expect(closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed).toBe(true);
    expect(t.received).toEqual([gaveUpReply(1)]);
  });

  it("is closed at once when no job is running", async () => {
    vi.useFakeTimers();
    const t = start();
    let closed = false;
    void t.server.closed.then(() => {
      closed = true;
    });
    t.input.end();
    await settle();
    expect(closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends progress for a running job", async () => {
    const t = start({
      count: async (_params, job) => {
        job.progress(1, 2);
        job.progress(2, 2, "done");
        return true;
      },
    });
    t.send(request(7, "count"));
    expect(await t.replies(3)).toEqual([
      { jsonrpc: "2.0", method: "job/progress", params: { requestId: 7, done: 1, total: 2 } },
      {
        jsonrpc: "2.0",
        method: "job/progress",
        params: { requestId: 7, done: 2, total: 2, message: "done" },
      },
      { jsonrpc: "2.0", id: 7, result: true },
    ]);
  });

  it("answers with an error when a handler throws, and keeps running", async () => {
    const t = start({
      echo,
      boom: () => {
        throw new Error("it broke");
      },
      unsendable: async () => 1n,
    });
    t.send(request(1, "boom"));
    t.send(request(2, "unsendable"));
    t.send(request(3, "echo", "ok"));
    await t.replies(3);
    const byId = [...t.received].sort((a, b) => Number(a.id) - Number(b.id));
    expect(byId).toMatchObject([
      { id: 1, error: { code: -32603, message: "it broke" } },
      { id: 2, error: { code: -32603 } },
      { id: 3, result: "ok" },
    ]);
  });

  it("has answered every running job by the time closed resolves", async () => {
    const t = start({ wait: untilAborted });
    t.send(request(1, "wait"));
    t.send(request(2, "wait"));
    t.input.end();
    await t.server.closed;
    expect(t.received).toMatchObject([
      { id: 1, error: { code: -32001 } },
      { id: 2, error: { code: -32001 } },
    ]);
  });

  it("resolves closed and aborts running jobs when input closes", async () => {
    let signal: AbortSignal | undefined;
    const t = start({
      wait: (params, job) => {
        signal = job.signal;
        return untilAborted(params, job);
      },
    });
    t.send(request(1, "wait"));
    await vi.waitFor(() => expect(signal).toBeDefined());
    t.input.end();
    await t.server.closed;
    expect(signal?.aborted).toBe(true);
  });
});
