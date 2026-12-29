import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "vitest";
import type { Setting } from "../src/index.js";
import { settingProblems } from "../src/settings.js";

// Settings are written twice, as `Setting` in Rust and in TypeScript. The Rust tests read these
// same files, so a change to one side that the other does not follow fails here or there.

const folder = new URL(
  "../../../crates/mw-project/tests/fixtures/launch-video/graphics/",
  import.meta.url,
);
const settings = readdirSync(folder).flatMap((graphic): Setting[] => {
  const file = new URL(`${graphic}/graphic.json`, folder);
  return JSON.parse(readFileSync(file, "utf8")).settings;
});

type Extra<Type extends Setting["type"]> = Exclude<
  keyof Extract<Setting, { type: Type }>,
  "id" | "label" | "group" | "type" | "default"
>;
// The compiler refuses this table if a type or a field is missing from it or made up.
const extras: { [Type in Setting["type"]]: Record<Extra<Type>, true> } = {
  text: { maxLength: true },
  number: { min: true, max: true, step: true },
  colour: {},
  toggle: {},
  choice: { options: true },
  font: {},
  image: {},
};

test("the project files hold every type of setting there is", () => {
  expect(new Set(settings.map(({ type }) => type))).toEqual(new Set(Object.keys(extras)));
});

test("settings in project files have the shape of the TypeScript type", () => {
  expect(settingProblems(settings)).toEqual([]);
  const used = new Set<string>();
  for (const { id, label, group, type, default: _, ...rest } of settings) {
    for (const field of Object.keys(rest)) {
      expect(extras[type], `${type} setting "${id}"`).toHaveProperty(field);
      used.add(`${type}.${field}`);
    }
  }
  const known = Object.entries(extras).flatMap(([type, fields]) =>
    Object.keys(fields).map((field) => `${type}.${field}`),
  );
  expect(used).toEqual(new Set(known));
});
