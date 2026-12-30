// What the window shows when something is empty, wrong, late, small or odd.
import { expect, type Page } from "@playwright/test";
import { callsOf, clip, openFirst, projectNow, test } from "./tools.ts";

/** Has the app say that something is wrong with the project that is open. */
const sayProblem = (page: Page, path: string, message: string) =>
  page.evaluate(
    async ([path, message]) => {
      const [latest] = await window.app.recentProjects();
      if (!latest) throw new Error("There is no project.");
      const state = await window.app.openProject(latest.folder);
      const problems = [{ path, message }] as typeof state.problems;
      window.app.send("projectChanged", { ...state, revision: state.revision + 1, problems });
    },
    [path, message] as const,
  );

test("an empty project says how to begin", async ({ page, open }) => {
  await open("sample=none");
  await expect(page.getByText("The projects you make are listed here.")).toBeVisible();
  await page.getByRole("button", { name: "Make project" }).click();
  await expect(page.getByText(/^Bring in video, sound and pictures/)).toBeVisible();
  await expect(page.getByText(/^Import your footage, or add a graphic/)).toBeVisible();
  // There is nothing to export, and the window says why.
  await page.getByRole("button", { name: "Export" }).click();
  await expect(page.getByText(/nothing|empty/i).first()).toBeVisible();
  expect(await callsOf(page, "startExport")).toEqual([]);
});

test("files that are dropped on the window are imported", async ({ page, open }) => {
  await open("sample=none");
  await page.getByRole("button", { name: "Make project" }).click();
  const files = ["C:\\Videos\\harbour.mp4", "C:\\Videos\\tide.mp3"];
  await page.evaluate((files) => window.app.send("filesDropped", files as never), files);
  await expect(
    page.getByRole("list", { name: "Files in this project" }).getByRole("listitem"),
  ).toHaveCount(2);
  expect(await callsOf(page, "importMedia")).toEqual([[files]]);
});

test("a file that is gone is named on its clip, in the list and in the settings", async ({
  page,
  open,
}) => {
  await open();
  await openFirst(page);
  await sayProblem(page, "tracks[2].clips[1].source", "The video the-elin.mp4 is missing.");
  const film = clip(page, /^the-elin\.mp4/);
  await expect(film).toHaveAccessibleName(/The video the-elin\.mp4 is missing\./);
  await film.click();
  await expect(
    page.getByRole("region", { name: "Settings" }).getByText("The video the-elin.mp4 is missing."),
  ).toBeVisible();
  await expect(
    page
      .getByRole("list", { name: "Files in this project" })
      .getByRole("listitem")
      .filter({ hasText: "the-elin.mp4" }),
  ).toContainText(/missing/i);
});

test("a graphic that cannot be drawn says so until it can, and can be tried again", async ({
  page,
  open,
}) => {
  await open("sample=ferry&renderPace=100000000");
  await openFirst(page);
  await expect.poll(async () => (await callsOf(page, "prepareGraphic")).length).toBeGreaterThan(0);
  const { graphics } = await projectNow(page);
  const title = graphics.find(({ name }) => name === "Opening title");
  const send = (event: "graphicFailed" | "graphicRendered", isNew = true) =>
    page.evaluate(
      async ([event, graphicId, isNew]) => {
        const { key } = await window.app.prepareGraphic(graphicId);
        window.app.send(event, {
          ...{ graphicId, key: isNew ? key : "an old key" },
          ...{ reason: "Its font could not be read.", url: "" },
        });
      },
      [event, title?.id ?? "", isNew] as const,
    );
  const shown = clip(page, /^Morning crossing/);
  await send("graphicFailed", false);
  await expect(shown).not.toHaveAccessibleName(/font/);
  await send("graphicFailed");
  await expect(shown).toHaveAccessibleName(/Its font could not be read\./);
  await shown.click();
  const settings = page.getByRole("region", { name: "Settings" });
  await expect(settings.getByText("Its font could not be read.")).toBeVisible();
  const before = (await callsOf(page, "prepareGraphic")).length;
  await settings.getByRole("button", { name: "Try again" }).click();
  expect((await callsOf(page, "prepareGraphic")).length).toBe(before + 1);
  await send("graphicRendered");
  await expect(shown).not.toHaveAccessibleName(/font/);
});

