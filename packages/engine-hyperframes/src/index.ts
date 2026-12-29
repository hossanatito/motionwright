import type { Engine } from "@motionwright/engine-api";
import { create, TEMPLATES } from "./create.ts";
import { describe } from "./describe.ts";
import { preparePreview } from "./preview.ts";
import { render, still } from "./render.ts";

export const hyperframes: Engine = {
  manifest: {
    id: "hyperframes",
    name: "HyperFrames",
    version: "0.1.0",
    engineVersion: "0.10.80",
    apiVersion: 1,
    license: "Apache-2.0",
    templates: TEMPLATES,
  },
  create: (_ctx, request) => create(request),
  describe,
  preparePreview,
  render,
  still,
  guide,
};

/** Short until graphics are written by AI, in Phase 2. */
async function guide(): Promise<string> {
  return `# Writing a graphic for HyperFrames

A graphic is one page, \`src/index.html\`, with any files it needs beside it. Nothing is loaded from the internet, and links to other places on the disk are refused. HyperFrames itself is supplied.

- Give one element \`data-composition-id\`, \`data-start="0"\`, \`data-duration\` in seconds, \`data-width\` and \`data-height\`. Lay it out in \`vw\` and \`vh\`, as the graphic is drawn at several sizes.
- Leave the background unpainted, so that it is transparent.
- List the settings in \`data-composition-variables\` on \`<html>\`, as JSON. The types are \`string\`, \`number\`, \`color\`, \`boolean\`, \`enum\`, \`font\` and \`image\`. An extra \`group\` may be \`text\`, \`colour\`, \`font\`, \`timing\` or \`other\`.
- Use a setting with \`data-var-text\`, \`data-var-src\`, a CSS variable named after its id, or \`window.__hyperframes.getVariables()\`.

## Moving things

Every frame is drawn by itself and in any order, so what a frame shows may depend only on its time. Use one of these:

- **A CSS animation.** Fill it both ways: \`#title { animation: rise 0.5s ease-out 0.2s both }\` with \`@keyframes rise { from { transform: translateY(10vh); opacity: 0 } }\`.
- **The browser's own animations**, started while the page loads: \`title.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: 200, fill: "both" })\`.
- **A drawing made from the clock**, as on a canvas: a \`requestAnimationFrame\` loop that works everything out from \`performance.now()\`, which is the frame's own time in milliseconds. \`Math.random()\` gives a frame the same numbers each time.

Do not use CSS transitions, \`setTimeout\` or \`setInterval\` to move things, or add to a value on every frame: they depend on what was shown before. GSAP is not supplied, as its licence does not allow it.
`;
}
