import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import pins from "../src-tauri/tools.json" with { type: "json" };
import { App } from "./App.tsx";
import { createFakeApp, type FakeApp } from "./fake-app.ts";
import type { HelperStatus } from "./real-app.ts";
import { eventually } from "./test-patience.ts";

const starting: HelperStatus = { state: "starting" };
const failed: HelperStatus = {
  state: "failed",
  reason: "The video engine did not answer in time.",
};
const ready: HelperStatus = { state: "ready", helperVersion: "0.1.0", nodeVersion: "v22.24.0" };

let app: FakeApp;

/** Shows the window over the stand-in app, some of whose methods can be replaced. */
function show(own: Partial<FakeApp> = {}, options: Parameters<typeof createFakeApp>[0] = {}) {
  app = Object.assign(createFakeApp({ pace: 0, renderPace: 0, ...options }), own);
  return render(<App app={app} />);
}
const status = (helper: HelperStatus) => async () => ({ appVersion: "1.2.3", helper });
const send: FakeApp["send"] = (event, payload) => act(() => app.send(event, payload));
const click = async (name: string | RegExp) =>
  userEvent.click(await screen.findByRole("button", { name }));

beforeEach(() => {
  // A window wide enough for the settings to have their own panel.
  vi.stubGlobal("matchMedia", (media: string) =>
    Object.assign(new EventTarget(), { media, matches: false }),
  );
  vi.stubGlobal("requestAnimationFrame", (draw: FrameRequestCallback) =>
    setTimeout(() => draw(performance.now())),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---- How the app is doing ----

test("says it is getting ready until the app has answered", async () => {
  let answer: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    answer = resolve;
  });
  show({ appStatus: () => waiting.then(status(ready)) });
  expect(screen.getByText("Getting MotionWright ready…")).toBeDefined();
  await act(async () => answer());
  expect(await screen.findByText("Version 1.2.3")).toBeDefined();
  expect(screen.getByText("The video engine is running")).toBeDefined();
});

test("explains that the video engine failed, tries again when asked, and follows it", async () => {
  const retryHelper = vi.fn(status(starting));
  show({ appStatus: status(failed), retryHelper });
  expect(await screen.findByText("MotionWright couldn't start its video engine")).toBeDefined();
  expect(screen.getByText("The video engine did not answer in time.")).toBeDefined();
  await click("Try again");
  expect(retryHelper).toHaveBeenCalledOnce();
  expect(await screen.findByText("Starting the video engine…")).toBeDefined();
  send("helperStatusChanged", ready);
  expect(screen.getByText("The video engine is running")).toBeDefined();
  send("helperStatusChanged", failed);
  expect(screen.getByText("MotionWright couldn't start its video engine")).toBeDefined();
});

test("a late answer to Try again does not undo a newer event", async () => {
  let answer: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    answer = resolve;
  });
  show({ appStatus: status(failed), retryHelper: () => waiting.then(status(starting)) });
  await click("Try again");
  send("helperStatusChanged", ready);
  await act(async () => answer());
  expect(screen.getByText("The video engine is running")).toBeDefined();
});

const UNREACHABLE = /window could not reach the rest of MotionWright/;

test("says so when the app cannot be reached, and asks again each time", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const appStatus = vi
    .fn(status(ready))
    .mockRejectedValueOnce(new Error("not allowed"))
    .mockRejectedValueOnce(new Error("not allowed"));
  show({ appStatus });
  expect(await screen.findByText(UNREACHABLE)).toBeDefined();
  await click("Try again");
  expect(await screen.findByText(UNREACHABLE)).toBeDefined();
  await click("Try again");
  expect(await screen.findByText("Version 1.2.3")).toBeDefined();
});

