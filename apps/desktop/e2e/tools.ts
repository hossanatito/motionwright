import { test as base, expect, type Locator, type Page } from "@playwright/test";
import type { ProjectState } from "../src/real-app.ts";

/** Opens the window over a sample project. A mistake in the page fails the test. */
export const test = base.extend<{ open: (query?: string) => Promise<void> }>({
  open: async ({ page }, use) => {
    const mistakes: string[] = [];
    page.on("pageerror", ({ message }) => mistakes.push(message));
    page.on("dialog", (dialog) => {
      mistakes.push(`A dialog said ${dialog.message()}`);
      void dialog.dismiss();
    });
    await use(async (query = "sample=ferry") => {
      await page.goto(`/e2e/window.html?${query}`);
      await page.getByRole("main").waitFor();
    });
    expect(mistakes).toEqual([]);
  },
});

/** Opens the first project in the list. */
export async function openFirst(page: Page) {
  await page.getByRole("region", { name: "Your projects" }).getByRole("listitem").first().click();
  await page.getByRole("grid", { name: "Timeline" }).waitFor();
}

/** The project as the stand-in app has it now, and how often each command was called. */
export async function projectNow(page: Page): Promise<ProjectState> {
  const state = await page.evaluate(async () => {
    const [latest] = await window.app.recentProjects();
    return latest && window.app.openProject(latest.folder);
  });
  if (!state) throw new Error("No project is open.");
  return state;
}

export const callsOf = (page: Page, ...names: string[]) =>
  page.evaluate(
    (names) => window.calls.filter(({ name }) => names.includes(name)).map(({ args }) => args),
    names,
  );

export const clip = (page: Page, name: string | RegExp) => page.getByRole("gridcell", { name });

/** Drags with the mouse from a point of one element, by a distance. */
export async function drag(page: Page, from: Locator, at: { x: number; y: number }, by: number[]) {
  const box = await from.boundingBox();
  if (!box) throw new Error("It is not on the screen.");
  const [x, y] = [box.x + (at.x < 0 ? box.width + at.x : at.x), box.y + at.y];
  const [across = 0, down = 0] = by;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + across / 2, y + down / 2, { steps: 4 });
  await page.mouse.move(x + across, y + down, { steps: 4 });
  await page.mouse.up();
}