test("a save that fails is told, and work goes on", async ({ page, open }) => {
  await open();
  await openFirst(page);
  await page.evaluate(() =>
    window.app.send("saveChanged", { state: "failed", reason: "The disk is full." }),
  );
  await expect(page.getByRole("alert")).toHaveText(/Not saved\. The disk is full\./);
  await clip(page, /^40 minutes/).click();
  await page.keyboard.press("Delete");
  await expect(clip(page, /^40 minutes/)).toHaveCount(0);
});

test("a change that gets no answer in 15 seconds is told", async ({ page, open }) => {
  await page.clock.install();
  await open();
  await openFirst(page);
  await page.evaluate(() => {
    window.app.applyEdit = () => new Promise(() => {});
  });
  await clip(page, /^40 minutes/).click();
  await page.keyboard.press("Delete");
  const late = page.getByText(/taking longer than it should/);
  await page.clock.runFor(14_000);
  await expect(late).toHaveCount(0);
  await page.clock.runFor(1500);
  await expect(late).toBeVisible();
});

test("a graphic that takes long to make shows its place, and work goes on", async ({
  page,
  open,
}) => {
  await open("sample=ferry&makePace=1500");
  await openFirst(page);
  await page.getByRole("tab", { name: "Graphics" }).click();
  await page.getByRole("button", { name: /^Call-out/ }).click();
  await expect(page.getByText("Making call-out…")).toBeVisible();
  await page.getByRole("button", { name: "Play" }).click();
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
  // There was no room at the playhead, so it has got a track of its own.
  await expect(clip(page, /Call-out, 0:00\.00 to .*, Graphics 2$/)).toBeVisible();
  await expect(page.getByText("Making call-out…")).toHaveCount(0);
});

/** Stops the clock of the page, so that nothing can be sent merely because time goes by. */
async function stopClock(page: Page) {
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
}

test("the keys do nothing to the timeline while the user types", async ({ page, open }) => {
  await page.clock.install();
  await open();
  await openFirst(page);
  await clip(page, /^Morning crossing/).click();
  const headline = page.getByRole("textbox", { name: "Headline" });
  await stopClock(page);
  await headline.fill("");
  await page.keyboard.type("s q w m");
  for (const key of ["Home", "Delete", "ArrowRight", "Backspace", "Space"]) {
    await page.keyboard.press(key);
  }
  await expect(headline).toHaveValue(" q w m");
  expect(await callsOf(page, "applyEdit")).toHaveLength(0);
  await page.keyboard.press("Tab");
  await expect(page.locator("[data-clip]")).toHaveCount(10);
  // All that typing is one change.
  await expect(clip(page, /^\s*q w m, Opening title/)).toHaveCount(1);
  expect(await callsOf(page, "applyEdit")).toHaveLength(1);
});

test("words that were just typed are kept when the user leaves the project", async ({
  page,
  open,
}) => {
  await page.clock.install();
  await open();
  await openFirst(page);
  await clip(page, /^Morning crossing/).click();
  await stopClock(page);
  await page.getByRole("textbox", { name: "Headline" }).fill("Kept after all");
  await expect(page.getByText("Saved", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: /^Project / }).click();
  await page.getByRole("menuitem", { name: "All projects" }).click();
  await page.clock.resume();
  await expect(page.getByRole("button", { name: "Make project" })).toBeVisible();
  await openFirst(page);
  await expect(clip(page, /^Kept after all/)).toBeVisible();
});

test("closing the app sends the words that were just typed first", async ({ page, open }) => {
  await page.clock.install();
  await open();
  await openFirst(page);
  await clip(page, /^Morning crossing/).click();
  await stopClock(page);
  await page.getByRole("textbox", { name: "Headline" }).fill("Kept after all");
  await page.evaluate(() => window.app.send("closing", { attempt: 1 }));
  await page.clock.resume();
  await expect.poll(() => callsOf(page, "readyToClose")).toEqual([[1, null]]);
  expect(await callsOf(page, "applyEdit")).toHaveLength(1);
});

