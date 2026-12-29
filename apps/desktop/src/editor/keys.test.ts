import { expect, test } from "vitest";
import { commandFor, isForBrowser, isTaken } from "./keys.ts";

const press = (keys: string) => {
  const parts = keys.split(" ");
  const key = parts.at(-1) ?? "";
  const has = (name: string) => parts.slice(0, -1).includes(name);
  return commandFor({
    key: key === "Space" ? " " : key,
    code: /^[a-z]$/i.test(key) ? `Key${key.toUpperCase()}` : key,
    ...{ ctrlKey: has("Ctrl"), altKey: has("Alt"), shiftKey: has("Shift"), metaKey: false },
  });
};

test("the keys of the brief do what it says", () => {
  expect(press("Space")).toEqual({ do: "play" });
  expect(press("ArrowRight")).toEqual({ do: "step", frames: 1 });
  expect(press("Shift ArrowLeft")).toEqual({ do: "step", frames: -10 });
  expect(press("s")).toEqual({ do: "split" });
  expect(press("Delete")).toEqual({ do: "delete" });
  expect(press("Ctrl z")).toEqual({ do: "undo" });
  expect(press("Ctrl y")).toEqual({ do: "redo" });
  expect(press("Ctrl +")).toEqual({ do: "zoomIn" });
  expect(press("Ctrl -")).toEqual({ do: "zoomOut" });
  expect(press("Home")).toEqual({ do: "start" });
  expect(press("End")).toEqual({ do: "end" });
});

test("each gesture of the timeline has a key", () => {
  expect(press("Ctrl ArrowRight")).toEqual({ do: "go", direction: "right", isMore: false });
  expect(press("Ctrl Shift ArrowRight")).toMatchObject({ isMore: true });
  expect(press("Alt Shift ArrowLeft")).toEqual({ do: "nudge", frames: -10, tracksUp: 0 });
  expect(press("Alt ArrowUp")).toEqual({ do: "nudge", frames: 0, tracksUp: 1 });
  expect(press("q")).toEqual({ do: "startHere" });
  expect(press("m")).toEqual({ do: "moveHere" });
});

test("letters work on a keyboard of another alphabet, and AltGr stays with the user", () => {
  const plain = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
  expect(commandFor({ ...plain, key: "ы", code: "KeyS" })).toEqual({ do: "split" });
  // On a French keyboard, the key where Q is elsewhere writes A.
  expect(commandFor({ ...plain, key: "a", code: "KeyQ" })).toBeUndefined();
  expect(press("Ctrl Alt z")).toBeUndefined();
  expect(press("Ctrl s")).toBeUndefined();
});

test("a field keeps every key, a slider its arrows, and a list all of them", () => {
  const make = (html: string) => {
    document.body.innerHTML = html;
    return document.body.firstElementChild;
  };
  for (const key of ["s", " ", "Delete", "ArrowLeft", "Home"]) {
    expect(isTaken(make("<input type=text>"), key)).toBe(true);
    expect(isTaken(make("<select></select>"), key)).toBe(true);
  }
  const slider = make("<input type=range>");
  expect(isTaken(slider, "ArrowLeft")).toBe(true);
  expect(isTaken(slider, "s")).toBe(false);
  expect(isTaken(make("<div tabindex=0></div>"), " ")).toBe(false);
  expect(isTaken(document.body, " ")).toBe(false);
});

test("the browser's own keys are known by their place where the letters are others", () => {
  const ctrl = { ctrlKey: true, altKey: false, shiftKey: false, metaKey: false };
  const isKeptOut = (key: string, code: string) =>
    isForBrowser({ ...ctrl, key, code } as KeyboardEvent);
  // Ctrl+R and Ctrl+P on a Russian keyboard, and Ctrl+0 on a French one.
  expect(isKeptOut("к", "KeyR")).toBe(true);
  expect(isKeptOut("з", "KeyP")).toBe(true);
  expect(isKeptOut("à", "Digit0")).toBe(true);
  expect(commandFor({ ...ctrl, key: "à", code: "Digit0" })).toEqual({ do: "zoomToFit" });
  expect(commandFor({ ...ctrl, key: "я", code: "KeyZ" })).toEqual({ do: "undo" });
  // What is written counts first: here the key where P is elsewhere writes L.
  expect(isKeptOut("l", "KeyP")).toBe(false);
  expect(isKeptOut("c", "KeyC")).toBe(false);
  expect(isKeptOut("с", "KeyC")).toBe(false);
});
