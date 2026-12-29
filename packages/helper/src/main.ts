import { Writable } from "node:stream";

// Standard output carries only protocol messages. Keep hold of it for those, and send
// everything else that writes there (console.log and friends) to standard error. The server
// is imported afterwards so that nothing loads before this is done.
const writeToStdout = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

const output = new Writable({
  write(chunk, _encoding, callback) {
    writeToStdout(chunk, callback);
  },
});
process.stdout.on("error", (error) => output.destroy(error));

const { createServer } = await import("./server.ts");
const { engineHandlers } = await import("./engines.ts");
await createServer({ input: process.stdin, output, handlers: engineHandlers() }).closed;

// By now every job has been answered: each has stopped, or has had its time to. Exit once those
// answers have left, without waiting for handlers that are still running.
output.end(() => process.exit(0));