test("listens again after listening was refused", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const listen = createFakeApp().onHelperStatusChanged;
  const appStatus = vi.fn(status(starting));
  const onHelperStatusChanged = vi.fn(listen).mockRejectedValueOnce(new Error("not allowed"));
  show({ appStatus, onHelperStatusChanged });
  expect(await screen.findByText(UNREACHABLE)).toBeDefined();
  expect(appStatus).not.toHaveBeenCalled();
  await click("Try again");
  expect(await screen.findByText("Starting the video engine…")).toBeDefined();
  expect(onHelperStatusChanged).toHaveBeenCalledTimes(2);
});

test("stops listening when the window goes away", async () => {
  const stop = vi.fn();
  const { unmount } = show({ onHelperStatusChanged: async () => stop });
  await screen.findByRole("button", { name: "Make project" });
  unmount();
  await eventually(() => expect(stop).toHaveBeenCalledOnce());
});

test("tells that a command has not answered in 15 seconds, until it does", async () => {
  vi.useFakeTimers();
  let answer: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    answer = resolve;
  });
  show({ recentProjects: () => waiting.then(() => []) });
  const LATE = /taking longer than it should/;
  await act(() => vi.advanceTimersByTimeAsync(14_900));
  expect(screen.queryByText(LATE)).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(screen.getByText(LATE)).toBeDefined();
  await act(async () => answer());
  expect(screen.queryByText(LATE)).toBeNull();
});

// ---- The first launch ----

test("says what is downloaded and why, and lets projects be opened after that", async () => {
  const startSetup = vi.fn(async () => {});
  show({ startSetup }, { firstLaunch: true });
  expect(await screen.findByText(/draws your titles and other graphics/)).toBeDefined();
  expect(startSetup).toHaveBeenCalledOnce();
  expect(screen.queryByRole("button", { name: "Make project" })).toBeNull();

  send("setupChanged", { state: "downloading", what: "Chrome", done: 57e6, total: 190e6 });
  expect(screen.getByText("Downloading Chrome")).toBeDefined();
  expect(screen.getByText("57 MB of 190 MB")).toBeDefined();
  expect((screen.getByRole("progressbar") as HTMLProgressElement).value).toBeCloseTo(0.3);

  send("setupChanged", { state: "failed", reason: "There is no internet connection." });
  expect(screen.getByRole("alert").textContent).toContain("There is no internet connection.");
  await click("Try again");
  expect(startSetup).toHaveBeenCalledTimes(2);
  send("setupChanged", { state: "ready" });
  expect(screen.getByRole("button", { name: "Make project" })).toBeDefined();
});

