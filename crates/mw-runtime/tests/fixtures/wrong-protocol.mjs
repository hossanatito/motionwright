// Speaks a newer protocol, with a hello reply of a different shape.
import { createInterface } from "node:readline";

createInterface({ input: process.stdin }).on("line", (text) => {
  const { id } = JSON.parse(text);
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result: { protocol: 2 } })}\n`);
});
