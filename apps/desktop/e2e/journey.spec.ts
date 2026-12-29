// The whole way from nothing to a finished video, once with the mouse and once without it.
import { expect, type Page } from "@playwright/test";
import { callsOf, clip, drag, test } from "./tools.ts";

/** The edits that were sent, the graphics that were added, and the one file that was imported. */
const countSteps = async (page: Page) =>
  (await callsOf(page, "applyEdit", "addGraphic")).length + 1;

test("makes a video with the mouse", async ({ page, open }) => {
  await open("sample=none");
  await page.getByLabel("Name").fill("Summer at sea");
  await page.getByText("Tall", { exact: true }).click();
  await page.getByRole("button", { name: "Make project" }).click();
  await expect(page.getByRole("button", { name: "Project Summer at sea" })).toBeVisible();
  await expect(page.getByText("Tall, 1080 × 1920")).toBeVisible();

  // Import a file, and drop it near the start of the timeline, where it snaps.
  await page.getByRole("button", { name: "Import files" }).click();
  const files = page.getByRole("list", { name: "Files in this project" });
  await expect(files.getByText("interview.mp4")).toBeVisible();
  const row = files.getByRole("listitem");
  const lane = page.getByRole("row", { name: /^Footage/ });
  const [from, to] = [await row.boundingBox(), await lane.boundingBox()];
  if (!from || !to) throw new Error("They are not on the screen.");
  await drag(page, row, { x: 90, y: 15 }, [115 - from.x - 90, to.y + 20 - from.y - 15]);
  const film = clip(page, /^interview\.mp4/);
  await expect(film).toHaveAccessibleName(/0:00\.00 to 0:04\.00, Footage/);

  // Add a title, and type its headline.
  await page.getByRole("tab", { name: "Graphics" }).click();
  await page.getByRole("button", { name: /Opening title/ }).click();
  await page.getByLabel("Headline").fill("Summer at sea");
  const title = clip(page, /^Summer at sea, Opening title/);
  await expect(title).toHaveAccessibleName(/0:00\.00 to 0:04\.00, Graphics/);
  // The stage has asked for the graphic as it is now.
  await expect
    .poll(async () => (await callsOf(page, "prepareGraphic")).length)
    .toBeGreaterThanOrEqual(2);
  expect(await callsOf(page, "applyEdit")).toHaveLength(2);

  // Drag it later, and trim its end.
  // Clips that touch stand two pixels apart.
  const length = ((await title.boundingBox())?.width ?? 0) + 2;
  await drag(page, title, { x: 60, y: 20 }, [length / 2]);
  await expect(title).toHaveAccessibleName(/0:02\.00 to 0:06\.00/);
  await drag(page, title, { x: -3, y: 20 }, [-length / 4]);
  await expect(title).toHaveAccessibleName(/0:02\.00 to 0:05\.00/);
  expect(await callsOf(page, "applyEdit")).toHaveLength(4);

  // Split the film twice, delete the middle, and close the gap.
  await film.click({ position: { x: 20, y: 20 } });
  for (let cut = 0; cut < 2; cut++) {
    await page.keyboard.press("Shift+ArrowRight");
    await page.getByRole("button", { name: "Split", exact: true }).click();
  }
  await expect(film).toHaveCount(3);
  await film.nth(1).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(film).toHaveCount(2);
  await page.getByRole("button", { name: /^Close gap.*Footage$/ }).click();
  await expect(page.getByRole("button", { name: /^Close gap.*Footage$/ })).toHaveCount(0);
  await expect(film.nth(1)).toHaveAccessibleName(/^interview\.mp4, 0:00\.10 to 0:03\./);

  // Undo it all, to the start and back.
  const steps = await countSteps(page);
  const undo = page.getByRole("button", { name: /^Undo/ });
  for (let n = 0; n < steps; n++) await undo.click();
  await expect(undo).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator("[data-clip]")).toHaveCount(0);
  await expect(files).toHaveCount(0);
  const redo = page.getByRole("button", { name: /^Redo/ });
  for (let n = 0; n < steps; n++) await redo.click();
  await expect(redo).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator("[data-clip]")).toHaveCount(3);

  // Export, cancel, and export again to the end.
  await page.getByRole("button", { name: "Export" }).click();
  await page.getByRole("radio", { name: /2160 × 3840/ }).check();
  await page.getByRole("button", { name: "Choose where to save" }).click();
  await page.getByRole("button", { name: "Cancel the export" }).click();
  await expect(page.getByText("The export was cancelled. No file is left.")).toBeVisible();
  await page.getByRole("button", { name: "Choose where to save" }).click();
  await expect(page.getByText("Your video is ready")).toBeVisible();
  await expect(page.getByText(/video\.mp4$/)).toBeVisible();
  await page.getByRole("button", { name: "Show in folder" }).click();
  expect(await callsOf(page, "startExport")).toEqual([[{ scale: 2 }], [{ scale: 2 }]]);
  expect(await callsOf(page, "showExport")).toHaveLength(1);
});

