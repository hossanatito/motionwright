import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { afterEach, expect, expectTypeOf, test, vi } from "vitest";
import { commands, events } from "./generated/bindings.ts";
import { type App, type ProjectState, realApp, type Shape } from "./real-app.ts";

afterEach(clearMocks);

test("has a method for each command and each event, and nothing else", () => {
  const listeners = Object.keys(events).map(
    (name) => `on${name.charAt(0).toUpperCase()}${name.slice(1)}`,
  );
  const names = [...Object.keys(commands), ...listeners, "onFilesDropped"];
  expect(names).toContain("createProject");
  expect(names).toContain("onProjectChanged");
  expect(Object.keys(realApp).sort()).toEqual(names.sort());
});

test("its methods take what the commands take and answer what they answer", () => {
  expectTypeOf<App["createProject"]>().toEqualTypeOf<
    (name: string, shape: Shape) => Promise<ProjectState>
  >();
  expectTypeOf<App["undo"]>().toEqualTypeOf<() => Promise<ProjectState>>();
  expectTypeOf<App["closeProject"]>().toEqualTypeOf<(discard: boolean) => Promise<void>>();
  expectTypeOf<App["onProjectChanged"]>().toEqualTypeOf<
    (listener: (state: ProjectState) => void) => Promise<() => void>
  >();
});

test("passes a command on to Rust and gives back its answer", async () => {
  const asked = vi.fn((..._question: unknown[]): unknown => "http://sound.wav");
  mockIPC(asked);
  expect(await realApp.soundUrl("5faf4a96", 200)).toBe("http://sound.wav");
  expect(asked).toHaveBeenCalledWith("sound_url", { mediaId: "5faf4a96", speedPercent: 200 });
});

test("a refusal is an error with the sentence for the user", async () => {
  mockIPC(() => Promise.reject("This part is not built yet."));
  await expect(realApp.undo()).rejects.toEqual(new Error("This part is not built yet."));
});

test("what Tauri itself says is logged, and not shown to the user", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const edits = [{ type: "splitClip" as const, clipId: "a", at: 1.5, newClipId: "b" }];
  for (const own of [
    "invalid args `request` for command `apply_edit`: invalid type: floating point `1.5`, expected u32",
    "state not managed for field `project` on command `apply_edit`. You must call `.manage()` before using this command",
    "Command apply_edit not found",
    "Command apply_edit not allowed by ACL",
    "apply_edit not allowed. Command not found",
    new TypeError("window.__TAURI_INTERNALS__ is undefined"),
  ]) {
    mockIPC(() => Promise.reject(own));
    const refused = realApp.applyEdit({ label: "Split", edits });
    await expect(refused).rejects.toEqual(new Error("That change could not be made."));
    expect(logged).toHaveBeenLastCalledWith(own);
  }

  // A sentence of our own may hold the name of a command that is an ordinary word.
  mockIPC(() => Promise.reject("There is nothing to undo here."));
  await expect(realApp.undo()).rejects.toThrow("There is nothing to undo here.");

  mockIPC(() => Promise.reject("event.listen not allowed. Permissions: core:event:allow-listen"));
  await expect(realApp.onSaveChanged(() => {})).rejects.toThrow("That change could not be made.");
  logged.mockRestore();
});

test("tells a listener what an event says, until it stops listening", async () => {
  mockIPC(() => {}, { shouldMockEvents: true });
  const listener = vi.fn();
  const stop = await realApp.onSaveChanged(listener);
  await emit("save-changed", { state: "saving" });
  expect(listener.mock.calls).toEqual([[{ state: "saving" }]]);

  stop();
  await emit("save-changed", { state: "saved" });
  expect(listener).toHaveBeenCalledOnce();
});

test("tells which files are dropped on the window, and not which only pass over it", async () => {
  mockWindows("main");
  mockIPC(() => {}, { shouldMockEvents: true });
  const listener = vi.fn();
  const stop = await realApp.onFilesDropped(listener);
  const drag = { paths: ["C:\\a film.mp4", "C:\\logo.png"], position: { x: 1, y: 2 } };
  await emit("tauri://drag-enter", drag);
  await emit("tauri://drag-drop", drag);
  expect(listener.mock.calls).toEqual([[drag.paths]]);

  stop();
  await emit("tauri://drag-drop", drag);
  expect(listener).toHaveBeenCalledOnce();
});
