import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CreateRequest, EngineTemplate } from "@motionwright/engine-api";

/** What people can start a graphic from, in the order they are shown. */
export const TEMPLATES: EngineTemplate[] = [];

/** The graphic that the engine tests work on. It is never listed. */
const TEST_TEMPLATE = "engine-test";

/** Writes a new graphic's source: the template's page, with the length filled in. */
export async function create(request: CreateRequest): Promise<void> {
  const { folder, length, frameRate, template = TEMPLATES[0]?.id ?? TEST_TEMPLATE } = request;
  if (template !== TEST_TEMPLATE && !TEMPLATES.some(({ id }) => id === template)) {
    throw new Error(`There is no template "${template}"`);
  }
  const page = await readFile(
    new URL(`../templates/${template}/index.html`, import.meta.url),
    "utf8",
  );
  const seconds = (length * frameRate.den) / frameRate.num;
  await mkdir(join(folder, "src"), { recursive: true });
  await writeFile(join(folder, "src", "index.html"), page.replaceAll("__SECONDS__", `${seconds}`));
}
