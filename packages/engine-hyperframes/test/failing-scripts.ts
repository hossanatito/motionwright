// Graphics with a script in a file of its own, for scripts.test.ts and hunt.ts.

/** What is in the file, and what a description of the graphic says of it. Each fails on line 3. */
export const FAILING_SCRIPTS = [
  ["at once", "\n\nnothing.here();", "ReferenceError: nothing is not defined"],
  ["in a promise", "\n\nPromise.reject(new Error('no data'));", "Error: no data"],
  [
    "later, as it waits for something",
    "\n(async () => { await 1;\n null.x })();",
    "TypeError: Cannot read properties of null (reading 'x')",
  ],
  ["because it cannot be read", "\n\nlet x = ;", "SyntaxError: Unexpected token ';'"],
] as const;

export const SCRIPT_FILE = "part one.js";

/** How the page comes by the file: from a tag of its own, or from one that a script adds. */
export const WAYS = [
  ["tag", '<script src="part%20one.js"></script>'],
  [
    "added",
    `<script>
           const more = document.createElement("script");
           more.src = "part%20one.js";
           document.head.append(more);
         </script>`,
  ],
] as const;

/** The page of a graphic that is a second long. */
export function pageWith({ head = "", body = "" }: { head?: string; body?: string }): string {
  const stage = `data-composition-id="g" data-start="0" data-duration="1" data-width="1920" data-height="1080"`;
  return `<!doctype html>
<html><head>${head}</head><body><div ${stage}><div id="a">Hello</div>
${body}</div></body></html>`;
}
