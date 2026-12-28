import type { Setting } from "./types.js";

/**
 * What is wrong with an engine's settings, by the rules of `docs/agreements/project-format.md`.
 * `validate_graphic` in the `mw-project` crate refuses a graphic.json that breaks them.
 */
export function settingProblems(settings: Setting[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const setting of settings) {
    const add = (problem: string) => problems.push(`Setting "${setting.id}": ${problem}`);
    if (!isPlainName(setting.id)) add("this is not an id the project format allows");
    if (seen.has(setting.id)) add("this id is used more than once");
    seen.add(setting.id);
    if (typeof setting.label !== "string" || !setting.label.trim()) add("it has no label");
    if (!GROUPS.has(setting.group)) add(`there is no group "${setting.group}"`);
    const problem = definitionProblem(setting);
    if (problem) add(problem);
  }
  return problems;
}

const GROUPS = new Set<string>(["text", "colour", "font", "timing", "other"]);

/** Whether an id may be used in project files. */
export function isPlainName(name: unknown): boolean {
  return typeof name === "string" && /^(?!\.)[A-Za-z0-9._-]{1,64}$/.test(name);
}

/** What is wrong with a setting's own limits and default, if anything. */
function definitionProblem(setting: Setting): string | undefined {
  // An engine may be plain JavaScript, so its types are not taken on trust.
  const value: unknown = setting.default;
  switch (setting.type) {
    case "text": {
      const { maxLength } = setting;
      if (maxLength !== undefined && !(Number.isSafeInteger(maxLength) && maxLength >= 0)) {
        return "maxLength is not a whole number";
      }
      if (typeof value !== "string") return "the default is not text";
      // Counted in characters, as the project format does, not in JavaScript's units.
      if ([...value].length > (maxLength ?? Number.POSITIVE_INFINITY)) {
        return "the default is longer than maxLength";
      }
      return undefined;
    }
    case "number": {
      const { min, max, step } = setting;
      for (const [name, limit] of Object.entries({ min, max, step })) {
        if (limit !== undefined && !Number.isFinite(limit)) return `${name} is not a number`;
      }
      if (step !== undefined && step <= 0) return "step is not above zero";
      if (min !== undefined && max !== undefined && min > max) return "min is above max";
      if (typeof value !== "number" || !Number.isFinite(value))
        return "the default is not a number";
      if (value < (min ?? value) || value > (max ?? value))
        return "the default is outside min to max";
      return undefined;
    }
    case "colour":
      return typeof value === "string" && /^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)
        ? undefined
        : "the default is not #RRGGBB or #RRGGBBAA";
    case "toggle":
      return typeof value === "boolean" ? undefined : "the default is not true or false";
    case "choice": {
      const values = setting.options.map((option) => option.value);
      if (values.length === 0) return "there is nothing to choose";
      if (new Set(values).size < values.length) return "a choice is listed twice";
      return values.includes(value as string) ? undefined : "the default is not one of the choices";
    }
    case "font":
      return typeof value === "string" ? undefined : "the default is not a font name";
    case "image":
      return value === null || value === "" || isSafePath(value)
        ? undefined
        : "the default is not null or a path inside the project";
    default:
      return `there is no type "${(setting as Setting).type}"`;
  }
}

/** A relative path with `/` separators that names an ordinary file inside its folder. */
function isSafePath(path: unknown): boolean {
  return (
    typeof path === "string" &&
    path.split("/").every(
      (part) =>
        // Windows drops dots and spaces at the end, and opens a device for names such as `nul.txt`.
        /[^. ]$/.test(part) &&
        !/[\p{Cc}\\:*?"<>|]/u.test(part) &&
        !/^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³]) *(\.|$)/i.test(part),
    )
  );
}
