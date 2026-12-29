import type { GraphicProblem, Setting, SettingGroup } from "@motionwright/engine-api";
import { settingProblems } from "@motionwright/engine-api/settings";

/**
 * Reads a graphic's settings from the variables HyperFrames keeps on its `<html>`. One that the
 * project format would refuse is left out, with a problem that says why.
 */
export function readSettings(variables: string | null): {
  settings: Setting[];
  problems: GraphicProblem[];
} {
  if (variables === null) return { settings: [], problems: [] };
  let list: unknown;
  try {
    list = JSON.parse(variables);
  } catch (error) {
    return { settings: [], problems: [problem(`data-composition-variables: ${error}`)] };
  }
  if (!Array.isArray(list)) {
    return { settings: [], problems: [problem("data-composition-variables is not a list")] };
  }

  const settings: Setting[] = [];
  const problems: GraphicProblem[] = [];
  for (const item of list) {
    const setting = toSetting((item ?? {}) as Variable);
    // The rules look at the whole list for ids that are used twice.
    const wrong = settingProblems([...settings, setting]);
    if (wrong.length === 0) settings.push(setting);
    problems.push(...wrong.map(problem));
  }
  return { settings, problems };
}

function problem(message: string): GraphicProblem {
  return { severity: "error", message, file: "src/index.html" };
}

/** A HyperFrames variable, as far as it can be trusted: the source may be wrong. */
interface Variable {
  id: string;
  label: string;
  type: string;
  default: unknown;
  /** Not HyperFrames' own, which has no groups. It ignores this. */
  group?: SettingGroup;
  [limit: string]: unknown;
}

/** MotionWright's name for each of HyperFrames' types, and the group it is shown in. */
const TYPES: Record<string, { type: Setting["type"]; group: SettingGroup; limits?: string[] }> = {
  string: { type: "text", group: "text", limits: ["maxLength"] },
  number: { type: "number", group: "other", limits: ["min", "max", "step"] },
  color: { type: "colour", group: "colour" },
  boolean: { type: "toggle", group: "other" },
  enum: { type: "choice", group: "other" },
  font: { type: "font", group: "font" },
  image: { type: "image", group: "other" },
};

function toSetting(variable: Variable): Setting {
  const { id, label, type, group } = variable;
  const known = TYPES[type];
  const limits = (known?.limits ?? []).filter((name) => variable[name] !== undefined);
  // `settingProblems` finds whatever does not fit the type this claims to be.
  return {
    id,
    label,
    type: known?.type ?? type,
    group: group ?? known?.group ?? "other",
    default: toDefault(variable),
    ...Object.fromEntries(limits.map((name) => [name, variable[name]])),
    ...(type === "enum" ? { options: toOptions(variable.options) } : {}),
  } as Setting;
}

function toDefault({ type, default: value }: Variable): unknown {
  if (type === "color" && typeof value === "string" && /^#[0-9a-f]{3,4}$/i.test(value)) {
    return `#${[...value.slice(1)].map((digit) => digit + digit).join("")}`;
  }
  if (type === "font") return (value as { name?: unknown } | null)?.name ?? value ?? "";
  if (type === "image") {
    const path = (value as { url?: unknown } | null)?.url ?? value ?? "";
    // Written relative to the page; a setting's path is relative to the graphic's folder.
    return typeof path === "string" && path !== "" ? `src/${path.replace(/^\.\//, "")}` : path;
  }
  return value;
}

function toOptions(options: unknown): { value: unknown; label: unknown }[] {
  if (!Array.isArray(options)) return [];
  return options.map((option) => ({
    value: option?.value,
    label: option?.label ?? option?.value,
  }));
}
