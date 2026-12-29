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

/**
 * How long a cancelled job has to stop before it is answered anyway. The engine interface gives an
 * engine 5 seconds. The app's `STOP_GRACE`, in `crates/mw-runtime`, is a little longer than this.
 */
const CANCEL_LIMIT_MS = 6000;

/** Whether this is an engine's `RenderCancelled` that says that something may still be running. */
function isStillRunning(error: unknown): boolean {
  const { name, stopped } = Object(error);
  return name === "RenderCancelled" && stopped === false;
}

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

    // A cancelled request is answered when its handler has settled, because until then it may
    // still be cleaning up. One that does not settle is not waited for past the limit.
    let limit: NodeJS.Timeout | undefined;
    let gaveUp = false;
    const outOfTime = new Promise<never>((_resolve, reject) => {
      // The signal fires this once, however often the job is cancelled.
      signal.addEventListener("abort", () => {
        limit = setTimeout(() => {
          gaveUp = true;
          reject(signal.reason);
        }, CANCEL_LIMIT_MS);
      });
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
      const handled = (async () => handler(params, job))();
      const result = await Promise.race([handled, outOfTime]);
      signal.throwIfAborted();
      // JSON has no `undefined`, and a reply must carry a result.
      send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch (error) {
      if (gaveUp || (signal.aborted && isStillRunning(error)))
        sendError(id, ErrorCode.notStopped, "gave up waiting");
      else if (signal.aborted) sendError(id, ErrorCode.cancelled, "cancelled");
      else sendError(id, ErrorCode.failed, error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(limit);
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
    // Resolves once every running job has been cancelled and its answer written, which waits for
    // the jobs to stop as a cancel does.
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
