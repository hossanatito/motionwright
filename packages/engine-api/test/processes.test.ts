import { expect, test } from "vitest";
import { startedBy } from "../src/processes.js";

test("finds everything a program started, however far down", () => {
  const programs = [
    { pid: 2, parent: 1, name: "engine" },
    { pid: 3, parent: 2, name: "chrome" },
    { pid: 4, parent: 3, name: "tab" },
    { pid: 5, parent: 1, name: "left out" },
    { pid: 6, parent: 5, name: "left out with it" },
    { pid: 7, parent: 99, name: "someone else's" },
  ];
  const names = startedBy(1, programs, [5]).map((program) => program.name);
  expect(names).toEqual(["engine", "chrome", "tab"]);
});

test("comes to an end when Windows has given an old number to a new program", () => {
  const programs = [
    { pid: 1, parent: 3, name: "test" },
    { pid: 2, parent: 1, name: "engine" },
    { pid: 3, parent: 2, name: "chrome" },
  ];
  expect(startedBy(1, programs, []).map((program) => program.name)).toEqual(["engine", "chrome"]);
});