test("makes a video with the keyboard alone", async ({ page, open }) => {
  await open("sample=none");
  const press = async (...keys: string[]) => {
    for (const key of keys) await page.keyboard.press(key);
  };
  /** Goes on with Tab until something with this name has the focus. */
  const tabTo = async (name: RegExp) => {
    for (let n = 0; n < 40; n++) {
      await press("Tab");
      const focused = await page.evaluate(() => {
        const one = document.activeElement as HTMLInputElement | null;
        return one?.ariaLabel ?? one?.labels?.[0]?.textContent ?? one?.textContent ?? "";
      });
      if (name.test(focused)) return;
    }
    throw new Error(`Tab does not reach ${name}`);
  };
  await tabTo(/^Name/);
  await page.keyboard.type("Summer at sea");
  await tabTo(/^Wide/);
  await press("ArrowRight", "ArrowRight");
  await tabTo(/^Make project/);
  await press("Enter");
  await expect(page.getByText("Square, 1080 × 1080")).toBeVisible();

  await tabTo(/^Import files/);
  await press("Enter");
  await expect(page.getByRole("list", { name: "Files in this project" })).toBeVisible();
  await tabTo(/^Add interview\.mp4 to the timeline/);
  await press("Enter");
  const film = clip(page, /^interview\.mp4/);
  await expect(film).toHaveCount(1);

  // The tabs are one stop, and the arrows go from one to the other.
  await page.getByRole("tab", { name: "Media" }).focus();
  await press("ArrowRight");
  await tabTo(/^Opening title/);
  await press("Enter");
  await expect(clip(page, /^Morning crossing/)).toHaveCount(1);

  // From the timeline into the settings, and back.
  await press("Control+ArrowRight");
  await expect(clip(page, /^Morning crossing/)).toBeFocused();
  await press("Enter");
  await expect(page.getByLabel("Headline")).toBeFocused();
  await press("Control+a");
  await page.keyboard.type("Summer at sea");
  await press("Escape");
  const title = clip(page, /^Summer at sea/);
  await expect(title).toBeFocused();

  // Move it, and trim it to the playhead.
  await press("Alt+Shift+ArrowRight", "Alt+ArrowRight", "Alt+ArrowRight");
  await expect(title).toHaveAccessibleName(/0:00\.12 to 0:04\.12/);
  await press("Home", "Shift+ArrowRight", "Shift+ArrowRight", "q");
  await expect(title).toHaveAccessibleName(/0:00\.20 to 0:04\.12/);

  // Split the film, delete the first part, and close the gap that has the focus then.
  await press("ArrowDown");
  await expect(film).toBeFocused();
  await press("s");
  await expect(film).toHaveCount(2);
  await press("Delete");
  await expect(film).toHaveCount(1);
  await expect(page.getByRole("button", { name: /^Close gap.*Footage$/ })).toBeFocused();
  await press("Enter");
  await expect(film).toHaveAccessibleName(/^interview\.mp4, 0:00\.00 to 0:03\.10/);
  await expect(film).toBeFocused();

  // Undo it all.
  const steps = await countSteps(page);
  for (let n = 0; n < steps; n++) await press("Control+z");
  await expect(page.getByRole("button", { name: "Undo" })).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator("[data-clip]")).toHaveCount(0);
  await press("Control+y", "Control+y");
  await expect(film).toHaveCount(1);

  // Play, and stop again.
  await press("Home", "Space");
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
  await press("Space");
  await expect(page.getByRole("button", { name: "Play" })).toBeVisible();

  await page.getByRole("button", { name: "Export" }).focus();
  await press("Enter");
  await tabTo(/^Choose where to save/);
  await press("Enter");
  await tabTo(/^Cancel the export/);
  await press("Enter");
  await expect(page.getByText("The export was cancelled. No file is left.")).toBeVisible();
  await press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Export" })).toBeFocused();
});
