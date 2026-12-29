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

A graphic is one page, \`src/index.html\`, with any files it needs beside it. Nothing is loaded from the internet.

- Load GSAP with \`<script src="gsap.min.js"></script>\`. It is supplied, and so is HyperFrames.
- Give one element \`data-composition-id\`, \`data-start="0"\`, \`data-duration\` in seconds, \`data-width\` and \`data-height\`. Lay it out in \`vw\` and \`vh\`, as the graphic is drawn at several sizes.
- Build one paused GSAP timeline and store it in \`window.__timelines\` under that id. Everything that moves is on it.
- Leave the background unpainted, so that it is transparent.
- List the settings in \`data-composition-variables\` on \`<html>\`, as JSON. The types are \`string\`, \`number\`, \`color\`, \`boolean\`, \`enum\`, \`font\` and \`image\`. An extra \`group\` may be \`text\`, \`colour\`, \`font\`, \`timing\` or \`other\`.
- Use a setting with \`data-var-text\`, \`data-var-src\`, a CSS variable named after its id, or \`window.__hyperframes.getVariables()\`.
`;
}
