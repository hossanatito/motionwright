import { expect, test } from "vitest";
import { readSettings } from "../src/settings.ts";

const read = (...variables: object[]) => readSettings(JSON.stringify(variables));

test("turns each of HyperFrames' types into a setting", () => {
  const { settings, problems } = read(
    { id: "title", label: "Title", type: "string", default: "Hello", maxLength: 40 },
    { id: "size", label: "Size", type: "number", default: 5, min: 0, max: 10, step: 0.5 },
    { id: "ink", label: "Ink", type: "color", default: "#fa08" },
    { id: "bold", label: "Bold", type: "boolean", default: false },
    { id: "side", label: "Side", type: "enum", default: "l", options: [{ value: "l" }] },
    { id: "font", label: "Font", type: "font", default: { name: "Inter", source: "x.woff2" } },
    { id: "logo", label: "Logo", type: "image", default: "./logo.png" },
    { id: "mark", label: "Mark", type: "image", default: { url: "" } },
  );
  expect(problems).toEqual([]);
  expect(settings).toEqual([
    { id: "title", label: "Title", type: "text", group: "text", default: "Hello", maxLength: 40 },
    {
      ...{ id: "size", label: "Size", type: "number", group: "other", default: 5 },
      ...{ min: 0, max: 10, step: 0.5 },
    },
    { id: "ink", label: "Ink", type: "colour", group: "colour", default: "#ffaa0088" },
    { id: "bold", label: "Bold", type: "toggle", group: "other", default: false },
    {
      ...{ id: "side", label: "Side", type: "choice", group: "other", default: "l" },
      options: [{ value: "l", label: "l" }],
    },
    { id: "font", label: "Font", type: "font", group: "font", default: "Inter" },
    // The page is in src/, and a setting's path starts from the graphic's folder.
    { id: "logo", label: "Logo", type: "image", group: "other", default: "src/logo.png" },
    { id: "mark", label: "Mark", type: "image", group: "other", default: "" },
  ]);
});

test("takes a group from the graphic", () => {
  const speed = { id: "speed", label: "Speed", type: "number", default: 1, group: "timing" };
  expect(read(speed).settings[0]?.group).toBe("timing");
});

test("leaves out a setting the project format would refuse, and says why", () => {
  const good = { id: "good", label: "Good", type: "string", default: "" };
  const { settings, problems } = read(
    good,
    { ...good, label: "Again" },
    { ...good, id: "colour", type: "color", default: "red" },
    { ...good, id: "odd", type: "video" },
    { ...good, id: "away", type: "image", default: "https://example.com/a.png" },
    { ...good, id: "none", type: "enum" },
  );
  expect(settings.map(({ id }) => id)).toEqual(["good"]);
  const told = problems.map(({ message }) => message).join("\n");
  for (const id of ["good", "colour", "odd", "away", "none"]) expect(told).toContain(`"${id}"`);
  expect(problems.every(({ severity }) => severity === "error")).toBe(true);
});

test.each(["{", '{"id": 1}', "[null]"])(
  "reports variables that cannot be read: %s",
  (variables) => {
    const { settings, problems } = readSettings(variables);
    expect(settings).toEqual([]);
    expect(problems.length).toBeGreaterThan(0);
  },
);

test("a graphic need not have settings", () => {
  expect(readSettings(null)).toEqual({ settings: [], problems: [] });
});
