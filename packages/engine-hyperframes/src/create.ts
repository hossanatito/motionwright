import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CreateRequest, EngineContext, EngineTemplate } from "@motionwright/engine-api";
import { inPlainWords, PlainError } from "./problems.ts";

/** What people can start a graphic from, in the order they are shown. */
export const TEMPLATES: EngineTemplate[] = [
  { id: "opening-title", name: "Opening title", seconds: 4 },
  { id: "name-label", name: "Name label", seconds: 4 },
  { id: "call-out", name: "Call-out", seconds: 3 },
  { id: "end-card", name: "End card", seconds: 4 },
];

/** The graphic that the engine tests work on. It is never listed. */
const TEST_TEMPLATE = "engine-test";

/** Writes a new graphic's source: the template's page, with the length filled in. */
export async function create(ctx: EngineContext, request: CreateRequest): Promise<void> {
  const { folder, length, frameRate, template = TEMPLATES[0]?.id ?? TEST_TEMPLATE } = request;
  if (template !== TEST_TEMPLATE && !TEMPLATES.some(({ id }) => id === template)) {
    throw new PlainError(`There is no template "${template}"`);
  }
  const source = new URL(`../templates/${template}/index.html`, import.meta.url);
  const seconds = (length * frameRate.den) / frameRate.num;
  try {
    const page = await readFile(source, "utf8");
    await mkdir(join(folder, "src"), { recursive: true });
    const file = join(folder, "src", "index.html");
    await writeFile(file, page.replaceAll("__SECONDS__", `${seconds}`));
  } catch (error) {
    throw inPlainWords(ctx, error, "The graphic could not be made. The log says more.");
  }
}
