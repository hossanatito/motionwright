// What axe-core can find by itself about names, roles and contrast, in the states of the window
// that differ most. That is a small part of what matters: the other tests go through the window by
// keyboard and by the names that a screen reader reads.
import { createRequire } from "node:module";
import { expect, type Page } from "@playwright/test";
import type { AxeResults } from "axe-core";
import { clip, openFirst, test } from "./tools.ts";

const axe = createRequire(import.meta.url).resolve("axe-core/axe.min.js");

/** What is wrong with what the window shows now. */
async function problemsOf(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => "axe" in window))) await page.addScriptTag({ path: axe });
  return page.evaluate(async () => {
    const { run } = (window as unknown as { axe: { run(...of: unknown[]): Promise<AxeResults> } })
      .axe;
    const { violations } = await run(document, {
      runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
      // It minds that a clip's name has commas between the words that are on two lines.
      rules: { "label-content-name-mismatch": { enabled: false } },
    });
    return violations.flatMap(({ id, nodes }) =>
      nodes.map(({ target, failureSummary }) => `${id}: ${target.join(" ")}: ${failureSummary}`),
    );
  });
}

test("the window has no fault that axe-core can find", async ({ page, open }) => {
  const check = async (state: string) => expect(await problemsOf(page), state).toEqual([]);
  await open("sample=ferry&firstLaunch&pace=100000");
  await page.evaluate(() =>
    window.app.send("setupChanged", { state: "failed", reason: "There is no connection." }),
  );
  await expect(page.getByText("There is no connection.")).toBeVisible();
  await check("the set-up that has failed");

  await open();
  await check("the start");
  await openFirst(page);
  await clip(page, /Opening title/).click();
  await check("a graphic's settings");
  await clip(page, /the-elin/).click();
  await check("a video's settings");
  await page.getByRole("tab", { name: "Graphics" }).click();
  await page.getByRole("button", { name: /^Project / }).click();
  await check("the graphics, and an open menu");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Export" }).click();
  await check("the export");
  await page.keyboard.press("Escape");
  await page.evaluate(() => {
    window.app.send("saveChanged", { state: "failed", reason: "The disk is full." });
    window.app.send("helperStatusChanged", { state: "failed", reason: "A file is missing." });
  });
  await expect(page.getByText("A file is missing.")).toBeVisible();
  await check("messages");
  await page.evaluate(() =>
    window.app.send("quitBlocked", { reason: "The disk is full.", stillSaving: false }),
  );
  await expect(page.getByRole("dialog")).toBeVisible();
  await check("the question on leaving");
  await page.getByRole("button", { name: "Go on working" }).click();
  await page.evaluate(() => {
    window.app.send("exportChanged", { state: "rendering", share: 0.5 });
    window.app.send("closing", { attempt: 1 });
  });
  await expect(page.getByRole("button", { name: "Close anyway" })).toBeVisible();
  await check("the question on work under way");
});
