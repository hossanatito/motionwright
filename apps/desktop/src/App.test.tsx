import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { type AppStatus, commands, events, type HelperStatus } from "./generated/bindings.ts";

vi.mock("./generated/bindings.ts", () => ({
  commands: { appStatus: vi.fn(), retryHelper: vi.fn() },
  events: { helperStatusChanged: { listen: vi.fn() } },
}));

const ready: HelperStatus = { state: "ready", helperVersion: "0.1.0", nodeVersion: "v22.24.0" };
const failed: HelperStatus = {
  state: "failed",
  reason: "The video engine did not answer in time.",
};
const starting: HelperStatus = { state: "starting" };

const status = (helper: HelperStatus): AppStatus => ({ appVersion: "1.2.3", helper });

/** Sends the screen an event, as the app does when the helper's status changes. */
let emit: (helper: HelperStatus) => void;
const stopListening = vi.fn();

beforeEach(() => {
  vi.mocked(events.helperStatusChanged.listen).mockImplementation(async (listener) => {
    emit = (payload) =>
      act(() => listener({ event: "helper-status-changed", id: 1, payload } as never));
    return stopListening;
  });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test("says it is getting ready while the helper starts", async () => {
  vi.mocked(commands.appStatus).mockResolvedValue(status(starting));
  render(<App />);
  expect(await screen.findByText("Getting MotionWright ready…")).toBeDefined();
});

test("says it is ready, with the app version", async () => {
  vi.mocked(commands.appStatus).mockResolvedValue(status(ready));
  render(<App />);
  expect(await screen.findByText("MotionWright is ready")).toBeDefined();
  expect(screen.getByText("Version 1.2.3")).toBeDefined();
  expect(screen.queryByRole("button")).toBeNull();
});

test("explains a failure and tries again when asked", async () => {
  vi.mocked(commands.appStatus).mockResolvedValue(status(failed));
  vi.mocked(commands.retryHelper).mockResolvedValue(status(starting));
  render(<App />);
  expect(await screen.findByText("MotionWright couldn't start its video engine")).toBeDefined();
  expect(screen.getByText("The video engine did not answer in time.")).toBeDefined();

  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(commands.retryHelper).toHaveBeenCalledOnce();
  expect(await screen.findByText("Getting MotionWright ready…")).toBeDefined();
});

test("follows changes without a reload", async () => {
  vi.mocked(commands.appStatus).mockResolvedValue(status(starting));
  render(<App />);
  await screen.findByText("Getting MotionWright ready…");

  emit(ready);
  expect(screen.getByText("MotionWright is ready")).toBeDefined();
  emit(failed);
  expect(screen.getByText("MotionWright couldn't start its video engine")).toBeDefined();
});

test("a late answer does not undo a newer event", async () => {
  let answer: (status: AppStatus) => void = () => {};
  vi.mocked(commands.appStatus).mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  render(<App />);
  await vi.waitFor(() => expect(commands.appStatus).toHaveBeenCalled());

  emit(ready);
  await act(async () => answer(status(starting)));
  expect(screen.getByText("MotionWright is ready")).toBeDefined();
  expect(screen.getByText("Version 1.2.3")).toBeDefined();
});

test("a late answer to Try again does not undo a newer event", async () => {
  let answer: (status: AppStatus) => void = () => {};
  vi.mocked(commands.appStatus).mockResolvedValue(status(failed));
  vi.mocked(commands.retryHelper).mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  render(<App />);
  await userEvent.click(await screen.findByRole("button", { name: "Try again" }));

  emit(ready);
  await act(async () => answer(status(starting)));
  expect(screen.getByText("MotionWright is ready")).toBeDefined();
});

const UNREACHABLE = /window could not reach the rest of MotionWright/;

test("says so when the app does not answer, and asks again", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(commands.appStatus).mockRejectedValue(new Error("not allowed"));
  vi.mocked(commands.retryHelper)
    .mockRejectedValueOnce(new Error("not allowed"))
    .mockResolvedValue(status(ready));
  render(<App />);
  expect(await screen.findByText(UNREACHABLE)).toBeDefined();

  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText(UNREACHABLE)).toBeDefined();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("MotionWright is ready")).toBeDefined();
  expect(events.helperStatusChanged.listen).toHaveBeenCalledOnce();
});

test("listens again after listening was refused", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(events.helperStatusChanged.listen).mockRejectedValueOnce(new Error("not allowed"));
  vi.mocked(commands.retryHelper).mockResolvedValue(status(starting));
  render(<App />);
  expect(await screen.findByText(UNREACHABLE)).toBeDefined();
  expect(commands.appStatus).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Getting MotionWright ready…")).toBeDefined();
  emit(ready);
  expect(screen.getByText("MotionWright is ready")).toBeDefined();
});

test("stops listening when the screen goes away", async () => {
  vi.mocked(commands.appStatus).mockResolvedValue(status(ready));
  const { unmount } = render(<App />);
  await screen.findByText("MotionWright is ready");
  unmount();
  await vi.waitFor(() => expect(stopListening).toHaveBeenCalledOnce());
});