test("a project that is being closed takes nothing more, unless that is refused", async ({
  page,
  open,
}) => {
  await page.clock.install();
  await open();
  await openFirst(page);
  await clip(page, /^Morning crossing/).click();
  const headline = page.getByRole("textbox", { name: "Headline" });
  await headline.focus();
  await page.evaluate(() => {
    window.app.closeProject = () =>
      new Promise((_, refuse) => {
        addEventListener("refuse", () => refuse(new Error("The disk is full.")));
      });
    window.app.quitBlockedShown = async () => {};
  });
  await page.getByRole("button", { name: /^Project / }).click();
  await page.getByRole("menuitem", { name: "All projects" }).click();
  await expect(page.locator(".editor")).toHaveAttribute("inert", "");
  await page.keyboard.type("Cut off");
  await page.clock.runFor(3100);
  const question = page.getByRole("dialog", { name: "The project is still being saved" });
  await expect(question.getByRole("button")).toHaveText(["Close without saving"]);
  // Neither the space bar nor Escape chooses anything.
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  await expect(question).toBeVisible();
  await page.evaluate(() => dispatchEvent(new Event("refuse")));
  await expect(page.getByRole("dialog").getByRole("button")).toHaveCount(3);
  await page.getByRole("button", { name: "Go on working" }).click();
  expect(await callsOf(page, "applyEdit")).toEqual([]);
  // The keyboard is still somewhere in the window, and the words can be changed again.
  await expect(page.locator(":focus")).toHaveCount(1);
  await headline.fill("Kept");
  await expect(clip(page, /^Kept/)).toBeVisible();
});

test("leaving during an export asks first, and the export can go on", async ({ page, open }) => {
  // Each step of the export takes this long, so it is still going on when the user leaves.
  await open("sample=ferry&pace=1000");
  await openFirst(page);
  await page.getByRole("button", { name: "Export", exact: true }).click();
  await page.getByRole("button", { name: "Choose where to save" }).click();
  const exporting = page.getByRole("dialog", { name: "Exporting the video" });
  await exporting.getByRole("button", { name: "Go on working" }).click();
  const leave = async () => {
    await page.getByRole("button", { name: /^Project / }).click();
    await page.getByRole("menuitem", { name: "All projects" }).click();
  };
  await leave();
  const question = page.getByRole("dialog", { name: "The video is still being exported" });
  await expect(question).toContainText(
    "If you close the project now, the export stops, and there will be no video.",
  );
  await expect(question.getByRole("button", { name: "Go on working" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(question).toHaveCount(0);
  expect(await callsOf(page, "closeProject")).toEqual([]);
  // The question goes by itself once the video is there, and the project stays.
  await leave();
  await expect(question).toBeVisible();
  await expect(question).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Export finished" })).toBeVisible();
  expect(await callsOf(page, "closeProject")).toEqual([]);
  await leave();
  await expect(page.getByRole("button", { name: "Make project" })).toBeVisible();
});

test("closing the app during an import asks first, each time", async ({ page, open }) => {
  await open("sample=ferry&pace=2000");
  await openFirst(page);
  await page.evaluate(() => window.app.send("filesDropped", ["C:\\Videos\\harbour.mp4"]));
  await expect(page.getByRole("progressbar", { name: "Import of harbour.mp4" })).toBeVisible();
  await page.evaluate(() => window.app.send("closing", { attempt: 1 }));
  const question = page.getByRole("dialog", { name: "Files are still being added" });
  await expect(question).toContainText(
    "If you close MotionWright now, the files that are not ready yet will not be in your project.",
  );
  await expect.poll(() => callsOf(page, "quitBlockedShown")).toHaveLength(1);
  await page.evaluate(() => window.app.send("closing", { attempt: 2 }));
  await expect.poll(() => callsOf(page, "quitBlockedShown")).toHaveLength(2);
  expect(await callsOf(page, "closeProject", "quitWithoutSaving")).toEqual([]);
  await question.getByRole("button", { name: "Close anyway" }).click();
  await expect.poll(() => callsOf(page, "quitWithoutSaving")).toHaveLength(1);
  expect(await callsOf(page, "closeProject")).toEqual([[false]]);
});

for (const share of [0.6, 0.95]) {
  test(`a slow pinch at ${share} of the opening view keeps its place`, async ({ page, open }) => {
    await open();
    await openFirst(page);
    const box = await page.locator(".tl").boundingBox();
    if (!box) throw new Error("There is no timeline.");
    const x = Math.round(box.x + box.width * share);
    await page.mouse.move(x, box.y + box.height / 2);
    /** The frame under the pointer, and how many pixels wide a frame is. */
    const place = () =>
      page.locator(".tl").evaluate((timeline, x) => {
        const grid = timeline.querySelector<HTMLElement>("[role=grid]");
        const width = Number.parseFloat(grid?.style.getPropertyValue("--frame") ?? "");
        const { left } = timeline.getBoundingClientRect();
        return { frame: (timeline.scrollLeft + x - left - 112) / width, width };
      }, x);
    const before = await place();
    await page.keyboard.down("Control");
    for (let n = 0; n < 100; n++) await page.mouse.wheel(0, -2);
    await page.keyboard.up("Control");
    await expect
      .poll(async () => (await place()).width / before.width)
      .toBeCloseTo(1.004 ** 200, 2);
    const { frame, width } = await place();
    expect(Math.abs(frame - before.frame) * width).toBeLessThan(1.5);
  });
}

for (const way of ["leaving the project", "closing the app"]) {
  test(`${way} keeps what is done while a slow change is waited for`, async ({ page, open }) => {
    await page.clock.install();
    await open();
    await openFirst(page);
    const title = clip(page, /^Morning crossing/);
    await title.click();
    const nameBefore = await title.getAttribute("aria-label");
    await page.evaluate(() => {
      const real = window.app.applyEdit;
      window.app.applyEdit = async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 700));
        return real(request);
      };
    });
    await stopClock(page);
    // Leaving sends the first change, which has no answer for 700 ms.
    await page.getByRole("textbox", { name: "Headline" }).fill("Slow words");
    if (way === "leaving the project") {
      await page.getByRole("button", { name: /^Project / }).click();
      await page.getByRole("menuitem", { name: "All projects" }).click();
    } else await page.evaluate(() => window.app.send("closing", { attempt: 1 }));
    await page.clock.runFor(690);
    await clip(page, /^Slow words/).focus();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(clip(page, /^Slow words/)).not.toHaveAccessibleName(nameBefore ?? "");
    await page.clock.runFor(2000);
    const names = (await page.evaluate(() => window.calls.map(({ name }) => name))).filter((name) =>
      ["applyEdit", "closeProject", "readyToClose"].includes(name),
    );
    const last = way === "leaving the project" ? "closeProject" : "readyToClose";
    expect(names).toEqual(["applyEdit", "applyEdit", last]);
    const kinds = (await callsOf(page, "applyEdit")).map(
      ([request]) => (request as { edits: { type: string }[] }).edits[0]?.type,
    );
    expect(kinds).toEqual(["setGraphicValue", "moveClip"]);
  });
}

