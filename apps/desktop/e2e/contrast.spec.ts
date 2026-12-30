// The high contrast colours of Windows. The browser takes all backgrounds and shadows away then, so
// whatever only they had said is gone. These tests look at the picture itself.
//
// Which colours these are is up to the user. All that is sure is that text can be read on its
// background. `Highlight` may be as good as the same as either of them.
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type BrowserContextOptions, expect, type Locator, type Page } from "@playwright/test";
import { test as base, clip, openFirst } from "./tools.ts";

interface Theme {
  name: string;
  background: string;
  text: string;
  /** Chrome's own number for one of the four themes that Windows brings along. */
  pageColours?: number;
  colorScheme?: "light" | "dark";
  /** The system colour that `Highlight` looks like here. */
  highlight?: "Canvas" | "CanvasText";
}
const black = "rgb(0, 0, 0)";
const white = "rgb(255, 255, 255)";
const THEMES: Theme[] = [
  { name: "black on white", background: white, text: black, colorScheme: "light" },
  { name: "white on black", background: black, text: white, colorScheme: "dark" },
  { name: "Aquatic", background: "rgb(32, 32, 32)", text: white, pageColours: 6 },
  { name: "Desert", background: "rgb(255, 250, 239)", text: "rgb(61, 61, 61)", pageColours: 2 },
  { name: "Dusk", background: "rgb(45, 50, 54)", text: white, pageColours: 1 },
  { name: "Night sky", background: black, text: white, pageColours: 3 },
  // What a user can choose, and nearly what "black on white" is on Windows: #37006e beside black.
  { name: "a highlight like the text", background: white, text: black, highlight: "CanvasText" },
  { name: "a highlight like the background", background: white, text: black, highlight: "Canvas" },
];

const test = base.extend<{ theme: Theme }>({
  theme: [THEMES[0] as Theme, { option: true }],
  context: async (
    { theme, browser, playwright, launchOptions, channel, baseURL, viewport },
    use,
    info,
  ) => {
    const options: BrowserContextOptions = { baseURL, viewport, reducedMotion: "reduce" };
    if (theme.pageColours === undefined) {
      const { colorScheme = "light" } = theme;
      const context = await browser.newContext({ ...options, forcedColors: "active", colorScheme });
      const { highlight } = theme;
      if (highlight) {
        await context.route("**/*.css", async (route) => {
          const response = await route.fetch();
          const body = (await response.text()).replace(/\bHighlight\b/gi, highlight);
          await route.fulfill({ response, body });
        });
      }
      await use(context);
      await context.close();
      return;
    }
    // Chrome has the four themes of Windows as a setting, on every system. A browser reads it from
    // its profile when it starts.
    const profile = info.outputPath("profile");
    await mkdir(join(profile, "Default"), { recursive: true });
    const a11y = {
      page_colors: theme.pageColours,
      apply_page_colors_only_on_increased_contrast: false,
    };
    await writeFile(
      join(profile, "Default", "Preferences"),
      JSON.stringify({ settings: { a11y } }),
    );
    const context = await playwright.chromium.launchPersistentContext(profile, {
      ...launchOptions,
      ...options,
      ...(channel ? { channel } : {}),
      forcedColors: null,
      colorScheme: null,
    });
    await use(context);
    await context.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  },
});

type Colour = [number, number, number];

/**
 * The colours along a line through the middle of an element, or `down` pixels below that, from
 * `out` pixels left of it on.
 */
async function across(page: Page, target: Locator, out = 0, down = 0): Promise<Colour[]> {
  const box = await target.boundingBox();
  if (!box) throw new Error("It is not on the screen.");
  const line = {
    x: box.x - out,
    y: Math.round(box.y + box.height / 2) + down,
    width: box.width + out,
  };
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

/** The colour of the pixel right beside an element, in the middle of each of its sides. */
async function lineAround(page: Page, target: Locator): Promise<Record<string, Colour>> {
  const box = await target.boundingBox();
  if (!box) throw new Error("It is not on the screen.");
  const [x, y] = [Math.round(box.x), Math.round(box.y)];
  const [width, height] = [Math.round(box.width), Math.round(box.height)];
  const [middle, centre] = [x + Math.floor(width / 2), y + Math.floor(height / 2)];
  const places = { left: [x - 1, centre], right: [x + width, centre] };
  const others = { top: [middle, y - 1], bottom: [middle, y + height] };
  return page.evaluate(
    async ({ bytes, places }) => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
      if (!context) throw new Error("There is no canvas.");
      context.drawImage(image, 0, 0);
      const at = ([x = 0, y = 0]: number[]) =>
        [...context.getImageData(x, y, 1, 1).data].slice(0, 3) as Colour;
      return Object.fromEntries(Object.entries(places).map(([side, place]) => [side, at(place)]));
    },
    { bytes: [...(await page.screenshot())], places: { ...places, ...others } },
  );
}

