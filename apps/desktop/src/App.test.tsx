import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { createFakeApp, type FakeApp } from "./fake-app.ts";
import type { HelperStatus } from "./real-app.ts";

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
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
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
  send("quitBlocked", { reason: "The disk is full." });
  const question = within(screen.getByRole("dialog"));
  expect(question.getByText(/the latest changes may be lost/)).toBeDefined();
  expect(quitBlockedShown).toHaveBeenCalledTimes(1);
  // The user presses the window's close button once more while the question is there.
  send("quitBlocked", { reason: "The disk is still full." });
  expect(quitBlockedShown).toHaveBeenCalledTimes(2);
  expect(question.getByText("The disk is still full.")).toBeDefined();

  // It still cannot be saved, so the question stays.
  await userEvent.click(question.getByRole("button", { name: "Try again" }));
  expect(await question.findByText("The disk is full.")).toBeDefined();
  await userEvent.click(question.getByRole("button", { name: "Go on working" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(quitWithoutSaving).not.toHaveBeenCalled();

  send("quitBlocked", { reason: "The disk is full." });
  expect(quitBlockedShown).toHaveBeenCalledTimes(3);
  await click("Close without saving");
  expect(quitWithoutSaving).toHaveBeenCalledOnce();
});

test("closes the app once trying again has worked", async () => {
  const quitWithoutSaving = vi.fn(async () => {});
  show({ quitWithoutSaving });
  await openLaunch();
  send("saveChanged", { state: "failed", reason: "The disk is full." });
  send("quitBlocked", { reason: "The disk is full." });
  send("saveChanged", { state: "saved" });
  await click("Try again");
  await vi.waitFor(() => expect(quitWithoutSaving).toHaveBeenCalledOnce());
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