test("shows odd names and words as they are, never as HTML", async ({ page, open }) => {
  await open("sample=odd");
  await openFirst(page);
  await expect(page.locator("#root :is(img[src=x], script)")).toHaveCount(0);
  await expect(page.getByText("Bold", { exact: true })).toHaveCount(0);
  await expect(clip(page, /^<b>Bold<\/b> & <script>alert\(1\)<\/script>/)).toBeVisible();
  await expect(clip(page, /^<img src=x onerror=alert\(1\)>\.mp4/)).toBeVisible();
  await expect(clip(page, /^العبور الأول في الصباح, Opening title/)).toBeVisible();
  await expectNoOverflow(page);
});

test("clips are as wide as they are long, however far away they are", async ({ page, open }) => {
  await open("sample=many");
  await openFirst(page);
  const widths = await page
    .locator("[data-clip]")
    .evaluateAll((clips) => clips.map((one) => one.getBoundingClientRect().width));
  expect(widths.length).toBeGreaterThan(400);
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(4);
});

/** Nothing sticks out of the window, and nothing lies on something else it should not. */
async function expectNoOverflow(page: Page) {
  const outside = await page.evaluate(() => {
    const { clientWidth, clientHeight, scrollWidth, scrollHeight } = document.documentElement;
    const found = [...document.querySelectorAll("button, input, select, [role=tab]")]
      .filter((one) => !one.closest(".tl, [hidden]") && one.checkVisibility())
      .filter((one) => {
        const { left, right, width } = one.getBoundingClientRect();
        return width > 1 && (left < -1 || right > clientWidth + 1);
      })
      .map((one) => one.outerHTML.slice(0, 120));
    if (scrollWidth > clientWidth) found.push(`The page is ${scrollWidth} wide.`);
    if (scrollHeight > clientHeight) found.push(`The page is ${scrollHeight} high.`);
    return found;
  });
  expect(outside).toEqual([]);
}

