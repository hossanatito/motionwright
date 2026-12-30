// Looks at the app's window from outside, as a user does, to find out whether a graphic is really
// seen: before it is rendered, after that, and while it plays. It goes by pictures of the window and
// never by what the app says of itself. `live.ts` does it in the real window, and the desktop's
// tests in Chrome.

/** What is needed of a window, whichever way it is reached. */
export interface AppWindow {
  /** Runs an expression in the page. */
  evaluate(expression: string): Promise<unknown>;
  press(key: string): Promise<void>;
  /** A picture of a part of the window, as a PNG in base64. */
  picture(part: { x: number; y: number; width: number; height: number }): Promise<string>;
  /** Whether the graphic, as it is now, has been rendered. */
  isRendered(): Promise<boolean>;
  /** Called with what came of each look, as soon as it is known. */
  say?(line: string): void;
  /** Called with every picture that something was concluded from. */
  keep?(name: string, picture: string): Promise<void>;
}

const LIMIT_MS = 60_000;
/** A render starts Chrome, and draws and encodes every frame. */
const RENDER_LIMIT_MS = 240_000;
/** The opening title draws its second line on a leaf of this colour. */
const LEAF = [0xff, 0xd2, 0x7d];
/** And its headline in this one. */
const HEADLINE = [0xff, 0xf4, 0xe0];
/** Far less of the picture than either takes up, and far more than any speck. */
const ENOUGH = 0.01;
/** Here all of it is open and at rest. At its first frame, both leaves are seen edge-on. */
const FRAME = 60;
/** A render can overtake a look at the live graphic. Then it is tried with other words. */
const MOST_TRIES = 4;
/** The page and the render draw letters a little differently, at their edges only. */
const MOST_DIFFERENT = 0.02;

interface Look {
  picture: string;
  /** How much of the picture has these colours. */
  leaf: number;
  headline: number;
  /** How much of it is not as in the picture that it was compared with. */
  difference?: number;
}

function wordsOf(look?: Look): string {
  if (!look) return "there was no picture";
  const percent = (share: number) => `${(share * 100).toFixed(2)}%`;
  const seen = `leaf ${percent(look.leaf)}, headline ${percent(look.headline)}`;
  const { difference } = look;
  return difference === undefined ? seen : `${seen}, unlike the live one ${percent(difference)}`;
}

/** Makes a project with an opening title in it. The window shows the start screen. */
export async function addTitle(app: Pick<AppWindow, "evaluate">): Promise<void> {
  await click(app, "button", "Make project");
  await click(app, "[role=tab]", "Graphics");
  await click(app, "button", "Opening title");
  await until("the clip of the graphic", LIMIT_MS, async () =>
    app.evaluate(`document.querySelectorAll("[data-clip]").length === 1`),
  );
}

/** Fails unless an opening title is seen in every state. The window shows the start screen. */
export async function checkSeen(app: AppWindow): Promise<void> {
  await addTitle(app);

  let live: string | undefined;
  for (let tries = 1; ; tries++) {
    live = await seeLive(app);
    if (live) break;
    if (tries === MOST_TRIES) {
      throw new Error(
        "The render was there before each look at the live graphic. Nothing is proved.",
      );
    }
    await changeHeadline(app);
  }

  await until("the render", RENDER_LIMIT_MS, () => app.isRendered());
  // The render takes the page's place while the project stands still.
  await until("the render on the stage", LIMIT_MS, () =>
    app.evaluate(`document.querySelectorAll(".stage-picture iframe").length === 0`),
  );
  await checkStill(app, "rendered", live);
  await checkPlaying(app, "rendered");
}

/**
 * Answers with its picture if all of it was seen before there was a render, and with nothing if the
 * render came first. Fails if it was not seen.
 */
async function seeLive(app: AppWindow): Promise<string | undefined> {
  let picture: string | undefined;
  for (const look of [checkStill, checkPlaying]) {
    let problem: unknown;
    try {
      // The first of them answers with a picture.
      const seen = await look(app, "live");
      picture ??= seen;
    } catch (error) {
      problem = error;
    }
    if (await app.isRendered()) {
      app.say?.("The render was there before this look had ended, so it does not count.");
      return undefined;
    }
    if (problem) throw problem;
  }
  return picture;
}

/** It has to come to rest on the frame that was asked for, and look `like` this if that is given. */
async function checkStill(app: AppWindow, state: string, like?: string): Promise<string> {
  await toStart(app);
  for (let frame = 0; frame < FRAME; frame += 10) await app.press("Shift+ArrowRight");
  let before = "";
  const isRight = async (look: Look) => {
    const isAtRest = before === look.picture;
    before = look.picture;
    if (isAtRest && like) look.difference = await differenceOf(app, like, look.picture);
    return isAtRest && (look.difference ?? 0) < MOST_DIFFERENT;
  };
  const otherwise = `The ${state} graphic is not seen as it should be while it stands still`;
  return untilSeen(app, otherwise, `${state}-still`, isRight);
}