/** The system colours for the background and the text, as the page has them. */
async function systemColours(page: Page): Promise<{ background: string; text: string }> {
  return page.evaluate(() => {
    const one = document.createElement("i");
    one.style.cssText = "forced-color-adjust: none; background: Canvas; color: CanvasText";
    document.body.append(one);
    const { backgroundColor, color } = getComputedStyle(one);
    one.remove();
    return { background: backgroundColor, text: color };
  });
}
const colourOf = (css: string) => (css.match(/\d+/g) ?? []).map(Number) as Colour;

/** That the page has the colours it is meant to have, so that no test passes in others. */
async function isShownIn(page: Page, { background, text }: Theme) {
  expect(await systemColours(page)).toEqual({ background, text });
  expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches)).toBe(true);
}

/** The window as it looks now. */
const look = async (page: Page) => (await page.screenshot()).toString("base64");

/**
 * What two pictures of the window have different in an element and up to 6 pixels around it. Only
 * pixels that differ by 3 to 1 count, as WCAG asks. `changed` is all of them. `added` is those that
 * have become like text, less those that have become like the background: words that only moved
 * add nothing. The unit is a line of one pixel around the element.
 */
async function compare(page: Page, target: Locator, before: string, after?: string) {
  const box = await target.boundingBox();
  if (!box) throw new Error("It is not on the screen.");
  const pictures = [before, after ?? (await look(page))];
  const [left, top] = [Math.floor(box.x) - 6, Math.floor(box.y) - 6];
  const [width, height] = [Math.ceil(box.width) + 12, Math.ceil(box.height) + 12];
  const packed = await page.evaluate(
    ({ pictures, left, top, width, height }) =>
      Promise.all(
        pictures.map(async (picture) => {
          const bytes = Uint8Array.from(atob(picture), (one) => one.charCodeAt(0));
          const image = await createImageBitmap(new Blob([bytes]));
          const context = new OffscreenCanvas(width, height).getContext("2d");
          if (!context) throw new Error("There is no canvas.");
          context.drawImage(image, -left, -top);
          // A list of numbers would take the browser seconds to send.
          let text = "";
          for (const byte of context.getImageData(0, 0, width, height).data) {
            text += String.fromCharCode(byte);
          }
          return btoa(text);
        }),
      ),
    { pictures, left, top, width, height },
  );
  const [was, is] = packed.map((one) => Buffer.from(one, "base64"));
  if (!was || !is) throw new Error("There are no pictures.");
  const { background, text } = await systemColours(page);
  const isDark = light(colourOf(background)) < light(colourOf(text));
  let [added, changed] = [0, 0];
  for (let at = 0; at < was.length; at += 4) {
    if (was.readUInt32LE(at) === is.readUInt32LE(at)) continue;
    const [one, other] = [was, is].map((all) => [...all.subarray(at, at + 3)] as Colour);
    if (!one || !other || contrast(one, other) < 3) continue;
    changed++;
    added += light(other) > light(one) === isDark ? 1 : -1;
  }
  const line = 2 * (box.width + box.height);
  return { added: added / line, changed: changed / line };
}

/** The contrast between two pixels that touch, where it is greatest. */
const sharpest = (line: Colour[]) =>
  Math.max(...line.slice(1).map((one, n) => contrast(one, line[n] ?? one)));