/** How far the edges of the picture are from whole pixels of the screen, at most. */
const offPixels = (page: Page) =>
  page.evaluate(() => {
    const picture = document.querySelector(".stage-picture > :first-child");
    const { left, top, right, bottom } = picture?.getBoundingClientRect() ?? new DOMRect();
    if (right - left < 100) return Infinity;
    const edges = [left, top, right, bottom].map((edge) => edge * devicePixelRatio);
    return Math.max(...edges.map((edge) => Math.abs(edge - Math.round(edge))));
  });

// A live graphic would jump a little when its render takes its place.
for (const sample of ["ferry", "tall", "square"]) {
  test(`the picture lies on whole pixels of the screen, with the ${sample} sample`, async ({
    page,
    open,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(`sample=${sample}`);
    await openFirst(page);
    const screen = await page.context().newCDPSession(page);
    const expectWhole = (when: string) =>
      expect.poll(() => offPixels(page), when).toBeLessThan(0.05);
    for (const deviceScaleFactor of [1, 1.25, 1.5, 1.75]) {
      for (const [width, height] of [
        [1440, 900],
        // Only the scaling changes here, and then only the place.
        ...[[1439, 900] as const, [1438, 901] as const],
        ...[[1337, 777] as const, [1001, 633] as const],
      ] as const) {
        const size = { width, height, deviceScaleFactor, mobile: false };
        await screen.send("Emulation.setDeviceMetricsOverride", size);
        await expectWhole(`${width} × ${height} at a scaling of ${deviceScaleFactor}`);
        // Nothing black lies beside it, or there would be a line at its edge.
        const [area, stage] = await page.evaluate(() =>
          [".stage-picture", ".stage"].map((name) => {
            const element = document.querySelector(name);
            return element && getComputedStyle(element).backgroundColor;
          }),
        );
        expect([area, stage]).toEqual(["rgba(0, 0, 0, 0)", "rgba(0, 0, 0, 0)"]);
      }
    }
  });
}

for (const [width, height] of [
  [1440, 900],
  [1280, 720],
  // 1280 × 720 at 150% scaling.
  [853, 480],
  // The least that the window can be.
  [800, 400],
] as const) {
  for (const sample of ["ferry", "tall", "square"]) {
    test(`the editor is usable at ${width} × ${height}, with the ${sample} sample`, async ({
      page,
      open,
    }) => {
      await page.setViewportSize({ width, height });
      await open(`sample=${sample}`);
      await openFirst(page);
      await expectNoOverflow(page);
      await clip(page, /^Morning crossing/).click();
      const tab = page.getByRole("tab", { name: "Settings" });
      if (width < 1080) await tab.click();
      const headline = page.getByRole("textbox", { name: "Headline" });
      await expect(headline).toBeInViewport({ ratio: 1 });
      await headline.fill("All aboard at last");
      await expect(clip(page, /^All aboard at last/)).toBeInViewport();
      const picture = await page.locator(".stage").boundingBox();
      // To lie on whole pixels, the picture itself may be a little smaller.
      const inside = await page.locator(".stage-picture > :first-child").boundingBox();
      for (const side of ["width", "height"] as const) {
        const rest = (picture?.[side] ?? 0) - (inside?.[side] ?? 0);
        expect(rest, side).toBeGreaterThan(-0.05);
        expect(rest, side).toBeLessThan(18);
      }
      expect(picture?.height).toBeGreaterThan(height / 5);
      expect(picture?.width).toBeGreaterThanOrEqual(height / 6);
      await expect(page.getByRole("button", { name: "Play" })).toBeInViewport({ ratio: 1 });
      await expect(page.getByRole("button", { name: "Export" })).toBeInViewport({ ratio: 1 });
      // The timeline shows the graphics and the footage at once.
      await expect(clip(page, /^harbour-wide/)).toBeInViewport({ ratio: 0.99 });
      await expectNoOverflow(page);
    });
  }
}