test("shows the licences of what MotionWright comes with, from beside the version", async () => {
  const showLicences = vi.fn(async () => {});
  show({ showLicences });
  await screen.findByRole("button", { name: "Make project" });
  await click("Licences");
  expect(showLicences).toHaveBeenCalledOnce();
  screen.getByRole("button", { name: "Licences" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(showLicences).toHaveBeenCalledTimes(2);
});

test("says so when there is no list of licences to show", async () => {
  const reason = "This build of MotionWright has no list of licences.";
  show({
    showLicences: async () => {
      throw new Error(reason);
    },
  });
  await screen.findByRole("button", { name: "Make project" });
  await click("Licences");
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", reason);
});

test("says where the two programs are from and under which licences", async () => {
  show({}, { firstLaunch: true });
  await screen.findByText(/draws your titles/);
  const [chrome, ffmpeg] = screen.getAllByRole("listitem").map((item) => item.textContent);
  expect(chrome).toContain(`Version ${pins.chrome.version}`);
  expect(chrome).toContain("Google’s terms of service");
  expect(ffmpeg).toContain(`Version ${pins.ffmpeg.version}`);
  expect(ffmpeg).toContain("GNU General Public License, version 3");
  // Each address is on a line of its own. FFmpeg's is the one that the build itself names in its
  // README.txt, and it changes with the version.
  expect(pins.ffmpeg.version).toBe("9.0.2");
  expect(screen.getByText("https://www.google.com/chrome/terms/")).toBeDefined();
  expect(
    screen.getByText("Source code: https://github.com/FFmpeg/FFmpeg/commit/946fcce07b"),
  ).toBeDefined();
  // No file is named whose place nobody is told.
  expect(`${chrome} ${ffmpeg}`).not.toContain("LICENSE");
});

// ---- Projects ----

test("makes a project with a name and a shape", async () => {
  const createProject = vi.fn(createFakeApp().createProject);
  show({ createProject }, { projects: [] });
  const name = await screen.findByLabelText("Name");
  await userEvent.clear(name);
  expect((screen.getByRole("button", { name: "Make project" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  await userEvent.type(name, "  Summer  ");
  await userEvent.click(screen.getByRole("radio", { name: /^Tall/ }));
  await click("Make project");
  expect(createProject).toHaveBeenCalledExactlyOnceWith("Summer", "tall");
});

test("lists the recent projects, and does not open one whose folder is gone", async () => {
  const recentProjects = async () => [
    { name: "<b>Ferry</b>", folder: "C:\\Ferry", openedAt: Date.now(), missing: false },
    { name: "Gone", folder: "C:\\Gone", openedAt: Date.now(), missing: true },
  ];
  show({ recentProjects });
  expect(await screen.findByRole("button", { name: /<b>Ferry<\/b>\s*Opened today/ })).toBeDefined();
  const gone = screen.getByRole("button", { name: /Gone/ }) as HTMLButtonElement;
  expect(gone.disabled).toBe(true);
  expect(gone.textContent).toContain("Its folder was moved or deleted");
});

test("says why a project could not be opened, and lets the message be closed", async () => {
  const openProject = async () => Promise.reject(new Error("There is no project in this folder."));
  show({ openProject });
  await click(/My launch video/);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "There is no project in this folder.",
  );
  await click("Close this message");
  expect(screen.queryByRole("alert")).toBeNull();
});

const openLaunch = async () => {
  await click(/My launch video/);
  await screen.findByRole("grid", { name: "Timeline" });
};

test("says in the bar whether the project is saved, and why not", async () => {
  show();
  await openLaunch();
  expect(screen.getByText("Saved")).toBeDefined();
  send("saveChanged", { state: "failed", reason: "The disk is full." });
  expect(screen.getByRole("alert").textContent).toBe(
    "Not saved. The disk is full. MotionWright goes on trying.",
  );
});

// ---- Closing without having saved ----

test("asks what to do when the app cannot close, and says so to the app each time", async () => {
  const quitBlockedShown = vi.fn(async () => {});
  const quitWithoutSaving = vi.fn(async () => {});
  show({ quitBlockedShown, quitWithoutSaving });
  await openLaunch();
  send("saveChanged", { state: "failed", reason: "The disk is full." });
  send("quitBlocked", { reason: "The disk is full.", stillSaving: false });
  const question = within(screen.getByRole("dialog"));
  expect(question.getByText(/the latest changes may be lost/)).toBeDefined();
  expect(quitBlockedShown).toHaveBeenCalledTimes(1);
  // The user presses the window's close button once more while the question is there.
  send("quitBlocked", { reason: "The disk is still full.", stillSaving: false });
  expect(quitBlockedShown).toHaveBeenCalledTimes(2);
  expect(question.getByText("The disk is still full.")).toBeDefined();

  // It still cannot be saved, so the question stays.
  await userEvent.click(question.getByRole("button", { name: "Try again" }));
  expect(await question.findByText("The disk is full.")).toBeDefined();
  await userEvent.click(question.getByRole("button", { name: "Go on working" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(quitWithoutSaving).not.toHaveBeenCalled();

  send("quitBlocked", { reason: "The disk is full.", stillSaving: false });
  expect(quitBlockedShown).toHaveBeenCalledTimes(3);
  // As long as it takes to see the question.
  await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
  await click("Close without saving");
  expect(quitWithoutSaving).toHaveBeenCalledOnce();
});

test("closes the app once trying again has worked", async () => {
  const quitWithoutSaving = vi.fn(async () => {});
  show({ quitWithoutSaving });
  await openLaunch();
  send("saveChanged", { state: "failed", reason: "The disk is full." });
  send("quitBlocked", { reason: "The disk is full.", stillSaving: false });
  send("saveChanged", { state: "saved" });
  await click("Try again");
  await eventually(() => expect(quitWithoutSaving).toHaveBeenCalledOnce());
});

// ---- How far an export is ----

test("drawing gets its half of the export's bar only if something is drawn", async () => {
  show();
  await openLaunch();
  const labels = (state: "rendering" | "combining", ...shares: number[]) =>
    shares.map((share) => {
      send("exportChanged", { state, share });
      return screen.getByRole("button", { name: /^Exporting/ }).textContent;
    });
  // Every export begins with a look at what has to be drawn.
  expect(labels("rendering", 0)).toEqual(["Exporting 0%"]);
  expect(labels("combining", 0, 0.04, 0.5)).toEqual([
    "Exporting 0%",
    "Exporting 4%",
    "Exporting 50%",
  ]);
  send("exportChanged", EXPORTED);
  expect(labels("rendering", 0, 0.5, 1)).toEqual([
    "Exporting 0%",
    "Exporting 25%",
    "Exporting 50%",
  ]);
  expect(labels("combining", 0, 0.5)).toEqual(["Exporting 50%", "Exporting 75%"]);
  // What was drawn for the last export says nothing about the next one.
  send("exportChanged", { state: "cancelled" });
  expect(labels("rendering", 0)).toEqual(["Exporting 0%"]);
  expect(labels("combining", 0.1)).toEqual(["Exporting 10%"]);
});

// ---- Leaving while an export or an import is under way ----

const EXPORTED = { state: "done", file: "C:\\video.mp4" } as const;
const harbour = { importId: "7", file: "C:\\Videos\\harbour.mp4" };
const beginExport = () => send("exportChanged", { state: "rendering", share: 0.5 });
const beginImport = () => send("importChanged", { ...harbour, state: "copying", share: 0.5 });
const leaveProject = async () => {
  await click(/^Project /);
  await userEvent.click(screen.getByRole("menuitem", { name: "All projects" }));
};
const closeWindow = async (attempt = 1) => {
  send("closing", { attempt });
  await act(async () => {});
};
const theQuestion = () => {
  const question = screen.getByRole("dialog");
  const [title, ...others] = question.querySelectorAll("h2, p");
  return { title: title?.textContent, text: others.map(({ textContent }) => textContent) };
};

test("asks before an export or an import under way is given up, in its own words", async () => {
  show();
  await openLaunch();
  beginExport();
  await leaveProject();
  expect(theQuestion()).toEqual({
    title: "The video is still being exported",
    text: ["If you close the project now, the export stops, and there will be no video."],
  });
  await closeWindow();
  expect(theQuestion().text).toEqual([
    "If you close MotionWright now, the export stops, and there will be no video.",
  ]);
  beginImport();
  expect(theQuestion()).toEqual({
    title: "The video is still being exported, and files are still being added",
    text: [
      "If you close MotionWright now, the export stops, and there will be no video. The files that are not ready yet will not be in your project.",
    ],
  });
  send("exportChanged", EXPORTED);
  expect(theQuestion()).toEqual({
    title: "Files are still being added",
    text: [
      "If you close MotionWright now, the files that are not ready yet will not be in your project.",
    ],
  });
  send("importChanged", { ...harbour, state: "failed", reason: "The disk is full." });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("grid", { name: "Timeline" })).toBeDefined();
});

test("going on is what the keys choose, and the app hears each time that it is asked", async () => {
  const quitBlockedShown = vi.fn(async () => {});
  const quitWithoutSaving = vi.fn(async () => {});
  show({ quitBlockedShown, quitWithoutSaving });
  await openLaunch();
  beginExport();
  const closeProject = vi.spyOn(app, "closeProject");
  await closeWindow(1);
  expect(quitBlockedShown).toHaveBeenCalledTimes(1);
  expect(choices()).toEqual(["Close anyway", "Go on working"]);
  // The window's close button once more, while the question is there.
  await closeWindow(2);
  expect(quitBlockedShown).toHaveBeenCalledTimes(2);
  expect(document.activeElement?.textContent).toBe("Go on working");
  await userEvent.keyboard("{Enter}");
  expect(screen.queryByRole("dialog")).toBeNull();

  await leaveProject();
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(closeProject).not.toHaveBeenCalled();

  await closeWindow(3);
  await click("Close anyway");
  await eventually(() => expect(quitWithoutSaving).toHaveBeenCalledOnce());
  expect(closeProject).toHaveBeenCalledExactlyOnceWith(false);
});

test("a double click on Close anyway does not answer the question that comes next", async () => {
  const quitWithoutSaving = vi.fn(async () => {});
  show({ quitWithoutSaving });
  await openLaunch();
  beginExport();
  await closeWindow();
  const closeProject = vi.spyOn(app, "closeProject");
  send("saveChanged", { state: "failed", reason: "The disk is full." });
  vi.useFakeTimers();
  const pass = (time: number) => act(() => vi.advanceTimersByTimeAsync(time));
  fireEvent.click(screen.getByRole("button", { name: "Close anyway" }));
  await pass(0);
  const unsaved = () =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Close without saving" });
  await pass(180);
  // A key on the button is a click too.
  fireEvent.click(unsaved());
  await pass(300);
  fireEvent.click(unsaved());
  await pass(0);
  expect(unsaved().disabled).toBe(false);
  expect(closeProject).toHaveBeenCalledExactlyOnceWith(false);
  expect(quitWithoutSaving).not.toHaveBeenCalled();

  await pass(20);
  // The app is saving after all, so this choice moves to where another one was.
  send("quitBlocked", { reason: "The project is still being saved.", stillSaving: true });
  fireEvent.click(unsaved());
  await pass(0);
  expect(quitWithoutSaving).not.toHaveBeenCalled();
  await pass(500);
  fireEvent.click(unsaved());
  await pass(0);
  expect(quitWithoutSaving).toHaveBeenCalledOnce();
});

test("the focus never stays where the other question had a choice", async () => {
  show({ readyToClose: async () => {} });
  await openLaunch();
  beginExport();
  const stillSaving = { reason: "The project is still being saved.", stillSaving: true };
  send("quitBlocked", stillSaving);
  within(screen.getByRole("dialog")).getByRole("button", { name: "Close without saving" }).focus();
  // The project could not be saved, so the app stays, and the export goes on.
  send("quitBlocked", { reason: "The disk is full.", stillSaving: false });
  expect(document.activeElement?.textContent).toBe("Go on working");
  screen.getByRole("button", { name: "Close anyway" }).focus();
  send("quitBlocked", stillSaving);
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(document.activeElement).toBe(screen.getByRole("alert"));
});

// ---- Files ----

test("shows how each import goes, and why one failed", async () => {
  show({}, { projects: [] });
  await click("Make project");
  await screen.findByText(/drop files anywhere on this window/);
  const tell = (importId: string, file: string, state: object) =>
    send("importChanged", { importId, file, ...state } as never);
  tell("1", "C:\\Videos\\phone.mov", { state: "copying", share: 0.25 });
  tell("2", "C:\\Videos\\notes.mp4", { state: "copying", share: 0 });
  const list = within(screen.getByRole("list", { name: "Files being imported" }));
  expect(list.getByText("Copying 25%")).toBeDefined();
  tell("1", "C:\\Videos\\phone.mov", { state: "preparing", share: 0.5 });
  expect(list.getByText("Preparing 50%")).toBeDefined();
  expect(screen.getByText(/as long as the video itself. You can go on working/)).toBeDefined();
  tell("2", "C:\\Videos\\notes.mp4", { state: "failed", reason: "This is no video." });
  expect(list.getByText("This is no video.")).toBeDefined();
  tell("1", "C:\\Videos\\phone.mov", { state: "cancelled" });
  expect(list.getByText("Cancelled. Nothing was imported.")).toBeDefined();
  await click("Close the message about notes.mp4");
  expect(list.queryByText("notes.mp4")).toBeNull();
});

// ---- Typing, and what must come after it ----

/** Opens the launch video and chooses its title. Answers with the field for its headline. */
const openTitle = async () => {
  await openLaunch();
  await userEvent.click(titleClip());
  return screen.getByLabelText("Headline") as HTMLInputElement;
};
const titleClip = () => screen.getByRole("gridcell", { name: /^Meet MotionWright/ });
/** The kinds of edits that were sent, in order. */
const sentBy = (applyEdit: ReturnType<typeof spyOnEdits>) =>
  applyEdit.mock.calls.flatMap(([{ edits }]) => edits.map(({ type }) => type));
const spyOnEdits = () => vi.spyOn(app, "applyEdit");
const type = (field: HTMLElement, value: string, more = {}) =>
  fireEvent.input(field, { target: { value }, ...more });

test("says that all is saved only when nothing that was typed is left", async () => {
  show();
  const field = await openTitle();
  expect(screen.getByText("Saved")).toBeDefined();
  type(field, "Hey");
  expect(screen.queryByText("Saved")).toBeNull();
  expect(screen.getByText("Saving…")).toBeDefined();
  expect(await screen.findByText("Saved")).toBeDefined();
  expect(field.value).toBe("Hey");
});

test("says where the speed is set that the next clip cuts off the end, while that is so", async () => {
  show();
  await openLaunch();
  await userEvent.click(screen.getByRole("gridcell", { name: /^clip\.mp4/ }));
  const says = () => screen.queryByText("The end is cut off by the next clip") !== null;
  const setSpeed = async (percent: string) => {
    const field = screen.getByLabelText("Speed, exact value");
    await userEvent.clear(field);
    await userEvent.type(field, `${percent}{Enter}`);
    await act(async () => {});
  };
  const undo = async () => {
    await click(/^Undo/);
    await act(async () => {});
  };
  expect(says()).toBe(false);
  await setSpeed("50");
  expect(says()).toBe(true);
  await setSpeed("40");
  expect(says()).toBe(true);
  // Faster again, it leaves a gap.
  await setSpeed("80");
  expect(says()).toBe(false);
  await undo();
  expect(says()).toBe(true);
  await undo();
  expect(says()).toBe(true);
  await undo();
  expect(says()).toBe(false);
  await click(/^Redo/);
  await act(async () => {});
  expect(says()).toBe(true);
});

test("leaving a field sends what was typed in it at once", async () => {
  show();
  const field = await openTitle();
  const applyEdit = spyOnEdits();
  vi.useFakeTimers();
  type(field, "Hey");
  expect(applyEdit).not.toHaveBeenCalled();
  fireEvent.blur(field);
  expect(sentBy(applyEdit)).toEqual(["setGraphicValue"]);
});

test("words from an input method are kept back until they are whole, and cut only then", async () => {
  show();
  const field = await openTitle();
  const applyEdit = spyOnEdits();
  vi.useFakeTimers();
  // The headline has room for 80 letters.
  const long = "に".repeat(85);
  fireEvent.compositionStart(field);
  type(field, long, { isComposing: true });
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(field.value).toBe(long);
  expect(applyEdit).not.toHaveBeenCalled();
  fireEvent.compositionEnd(field);
  expect(field.value).toBe("に".repeat(80));
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(applyEdit.mock.calls[0]?.[0].edits[0]).toMatchObject({ value: "に".repeat(80) });
});

test.each([
  { does: "splits", key: "s", edit: "splitClip" },
  { does: "deletes", key: "Delete", edit: "removeClip" },
])("sends what is typed and moved before it $does a clip", async ({ key, edit }) => {
  show();
  const field = await openTitle();
  const applyEdit = spyOnEdits();
  const clip = titleClip();
  type(field, "Hey");
  fireEvent.keyDown(clip, { key: "ArrowRight", code: "ArrowRight", altKey: true });
  for (let n = 0; n < 2; n++) {
    fireEvent.keyDown(clip, { key: "ArrowRight", code: "ArrowRight", shiftKey: true });
  }
  fireEvent.keyDown(clip, { key, code: key });
  await eventually(() => expect(sentBy(applyEdit)).toEqual(["setGraphicValue", "moveClip", edit]));
});

// ---- Leaving and exporting while an answer is missing ----

test("asks what to do when the project cannot be left, and can go on without waiting", async () => {
  show();
  const field = await openTitle();
  vi.spyOn(app, "applyEdit").mockReturnValue(new Promise(() => {}));
  const closeProject = vi.spyOn(app, "closeProject");
  vi.useFakeTimers();
  type(field, "Hey");
  fireEvent.click(screen.getByRole("button", { name: /^Project / }));
  fireEvent.click(screen.getByRole("menuitem", { name: "All projects" }));
  await act(() => vi.advanceTimersByTimeAsync(2900));
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(200));
  const question = within(screen.getByRole("dialog"));
  expect(question.getByText(/still working on this: Change headline/)).toBeDefined();
  expect(question.getByRole("button", { name: "Go on working" })).toBeDefined();
  expect(question.getByRole("button", { name: "Try again" })).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(600));
  fireEvent.click(question.getByRole("button", { name: "Close without saving" }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(closeProject).toHaveBeenCalledExactlyOnceWith(true);
  expect(screen.getByRole("button", { name: "Make project" })).toBeDefined();
});

test("says that later changes wait when the app does not answer", async () => {
  show();
  const field = await openTitle();
  vi.spyOn(app, "applyEdit").mockReturnValue(new Promise(() => {}));
  vi.useFakeTimers();
  for (const words of ["First words", "Second words"]) {
    type(field, words);
    fireEvent.blur(field);
  }
  await act(() => vi.advanceTimersByTimeAsync(15_100));
  expect(field.value).toBe("Second words");
  expect(screen.getByRole("alert").textContent).toMatch(/latest changes wait .* not saved yet/);
});

/** The choices of the question that is on the screen. */
const choices = () =>
  within(screen.getByRole("dialog"))
    .getAllByRole("button")
    .map(({ textContent }) => textContent);
const ALL_CHOICES = ["Go on working", "Close without saving", "Try again"];

test("a project that is being closed can only be closed faster, until it is refused", async () => {
  show();
  const field = await openTitle();
  const answer = Promise.withResolvers<void>();
  vi.spyOn(app, "closeProject").mockReturnValueOnce(answer.promise);
  vi.useFakeTimers();
  const project = screen.getByRole("button", { name: /^Project / });
  fireEvent.click(project);
  fireEvent.click(screen.getByRole("menuitem", { name: "All projects" }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  const editor = field.closest<HTMLElement>(".editor");
  expect(editor?.hasAttribute("inert")).toBe(true);
  type(field, "Cut off");
  fireEvent.keyDown(document.body, { key: "?" });
  expect(field.value).toBe("Meet MotionWright");
  expect(screen.queryByRole("dialog")).toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(3000));
  const question = screen.getByRole("dialog", { name: "The project is still being saved" });
  expect(within(question).getByRole("alert").textContent).toBe(
    "The project closes as soon as it is saved.",
  );
  expect(choices()).toEqual(["Close without saving"]);
  // A key that is still being pressed must not choose it.
  expect(document.activeElement).toBe(within(question).getByRole("alert"));
  fireEvent(question, new Event("cancel", { cancelable: true }));
  expect(screen.getByRole("dialog")).toBe(question);

  answer.reject(new Error("The disk is full."));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(within(question).getByRole("alert").textContent).toBe("The disk is full.");
  expect(choices()).toEqual(ALL_CHOICES);
  fireEvent.click(within(question).getByRole("button", { name: "Go on working" }));
  expect(editor?.hasAttribute("inert")).toBe(false);
  expect(document.activeElement).not.toBe(document.body);
  type(field, "Kept");
  expect(field.value).toBe("Kept");
});

test("offers to go on working only when the app says that it cannot close", async () => {
  const quitBlockedShown = vi.fn(async () => {});
  show({ quitBlockedShown, readyToClose: async () => {} });
  await openLaunch();
  vi.useFakeTimers();
  send("closing", { attempt: 1 });
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(choices()).toEqual(["Close without saving"]);
  // The app has not asked, so it need not hear of it.
  expect(quitBlockedShown).not.toHaveBeenCalled();
  send("quitBlocked", { reason: "The project is still being saved.", stillSaving: true });
  expect(quitBlockedShown).toHaveBeenCalledTimes(1);
  expect(choices()).toEqual(["Close without saving"]);
  send("quitBlocked", { reason: "The disk is full.", stillSaving: false });
  expect(quitBlockedShown).toHaveBeenCalledTimes(2);
  expect(choices()).toEqual(ALL_CHOICES);
});

test("an export that waits for a change says so, and can be cancelled", async () => {
  show();
  const field = await openTitle();
  vi.spyOn(app, "applyEdit").mockReturnValue(new Promise(() => {}));
  const startExport = vi.spyOn(app, "startExport");
  vi.useFakeTimers();
  type(field, "Hey");
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  fireEvent.submit(screen.getByRole("button", { name: "Choose where to save" }));
  expect(screen.queryByText("Waiting for you to choose a place")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(3100));
  expect(screen.getByText(/still working on this: Change headline/)).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Cancel the export" }));
  expect(screen.getByText("The export was cancelled. No file is left.")).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(startExport).not.toHaveBeenCalled();
});

// ---- Where the focus goes ----

test("the focus goes to the nearest clip or gap when undo takes its clip away", async () => {
  show();
  await openLaunch();
  const first = titleClip();
  first.focus();
  for (let n = 0; n < 4; n++) {
    fireEvent.keyDown(first, { key: "ArrowRight", code: "ArrowRight", shiftKey: true });
  }
  fireEvent.keyDown(first, { key: "s", code: "KeyS" });
  const parts = await eventually(() => {
    const parts = screen.getAllByRole("gridcell", { name: /^Meet MotionWright/ });
    expect(parts).toHaveLength(2);
    return parts;
  });
  parts.at(-1)?.focus();
  fireEvent.keyDown(document.activeElement as Element, { key: "z", code: "KeyZ", ctrlKey: true });
  await eventually(() =>
    expect(screen.getAllByRole("gridcell", { name: /^Meet MotionWright/ })).toHaveLength(1),
  );
  expect(document.activeElement?.closest("[data-clip], [data-gap]")).not.toBeNull();
});

test("the focus stays in the list when a file is removed from it", async () => {
  show({}, { projects: [] });
  await click("Make project");
  await act(() => app.importMedia(["one.mp4", "two.mp4"]));
  const remove = (name: string) => `Remove ${name} from the project`;
  await screen.findByRole("button", { name: remove("two.mp4") });
  await click(remove("one.mp4"));
  await eventually(() =>
    expect(document.activeElement?.getAttribute("aria-label")).toBe(remove("two.mp4")),
  );
  await click(remove("two.mp4"));
  await eventually(() => expect(document.activeElement?.textContent).toBe("Import files"));
});

test("the focus goes back to where it was when a message is closed", async () => {
  show();
  const field = await openTitle();
  vi.spyOn(app, "applyEdit").mockRejectedValue(new Error("The disk is full."));
  await userEvent.type(field, "!");
  await userEvent.click(await screen.findByRole("button", { name: "Close this message" }));
  expect(document.activeElement).toBe(field);
});
