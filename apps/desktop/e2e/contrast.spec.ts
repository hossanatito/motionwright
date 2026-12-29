// The high contrast colours of Windows. The browser takes all backgrounds and shadows away then, so
// whatever only they had said is gone. These tests look at the picture itself.
import { expect, type Locator, type Page } from "@playwright/test";
import { clip, openFirst, test } from "./tools.ts";

test.use({ contextOptions: { forcedColors: "active", reducedMotion: "reduce" } });

type Colour = [number, number, number];

/** The colours along a line through the middle of an element, from `out` pixels left of it on. */
async function across(page: Page, target: Locator, out = 0): Promise<Colour[]> {
  const box = await target.boundingBox();
  if (!box) throw new Error("It is not on the screen.");
  const line = { x: box.x - out, y: Math.round(box.y + box.height / 2), width: box.width + out };
  const picture = await page.screenshot({ clip: { ...line, height: 1 } });
  return page.evaluate(
    async (bytes) => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const context = new OffscreenCanvas(image.width, 1).getContext("2d");
      if (!context) throw new Error("There is no canvas.");
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, 1);
      return Array.from({ length: image.width }, (_, x) => [
        ...data.subarray(x * 4, x * 4 + 3),
      ]) as Colour[];
    },
    [...picture],
  );
}

const light = (colour: Colour) => {
  const [r = 0, g = 0, b = 0] = colour.map((part) => {
    const share = part / 255;
    return share <= 0.04045 ? share / 12.92 : ((share + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: Colour, b: Colour) => {
  const [high = 0, low = 0] = [light(a), light(b)].sort((one, other) => other - one);
  return (high + 0.05) / (low + 0.05);
};
/** How clearly the left edge of an element stands out from what is beside it. */
async function edgeOf(page: Page, target: Locator): Promise<number> {
  const [outside = [0, 0, 0], ...others] = await across(page, target, 4);
  return Math.max(...others.slice(2, 11).map((colour) => contrast(outside, colour)));
}

test("everything keeps its edges in high contrast", async ({ page, open }) => {
  await open();
  await expect(page.getByRole("button", { name: "Make project" })).toBeVisible();
  expect(
    await edgeOf(page, page.getByRole("button", { name: "Open another project" })),
  ).toBeGreaterThan(3);
  expect(await edgeOf(page, page.getByRole("textbox").first())).toBeGreaterThan(3);
  const shapes = page.locator(".shapes label");
  expect(await edgeOf(page, shapes.nth(1))).toBeGreaterThan(3);
  await openFirst(page);
  await clip(page, /Opening title/).click();
  const settings = page.getByRole("region", { name: "Settings" });
  for (const target of [
    page.getByRole("button", { name: "Import files" }),
    settings.getByRole("textbox").first(),
    settings.locator(".swatch").first(),
    page.locator(".tl-clip[aria-selected=false]").first(),
  ]) {
    expect(await edgeOf(page, target), String(target)).toBeGreaterThan(3);
  }
});

test("high contrast shows what is chosen, where the playhead is, and what is set", async ({
  page,
  open,
}) => {
  await open();
  await openFirst(page);
  // Away from the clips' edges, which have lines of their own.
  await page.locator(".tl-ruler").click({ position: { x: 300, y: 10 } });
  const title = clip(page, /Name label/);
  const before = await across(page, title);
  await title.click();
  await expect(title).toHaveAttribute("aria-selected", "true");
  await page.mouse.move(700, 60);
  const [was = [0, 0, 0]] = before;
  expect(contrast(was, (await across(page, title))[1] ?? was)).toBeGreaterThan(1.5);

  const playhead = page.locator(".tl-playhead");
  const shown = await across(page, playhead, 4);
  expect(Math.max(...shown.map((one) => contrast(shown[0] ?? one, one)))).toBeGreaterThan(3);

  const settings = page.getByRole("region", { name: "Settings" });
  const swatch = settings.locator(".swatch").first();
  const value = await swatch.locator("input").inputValue();
  const middle = (await across(page, swatch))[15] ?? [];
  expect(`#${middle.map((part) => part.toString(16).padStart(2, "0")).join("")}`).toBe(value);

  // The thumb stands out from both halves of a slider, and the halves from each other.
  await clip(page, /the-elin/)
    .first()
    .click();
  const slider = settings.getByRole("slider").first();
  await slider.focus();
  await page.keyboard.press("Home");
  for (let n = 0; n < 5; n++) await page.keyboard.press("PageUp");
  const line = await across(page, slider);
  const share = await slider.evaluate(
    (one: HTMLInputElement) =>
      (Number(one.value) - Number(one.min)) / (Number(one.max) - Number(one.min)),
  );
  const thumb = Math.round(6.5 + share * (line.length - 13));
  const [from, at, to] = [line[thumb - 12], line[thumb], line[thumb + 12]];
  if (!from || !at || !to) throw new Error("The thumb is at an end.");
  expect(contrast(from, at)).toBeGreaterThan(1.3);
  expect(contrast(to, at)).toBeGreaterThan(3);
  expect(contrast(from, to)).toBeGreaterThan(3);
});
