import { realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

/**
 * The real path of an existing file, or nothing if there is none or it is outside `base`. Real, so
 * that no link leads out of it.
 */
export async function fileInside(base: string, path: string): Promise<string | undefined> {
  try {
    const [folder, file] = [await realpath(base), await realpath(resolve(base, path))];
    return file.startsWith(folder + sep) && (await stat(file)).isFile() ? file : undefined;
  } catch {
    return undefined;
  }
}
