// Says hello, then dies when asked to "crash", after writing to standard error.
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";

createInterface({ input: process.stdin }).on("line", (text) => {
  const { id, method } = JSON.parse(text);
  if (method === "helper/hello") {
    const result = { protocol: 1, helperVersion: "1", nodeVersion: process.version };
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  } else if (method === "crash") {
    for (let n = 1; n <= 30; n++) writeSync(2, `line ${n}\n`);
    writeSync(2, "boom\n");
    process.exit(3);
  }
});