/** At the first frame nothing of it is seen, so what is seen later has come by playing. */
async function checkPlaying(app: AppWindow, state: string): Promise<string> {
  await toStart(app);
  await until(
    `the first frame of the ${state} graphic, where nothing is seen`,
    LIMIT_MS,
    async () => {
      const { leaf, headline } = await look(app);
      return leaf + headline < ENOUGH / 10;
    },
  );
  await click(app, "button", "Play");
  const otherwise = `The ${state} graphic is not seen while it plays`;
  const picture = await untilSeen(app, otherwise, `${state}-playing`);
  // By now it may have come to its end by itself.
  await app.evaluate(`document.querySelector('button[aria-label="Pause"]')?.click()`);
  return picture;
}

async function untilSeen(
  app: AppWindow,
  otherwise: string,
  name: string,
  isRight: (look: Look) => Promise<boolean> = async () => true,
): Promise<string> {
  let last: Look | undefined;
  try {
    await until("it", LIMIT_MS, async () => {
      last = await look(app);
      return last.leaf > ENOUGH && last.headline > ENOUGH && (await isRight(last));
    });
    app.say?.(`${name}: seen (${wordsOf(last)})`);
    return last?.picture ?? "";
  } catch (error) {
    app.say?.(`${name}: NOT seen as it should be (${wordsOf(last)})`);
    throw new Error(`${otherwise}. Of the picture: ${wordsOf(last)}.`, { cause: error });
  } finally {
    if (last) await app.keep?.(name, last.picture);
  }
}

/** Looks for the colours of the graphic in a picture of the stage. */
async function look(app: AppWindow): Promise<Look> {
  const part = await app.evaluate(`(() => {
    const { x, y, width, height } = document.querySelector(".stage-picture").getBoundingClientRect();
    return { x, y, width, height };
  })()`);
  const picture = await app.picture(part as Parameters<AppWindow["picture"]>[0]);
  const colours = JSON.stringify([LEAF, HEADLINE]);
  const [leaf = 0, headline = 0] = (await app.evaluate(
    `(${sharesOf})(${JSON.stringify(picture)}, ${colours})`,
  )) as number[];
  return { picture, leaf, headline };
}

/** How much of two pictures is not the same. */
async function differenceOf(app: AppWindow, one: string, other: string): Promise<number> {
  return Number(await app.evaluate(`(${difference})(${JSON.stringify([one, other])})`));
}

/** Runs in the page. */
async function difference(pictures: string[]): Promise<number> {
  const [one, other] = await Promise.all(
    pictures.map(async (picture) => {
      const bytes = Uint8Array.from(atob(picture), (letter) => letter.charCodeAt(0));
      const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
      context?.drawImage(image, 0, 0);
      return context?.getImageData(0, 0, image.width, image.height).data;
    }),
  );
  if (!one || !other || one.length !== other.length) return 1;
  let count = 0;
  for (let at = 0; at < one.length; at += 4) {
    if ([0, 1, 2].some((n) => Math.abs((one[at + n] ?? 0) - (other[at + n] ?? 0)) > 60)) count++;
  }
  return count / (one.length / 4);
}

/** Runs in the page, which only serves to read the picture that was taken from outside. */
async function sharesOf(picture: string, colours: number[][]): Promise<number[]> {
  const bytes = Uint8Array.from(atob(picture), (letter) => letter.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const context = new OffscreenCanvas(image.width, image.height).getContext("2d");
  if (!context) throw new Error("There is no canvas.");
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, image.width, image.height);
  return colours.map((colour) => {
    let count = 0;
    for (let at = 0; at < data.length; at += 4) {
      if (colour.every((level, n) => Math.abs((data[at + n] ?? 0) - level) <= 8)) count++;
    }
    return count / (data.length / 4);
  });
}

async function toStart(app: AppWindow): Promise<void> {
  // The keys belong to a field while that has the focus.
  await app.evaluate("document.activeElement?.blur()");
  await click(app, "button", "To the start");
  await app.evaluate("document.activeElement?.blur()");
}

async function changeHeadline(app: AppWindow): Promise<void> {
  await app.evaluate(`(() => {
    const field = [...document.querySelectorAll("label")]
      .find((label) => label.innerText.trim() === "Headline")?.control;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  })()`);
  await app.press("x");
}

/** Presses the first thing of this kind whose name begins so. */
export async function click(
  app: Pick<AppWindow, "evaluate">,
  kind: string,
  name: string,
): Promise<void> {
  await until(`"${name}"`, LIMIT_MS, () =>
    app.evaluate(`(() => {
      const nameOf = (one) => one.ariaLabel ?? one.innerText.trim();
      const found = [...document.querySelectorAll(${JSON.stringify(kind)})]
        .find((one) => nameOf(one).startsWith(${JSON.stringify(name)}) && !one.disabled);
      found?.click();
      return found !== undefined;
    })()`),
  );
}

async function until(what: string, limit: number, attempt: () => Promise<unknown>): Promise<void> {
  const end = Date.now() + limit;
  while (!(await attempt())) {
    if (Date.now() > end) throw new Error(`${what} did not come in ${limit / 1000} seconds`);
    await new Promise((done) => setTimeout(done, 50));
  }
}
