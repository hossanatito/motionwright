import { expect, test } from "vitest";
import type { Setting } from "../src/index.js";
import { settingProblems } from "../src/settings.js";

// The same rules as `validate_graphic` in the mw-project crate. A setting that breaks one would
// make a graphic.json the app refuses to open.

const text = { id: "headline", label: "Headline", group: "text", type: "text", default: "Hi" };
const number = { id: "size", label: "Size", group: "other", type: "number", default: 5 };
const choice = {
  ...{ id: "align", label: "Alignment", group: "other", type: "choice", default: "left" },
  options: [
    { value: "left", label: "Left" },
    { value: "right", label: "Right" },
  ],
};
const image = { id: "logo", label: "Logo", group: "other", type: "image", default: null };

const check = (...settings: object[]) => settingProblems(settings as Setting[]);

test.each<[string, object]>([
  ["text at its longest, counted in characters", { ...text, maxLength: 2, default: "🎬é" }],
  ["a number on its limits", { ...number, min: 5, max: 5, step: 0.5 }],
  ["a choice", choice],
  ["an image with no picture", image],
  ["an image of its own", { ...image, default: "src/mark é.png" }],
  ["a colour with opacity", { ...text, type: "colour", default: "#FF660080" }],
  ["a toggle", { ...text, type: "toggle", default: false }],
  ["a font", { ...text, type: "font", default: "Inter" }],
  ["every character an id may have", { ...text, id: "A.b-c_9" }],
  ["the longest id", { ...text, id: "a".repeat(64) }],
])("accepts %s", (_what, setting) => {
  expect(check(setting)).toEqual([]);
});

test.each<[string, object]>([
  ["an empty id", { ...text, id: "" }],
  ["an id with a leading dot", { ...text, id: ".hidden" }],
  ["an id with a space", { ...text, id: "my id" }],
  ["an id with an accent", { ...text, id: "título" }],
  ["an id that is too long", { ...text, id: "a".repeat(65) }],
  ["an empty label", { ...text, label: " " }],
  ["an unknown group", { ...text, group: "color" }],
  ["an unknown type", { ...text, type: "date" }],
  ["a default of the wrong type", { ...text, default: 5 }],
  ["a missing default", { ...image, default: undefined }],
  ["text over its limit", { ...text, maxLength: 1 }],
  ["a limit that is not a whole number", { ...text, maxLength: 2.5 }],
  ["a number that is not finite", { ...number, default: Number.NaN }],
  ["a limit that is not finite", { ...number, max: Number.POSITIVE_INFINITY }],
  ["limits the wrong way round", { ...number, min: 9, max: 1 }],
  ["a number under its limit", { ...number, min: 6 }],
  ["a number over its limit", { ...number, max: 4 }],
  ["a step of zero", { ...number, step: 0 }],
  ["a colour by name", { ...text, type: "colour", default: "red" }],
  ["nothing to choose", { ...choice, options: [] }],
  ["a choice listed twice", { ...choice, options: [...choice.options, choice.options[0]] }],
  ["a default that is not a choice", { ...choice, default: "middle" }],
  ["an image outside its folder", { ...image, default: "../secret.png" }],
  ["an image with a backslash", { ...image, default: "src\\mark.png" }],
  ["an image with a drive letter", { ...image, default: "C:/mark.png" }],
])("refuses %s", (_what, setting) => {
  expect(check(setting)).toHaveLength(1);
});

test("refuses two settings with one id", () => {
  expect(check(text, { ...number, id: "headline" })).toEqual([
    'Setting "headline": this id is used more than once',
  ]);
});
