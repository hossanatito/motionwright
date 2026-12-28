import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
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

  it("answers a cancelled request once, even if its handler carries on", async () => {
    let finish = () => {};
    const t = start({
      echo,
      stubborn: async (_params, job) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        job.progress(1, 1);
        return "too late";
      },
    });
    t.send(request(1, "stubborn"));
    t.send({ jsonrpc: "2.0", method: "job/cancel", params: { requestId: 1 } });
    await t.replies(1);
    finish();
    t.send(request(2, "echo", "next"));
    expect(await t.replies(2)).toMatchObject([
      { id: 1, error: { code: -32001 } },
      { id: 2, result: "next" },
    ]);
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