for (const theme of THEMES) {
  test.describe(`in high contrast, ${theme.name}`, () => {
    test.use({ theme });

    test("everything keeps its edges", async ({ page, open, theme }) => {
      await open();
      await isShownIn(page, theme);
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

    // A picture that is black would have no edge without it on a black background.
    for (const sample of ["ferry", "tall", "square"]) {
      test(`a line goes around the picture, with the ${sample} sample`, async ({
        page,
        open,
        theme,
      }) => {
        await open(`sample=${sample}`);
        await isShownIn(page, theme);
        await openFirst(page);
        const picture = page.locator(".stage-picture > :first-child");
        for (const [width, height] of [
          [1280, 800],
          [800, 400],
        ] as const) {
          await page.setViewportSize({ width, height });
          // Until the picture has its new place.
          await expect(async () => {
            const lines = await lineAround(page, picture);
            const background = colourOf(theme.background);
            for (const [side, line] of Object.entries(lines)) {
              expect(contrast(line, background), `${side} at ${width} × ${height}`).toBeGreaterThan(
                3,
              );
            }
          }).toPass({ timeout: 10_000 });
        }
      });
    }

    test("what is chosen, focused, set and playing is clear", async ({ page, open, theme }) => {
      await open();
      await isShownIn(page, theme);

      await test.step("the shape of a new project", async () => {
        const tall = page.locator(".shapes label").nth(1);
        const plain = await look(page);
        await tall.click();
        await page.mouse.move(2, 2);
        const chosen = await look(page);
        expect.soft((await compare(page, tall, plain, chosen)).added).toBeGreaterThan(1);
        // A key makes the focus visible.
        await page.keyboard.press("ArrowLeft");
        await page.keyboard.press("ArrowRight");
        await expect(tall.getByRole("radio")).toBeFocused();
        expect.soft((await compare(page, tall, chosen)).added).toBeGreaterThan(1);
      });

      await openFirst(page);
      const timeline = page.getByRole("grid", { name: "Timeline" });
      const settings = page.getByRole("region", { name: "Settings" });
      const title = clip(page, /Name label/);

      await test.step("the playhead", async () => {
        await page.mouse.move(700, 60);
        const before = await look(page);
        // Away from the clips' edges, which have lines of their own.
        await page.locator(".tl-ruler").click({ position: { x: 300, y: 10 } });
        await page.mouse.move(700, 60);
        const playhead = page.locator(".tl-playhead");
        expect.soft((await compare(page, playhead, before)).added).toBeGreaterThan(1);
        expect.soft(sharpest(await across(page, playhead, 4))).toBeGreaterThan(3);
      });

      await test.step("the clip that is chosen, and the one that has the focus", async () => {
        await expect(title).toHaveAttribute("aria-selected", "false");
        const plain = await look(page);
        const before = await across(page, title);
        await title.click();
        await expect(title).toHaveAttribute("aria-selected", "true");
        await page.mouse.move(700, 60);
        const chosen = await look(page);
        expect.soft((await compare(page, title, plain, chosen)).added).toBeGreaterThan(2);
        const [, was = [0, 0, 0]] = before;
        expect.soft(contrast(was, (await across(page, title))[1] ?? was)).toBeGreaterThan(3);

        await page.keyboard.press("Escape");
        await expect(title).toHaveAttribute("aria-selected", "false");
        const focused = await look(page);
        expect.soft((await compare(page, title, plain, focused)).added).toBeGreaterThan(1);
        expect
          .soft((await compare(page, title, chosen, focused)).changed, "not the same mark")
          .toBeGreaterThan(1);
        await page.keyboard.press("Control+ArrowRight");
        await page.keyboard.press("Control+ArrowLeft");
        await expect(title).toHaveAttribute("aria-selected", "true");
        await expect(title).toBeFocused();
        expect.soft((await compare(page, title, chosen)).added, "both at once").toBeGreaterThan(1);
      });

      await test.step("a clip that is chosen, whatever its pictures are", async () => {
        const video = clip(page, /harbour-wide/).first();
        const { text } = await systemColours(page);
        /** How many of the first pixels from its left edge on have the text's colour. */
        const frame = async () => {
          const line = (await across(page, video)).slice(0, 8);
          const end = line.findIndex((one) => contrast(one, colourOf(text)) > 1.5);
          return end < 0 ? line.length : end;
        };
        await expect(video).toHaveAttribute("aria-selected", "false");
        expect.soft(await frame()).toBeLessThan(3);
        await video.click();
        await expect(video).toHaveAttribute("aria-selected", "true");
        await page.mouse.move(700, 60);
        expect.soft(await frame()).toBeGreaterThanOrEqual(3);
      });

      await test.step("a colour", async () => {
        await title.click();
        // A key makes the focus visible, if it is not one with Ctrl.
        await page.keyboard.press("Home");
        const swatch = settings.locator(".swatch").first();
        const value = await swatch.locator("input").inputValue();
        const middle = (await across(page, swatch))[15] ?? [];
        expect(`#${middle.map((part) => part.toString(16).padStart(2, "0")).join("")}`).toBe(value);
        const plain = await look(page);
        await swatch.locator("input").focus();
        expect.soft((await compare(page, swatch, plain)).added).toBeGreaterThan(1);
      });

      await test.step("a slider", async () => {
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
        // The thumb stands out from both halves, and the halves from each other.
        expect.soft(sharpest(line.slice(thumb - 12, thumb + 1))).toBeGreaterThan(3);
        expect.soft(contrast(to, at)).toBeGreaterThan(3);
        expect.soft(contrast(from, to)).toBeGreaterThan(3);
      });

      await test.step("the waves of a sound", async () => {
        const waves = clip(page, /slow-tide/)
          .first()
          .locator("canvas");
        // They are there once their file is read.
        await expect
          .poll(async () => {
            const { background } = await systemColours(page);
            // The middle of the waves, below the name, which every one of them crosses.
            const line = await across(page, waves, 0, 8);
            return line.filter((one) => contrast(one, colourOf(background)) > 3).length;
          })
          // The playhead and the clip's own edges are on this line too.
          .toBeGreaterThan(100);
      });

      await test.step("the tab that is open, and the place where a graphic will be", async () => {
        const tab = page.getByRole("tab", { name: "Graphics" });
        const before = await look(page);
        await tab.click();
        await page.mouse.move(700, 60);
        expect.soft((await compare(page, tab, before)).added).toBeGreaterThan(0.5);

        const [from, to] = [
          await page.locator(".graphic").first().boundingBox(),
          await timeline.boundingBox(),
        ];
        if (!from || !to) throw new Error("It is not on the screen.");
        const empty = await look(page);
        await page.mouse.move(from.x + 20, from.y + 20);
        await page.mouse.down();
        await page.mouse.move(to.x + 600, to.y + 100, { steps: 4 });
        await page.mouse.move(to.x + 700, to.y + 40, { steps: 4 });
        const place = page.locator(".is-ghost");
        await expect(place).toBeVisible();
        expect.soft((await compare(page, place, empty)).added).toBeGreaterThan(1);
        await page.keyboard.press("Escape");
        await page.mouse.up();
      });

      await test.step("the focus, wherever it is", async () => {
        const button = (name: string | RegExp) => page.getByRole("button", { name }).first();
        await title.click();
        await page.keyboard.press("Home");
        await expect(settings.getByRole("slider").first()).toBeVisible();
        await page.evaluate(() => (document.activeElement as HTMLElement).blur());
        const plain = await look(page);
        for (const target of [
          button(/^Export/),
          button("Play"),
          button("Close gap"),
          page.getByRole("tab", { name: "Media" }),
          page.locator(".graphic").first(),
          settings.getByRole("textbox").first(),
          settings.getByRole("slider").first(),
        ]) {
          await target.focus();
          const { added } = await compare(page, target, plain);
          expect.soft(added, String(target)).toBeGreaterThan(1);
        }
        await button("First ferry").focus();
        await page.keyboard.press("Enter");
        const item = page.getByRole("menuitem").nth(1);
        await expect(item).toBeVisible();
        const menu = await look(page);
        await page.keyboard.press("ArrowDown");
        await expect(item).toBeFocused();
        expect.soft((await compare(page, item, menu)).added, "in a menu").toBeGreaterThan(1);
        await page.keyboard.press("Escape");
      });

      await test.step("a clip that is chosen on a track that is off", async () => {
        const shown = clip(page, /Morning crossing/);
        await page.getByRole("button", { name: "Graphics, more" }).focus();
        await page.keyboard.press("Enter");
        await page.getByRole("menuitem", { name: /^Hide/ }).click();
        await expect(page.getByRole("button", { name: "Show Graphics" })).toBeVisible();
        await page.mouse.move(2, 2);
        const plain = await look(page);
        await shown.click();
        await page.mouse.move(2, 2);
        expect.soft((await compare(page, shown, plain)).added).toBeGreaterThan(2);
      });

      await test.step("the size of the finished video", async () => {
        await page.getByRole("button", { name: /^Export/ }).click();
        const twice = page.locator(".export-sizes label").nth(1);
        await page.mouse.move(2, 2);
        const plain = await look(page);
        await twice.click();
        await page.mouse.move(2, 2);
        const chosen = await look(page);
        expect.soft((await compare(page, twice, plain, chosen)).added).toBeGreaterThan(1);
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("ArrowDown");
        await expect(twice.getByRole("radio")).toBeFocused();
        expect.soft((await compare(page, twice, chosen)).added).toBeGreaterThan(1);
      });
    });
  });
}
