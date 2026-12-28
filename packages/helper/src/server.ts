import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import pkg from "../package.json" with { type: "json" };
import {
  type CancelParams,
  ErrorCode,
  type HelloResult,
  type Outgoing,
  PROTOCOL_VERSION,
  type RequestId,
} from "./protocol.ts";

export type Handler = (
  params: unknown,
  job: { signal: AbortSignal; progress(done: number, total: number, message?: string): void },
) => Promise<unknown>;

const hello: Handler = async (): Promise<HelloResult> => ({
  protocol: PROTOCOL_VERSION,
  helperVersion: pkg.version,
  nodeVersion: process.version,
});

/** Answers requests read from `input`. `helper/hello` is always answered. */
export function createServer(options: {
  input: Readable;
  output: Writable;
  handlers: Record<string, Handler>;
}): { closed: Promise<void> } {
  const { input, output } = options;
  const handlers: Record<string, Handler> = { ...options.handlers, "helper/hello": hello };
  const running = new Map<RequestId, AbortController>();
  const unanswered = new Set<Promise<void>>();

  const send = (message: Outgoing) => {
    output.write(`${JSON.stringify(message)}\n`);
  };
  const sendError = (id: RequestId | null, code: number, message: string) => {
    send({ jsonrpc: "2.0", id, error: { code, message } });
  };

  async function run(id: RequestId, handler: Handler, params: unknown) {
    const controller = new AbortController();
    const { signal } = controller;
    running.set(id, controller);

    // A cancelled request is answered at once, whether or not its handler stops.
    const cancelled = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });
    let answered = false;
    const job = {
      signal,
      progress(done: number, total: number, message?: string) {
        if (answered || signal.aborted) return;
        send({
          jsonrpc: "2.0",
          method: "job/progress",
          params: { requestId: id, done, total, message },
        });
      },
    };

    try {
      const result = await Promise.race([handler(params, job), cancelled]);
      // JSON has no `undefined`, and a reply must carry a result.
      send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      if (signal.aborted) sendError(id, ErrorCode.cancelled, "cancelled");
      else sendError(id, ErrorCode.failed, error instanceof Error ? error.message : String(error));
    } finally {
      answered = true;
      running.delete(id);
    }
  }

  function receive(line: string) {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      sendError(null, ErrorCode.unreadable, "unreadable message");
      return;
    }
    const { id, method, params } = (message ?? {}) as Record<string, unknown>;
    const hasId = typeof id === "number" || typeof id === "string";
    if (typeof method !== "string") {
      sendError(hasId ? id : null, ErrorCode.invalidRequest, "not a request");
      return;
    }
    if (!hasId) {
      // A notification: it is never answered.
      if (method === "job/cancel") {
        running.get((params as CancelParams | undefined)?.requestId ?? "")?.abort();
      }
      return;
    }
    const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
    if (!handler) {
      sendError(id, ErrorCode.unknownMethod, `unknown method: ${method}`);
      return;
    }
    const answer = run(id, handler, params);
    unanswered.add(answer);
    void answer.finally(() => unanswered.delete(answer));
  }

  // Lines end at "\n" only. `node:readline` would also split at U+2028, which JSON allows
  // inside a string.
  const decoder = new StringDecoder("utf8");
  let partial = "";
  input.on("data", (chunk: Buffer | string) => {
    const lines = (partial + (typeof chunk === "string" ? chunk : decoder.write(chunk))).split(
      "\n",
    );
    partial = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() !== "") receive(line);
    }
  });

  const closed = new Promise<void>((resolve) => {
    // Resolves once every running job has been cancelled and its answer written.
    const close = () => {
      for (const controller of running.values()) controller.abort();
      void Promise.allSettled(unanswered).then(() => resolve());
    };
    input.once("end", close);
    input.once("error", close);
    // The app has gone away and cannot be answered.
    output.on("error", close);
  });

  return { closed };
}
