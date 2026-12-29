import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openPreview } from "@motionwright/engine-api/conformance";
import { settingProblems } from "@motionwright/engine-api/settings";
import type { Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { hyperframes } from "../src/index.ts";
import {
  faultsIn,
  openStage,
  SHAPES,
  type Shape,
  STARTERS,
  type Stage,
  type StarterId,
  type Values,
} from "./stage.ts";
import { FRAME_RATE, neverCancelled, readPixels } from "./tools.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let stage: Stage;
beforeAll(async () => {
  stage = await openStage();
});
afterAll(() => stage?.close());

/** The settings of the plan, in its order: id, name for people, type, and choices. */
const SETTINGS: Record<StarterId, [string, string, string, string[]?][]> = {
  "opening-title": [
    ["headline", "Headline", "text"],
    ["second-line", "Second line", "text"],
    ["font", "Font", "font"],
    ["text-colour", "Text colour", "colour"],
    ["accent-colour", "Accent colour", "colour"],
    ["position", "Position", "choice", ["left", "centre"]],
  ],
  "name-label": [
    ["name", "Name", "text"],
    ["role", "Role", "text"],
    ["font", "Font", "font"],
    ["text-colour", "Text colour", "colour"],
    ["panel-colour", "Panel colour", "colour"],
    ["side", "Side", "choice", ["left", "right"]],
  ],
  "call-out": [
    ["text", "Text", "text"],
    ["font", "Font", "font"],
    ["text-colour", "Text colour", "colour"],
    ["panel-colour", "Panel colour", "colour"],
    ["corner", "Corner", "choice", ["top-left", "top-right", "bottom-left", "bottom-right"]],
  ],
  "end-card": [
    ["logo", "Logo", "image"],
    ["headline", "Headline", "text"],
    ["web-address", "Web address", "text"],
    ["font", "Font", "font"],
    ["text-colour", "Text colour", "colour"],
    ["background-colour", "Background colour", "colour"],
  ],
};

const FONTS = [
  "Unbounded",
  "Caveat",
  "Courier Prime",
  "Sofia Sans Extra Condensed",
  "Gloock",
  "Cairo",
  "Fredoka",
  "Figtree",
];

/** What people may type. Each goes into every text setting at once, but for the last. */
const WORDS = {
  "the defaults": undefined,
  "80 characters":
    "The long way round the islands, from the first boat at six to the last at eight.",
  "one word of 40 letters": "Donaudampfschifffahrtselektrizitaetenhau",
  emoji: "Six ☀️ on the water 🚢 with the family 👨‍👩‍👧 🎉",
  Arabic: "رحلة الصباح إلى الجزيرة مع أول قارب",
  "an empty second line": "",
};

const EIGHTY_IN_ARABIC =
  "رحلة الصباح الطويلة حول الجزر من أول قارب في السادسة إلى آخر قارب في الثامنة غدا";

/** Letters with marks, by the number of separate pieces of ink that each has. */
const LETTERS = {
  Vietnamese: {
    ế: 3,
    ề: 3,
    ễ: 3,
    ể: 3,
    ệ: 3,
    ấ: 3,
    ầ: 3,
    ậ: 3,
    ắ: 3,
    ằ: 3,
    ẵ: 3,
    ặ: 3,
    ố: 3,
    ồ: 3,
  },
  "Vietnamese, one mark": {
    ộ: 3,
    ớ: 2,
    ờ: 2,
    ợ: 2,
    ứ: 2,
    ả: 2,
    ỉ: 2,
    ỹ: 2,
    ĩ: 2,
    ũ: 2,
    Ế: 3,
    Ộ: 3,
  },
  Polish: { ą: 1, ć: 2, ę: 1, ł: 1, ń: 2, ó: 2, ś: 2, ź: 2, ż: 2 },
  Czech: { č: 2, ď: 1, ě: 2, ň: 2, ř: 2, š: 2, ť: 1, ů: 2, ý: 2, ž: 2 },
  Turkish: { ğ: 2, ı: 1, İ: 2, ş: 1, ü: 3 },
  Romanian: { ă: 2, â: 2, î: 2, ș: 2, ț: 2 },
  "Yoruba and Igbo": {
    ẹ: 2,
    ẹ́: 3,
    ẹ̀: 3,
    ọ: 2,
    ọ́: 3,
    ọ̀: 3,
    ṣ: 2,
    ị: 3,
    ụ: 2,
    ụ́: 3,
    ṅ: 2,
    ǹ: 2,
    m̀: 2,
  },
  French: { é: 2, è: 2, ê: 2, ë: 3, ï: 3, ç: 1, ÿ: 3, Ÿ: 3, œ: 1 },
  German: { ä: 3, ö: 3, ü: 3, ß: 1, Ü: 3, ẞ: 1 },
};

const textsOf = (id: StarterId) =>
  stage.settings[id].flatMap((setting) => (setting.type === "text" ? [setting] : []));

/** The words that must be on the picture: those given, and the defaults of the others. */
const wordsWith = (id: StarterId, values: Values): Values =>
  Object.fromEntries(
    textsOf(id).map((setting) => [setting.id, values[setting.id] ?? setting.default]),
  );

const ALL = STARTERS.flatMap(({ id, seconds }) =>
  (Object.keys(SHAPES) as Shape[]).map((shape) => ({ id, shape, last: seconds * 30 - 1 })),
);
/** The first frame on which nothing may move any more. */
const STILL = 30;

/** The fonts that Chrome has really drawn each of some elements with. */
async function fontsOfEach(page: Page, selector: string) {
  const cdp = await page.createCDPSession();
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector });
  const names = await page.$$eval(selector, (all) =>
    all.map((e) => (e as HTMLElement).dataset.what),
  );
  const each = await Promise.all(
    nodeIds.map(async (nodeId, at) => ({
      what: names[at],
      fonts: (await cdp.send("CSS.getPlatformFontsForNode", { nodeId })).fonts,
    })),
  );
  await cdp.detach();
  return each;
}

/** The fonts that Chrome has really drawn the words of a page with. */
async function fontsUsed(page: Page) {
  const each = await fontsOfEach(page, "[data-var-text]");
  return [...new Map(each.flatMap(({ fonts }) => fonts).map((f) => [f.familyName, f])).values()];
}

describe.each(STARTERS)("$id, as the engine tests ask", ({ id, seconds }) => {
  const length = seconds * 30;

  test("has the length and the settings of the plan, and no problem", () => {
    const { settings, problems, length: found } = stage.descriptions[id] ?? {};
    expect(problems).toEqual([]);
    expect(found).toBe(length);
    expect(settingProblems(stage.settings[id])).toEqual([]);
    expect(
      settings?.map((setting) => [
        setting.id,
        setting.label,
        setting.type,
        ...(setting.type === "choice" ? [setting.options.map(({ value }) => value)] : []),
      ]),
    ).toEqual(SETTINGS[id]);
    for (const text of textsOf(id)) {
      expect(text.default, text.id).toMatch(/\S/);
      expect(text.maxLength, text.id).toBeGreaterThanOrEqual(80);
    }
  });

  test("previews in an isolated page, with nothing from outside its folder", async () => {
    const { ctx, browser, folderOf, root } = stage;
    const size = { width: 640, height: 360 };
    const target = { folder: folderOf(id), projectFolder: root, values: {}, size };
    const prepared = await hyperframes.preparePreview(ctx, { ...target, frameRate: FRAME_RATE });
    const preview = await openPreview(browser, prepared, size);
    try {
      await preview.waitForReady();
      await preview.show(12);
      await preview.waitForShown(12);
      expect(await preview.events()).toEqual([
        { type: "ready", length },
        { type: "shown", frame: 12 },
      ]);
      expect(preview.refused).toEqual([]);
    } finally {
      await preview.close();
    }
  });

  test("draws a frame the same whichever was drawn before it", async () => {
    await stage.withStarter({ id, shape: "square" }, async ({ show, picture }) => {
      await show(9);
      const nine = Buffer.from(await picture());
      await show(length - 1);
      const last = Buffer.from(await picture());
      await show(9);
      expect(nine.equals(last)).toBe(false);
      expect(nine.equals(Buffer.from(await picture()))).toBe(true);
    });
  });

  test("has nothing on its first frame but what is about to turn into view", async () => {
    for (const shape of ["wide", "tall"] as const) {
      await stage.withStarter({ id, shape }, async ({ page, show, picture }) => {
        await show(0);
        const png = Buffer.from(await picture()).toString("base64");
        // The end card has its edge in view from the start, along the bottom.
        const most = id === "end-card" ? 0.1 : 0;
        expect(await page.evaluate(shareDrawn, png), shape).toBeLessThanOrEqual(most);
      });
    }
  });

  test("has the same layout at twice the size, in a still of the plugin's own", async () => {
    const { ctx, folderOf, root } = stage;
    const shape = id === "name-label" ? "tall" : "wide";
    const size = SHAPES[shape];
    const target = { folder: folderOf(id), projectFolder: root, values: {}, size };
    const [once, twice] = await Promise.all(
      ([1, 2] as const).map(async (scale) => {
        const output = join(root, `${id}-${scale}.png`);
        const request = { ...target, scale, frameRate: FRAME_RATE, frame: length - 1, output };
        await hyperframes.still(ctx, request, neverCancelled());
        return readPixels(ctx, output, size.width * scale);
      }),
    );
    if (!once || !twice) throw new Error("no pictures");
    expect([once.height, twice.height]).toEqual([size.height, size.height * 2]);
    let apart = 0;
    let points = 0;
    let empty = 0;
    for (let y = 4; y < size.height; y += 9) {
      for (let x = 4; x < size.width; x += 9) {
        const [small, large] = [once.at(x, y), twice.at(x * 2, y * 2)];
        points++;
        if (small[3] === 0) empty++;
        if (small.some((value, at) => Math.abs(value - (large[at] as number)) > 40)) apart++;
      }
    }
    // Only the edges of letters may differ.
    expect(apart / points).toBeLessThan(0.02);
    // The footage shows through all but the end card, which hides it wholly.
    if (id === "end-card") expect(empty).toBe(0);
    else expect(empty / points).toBeGreaterThan(0.5);
  });
});

test.each(STARTERS)("$id is the same in a ProRes 4444 video as in a still", async ({ id }) => {
  const { ctx, folderOf, root } = stage;
  const size = { width: 640, height: 360 };
  const target = { folder: folderOf(id), projectFolder: root, values: {}, size };
  const [video, picture] = [join(root, `${id}.mov`), join(root, `${id}-in-a-still.png`)];
  // While it opens, so that there are half-lit colours as well.
  const [from, to] = [9, 12];
  const range = { ...target, frameRate: FRAME_RATE, from, to, format: "prores4444" } as const;
  const [{ frames }] = await Promise.all([
    hyperframes.render(ctx, { ...range, output: video }, neverCancelled()),
    hyperframes.still(
      ctx,
      { ...target, frameRate: FRAME_RATE, frame: from, output: picture },
      neverCancelled(),
    ),
  ]);
  expect(frames).toBe(to - from);
  const [moving, still] = await Promise.all(
    [video, picture].map((file) => readPixels(ctx, file, size.width)),
  );
  if (!moving || !still) throw new Error("no pictures");
  expect(moving.height).toBe(size.height);
  let apart = 0;
  let drawn = 0;
  for (let y = 0; y < size.height; y += 2) {
    for (let x = 0; x < size.width; x += 2) {
      const [a, b] = [moving.at(x, y), still.at(x, y)] as [number[], number[]];
      const opacity = b[3] as number;
      if (opacity > 0) drawn++;
      // Colours count for as much as can be seen of them.
      const isApart = a.some((value, at) => {
        const difference = Math.abs(value - (b[at] as number));
        return (at === 3 ? difference : (difference * opacity) / 255) > 24;
      });
      if (isApart) apart++;
    }
  }
  expect(drawn).toBeGreaterThan(500);
  // ProRes loses a little at the edges of letters.
  expect(apart / drawn).toBeLessThan(0.02);
});

test("every letter is drawn whole, by one font, with its marks in their places", async () => {
  await stage.withStarter({ id: "call-out", shape: "square" }, async ({ page, picture }) => {
    const signs = Object.assign({}, ...Object.values(LETTERS)) as Record<string, number>;
    const count = Object.keys(signs).length;
    // Large, as some marks are only a fiftieth of the height of the letters apart, and some systems
    // draw letters a little heavier than others.
    const rows = Math.ceil((FONTS.length * count) / 32);
    await page.setViewport({ width: 32 * 110, height: rows * 110, deviceScaleFactor: 2 });
    await page.evaluate(writeLetters, FONTS, Object.keys(signs));
    const png = Buffer.from(await picture()).toString("base64");
    const misplaced = await page.evaluate(lookAtLetters, png, signs);
    const wrong = [];
    for (const { what, fonts } of await fontsOfEach(page, "b")) {
      if (fonts.length !== 1) wrong.push(`${what}: ${fonts.map((f) => f.familyName).join(" + ")}`);
      // Letters that none of the families has are the computer's, which has them as it has them.
      if (fonts.some((font) => font.isCustomFont)) wrong.push(...(misplaced[what ?? ""] ?? []));
    }
    expect(wrong).toEqual([]);
  });
});

test.each([
  ["an empty name", "opening-title", ""],
  ["a name with quotes", "name-label", 'Ab"c\\'],
  ["a name that would end the line", "call-out", "Figtree; color: red }\n*/"],
  ["the name of a font that is not here", "end-card", "Nobody Has This 7"],
] as const)("%s gives Figtree, and emoji stay", async (_case, id, font) => {
  const text = textsOf(id)[0]?.id ?? "";
  const values = { font, [text]: "Six 🚢" };
  await stage.withStarter({ id, shape: "square", values }, async ({ page, show }) => {
    await show(60);
    const names = (await fontsUsed(page)).map(({ familyName }) => familyName);
    expect(names).toContainEqual(expect.stringMatching(/figtree/i));
    expect(names).toContainEqual(expect.stringMatching(/emoji/i));
    expect(names).toHaveLength(2);
  });
});

describe.concurrent.each(ALL)("$id in the $shape picture", ({ id, shape, last }) => {
  const kind = STARTERS.findIndex((starter) => starter.id === id);
  const turn = Object.keys(SHAPES).indexOf(shape) + kind;

  test.each(Object.entries(WORDS).map(([name, words], at) => ({ name, words, at })))(
    "holds $name",
    async ({ name, words, at }) => {
      const texts = textsOf(id);
      const values: Values = {};
      if (name === "an empty second line") {
        // The call-out has no second line. Without its only one it must draw nothing at all.
        values[(texts[1] ?? texts[0])?.id ?? ""] = "";
      } else if (words !== undefined) {
        for (const text of texts) values[text.id] = words;
      }
      // The defaults are drawn as they are; the others also try every font and choice in turn.
      if (at > 0) {
        values.font = FONTS[(at * 3 + turn) % FONTS.length] as string;
        for (const setting of stage.settings[id]) {
          if (setting.type !== "choice") continue;
          values[setting.id] = setting.options[(at + turn) % setting.options.length]?.value ?? "";
        }
      }

      await stage.withStarter({ id, shape, values }, async ({ page, measure }) => {
        const frames = [];
        for (let frame = STILL; frame < last; frame += 5) frames.push(frame);
        const layouts = await measure(...frames, last);
        const faults = layouts.flatMap(({ frame, layout }) =>
          faultsIn(layout, wordsWith(id, values)).map((fault) => `frame ${frame}: ${fault}`),
        );
        expect(faults, JSON.stringify(values)).toEqual([]);
        expect(
          layouts.map(({ frame }) => frame),
          "the frames on which something has moved",
        ).toEqual([STILL]);

        // Drawn from the fonts that come with the app, so that it looks the same on every computer.
        const fonts = await fontsUsed(page);
        const system = fonts.filter(({ isCustomFont }) => !isCustomFont).map((f) => f.familyName);
        if (name === "emoji") expect(system).toEqual([expect.stringMatching(/emoji/i)]);
        else expect(system, JSON.stringify(values)).toEqual([]);
        if (name === "Arabic") expect(fonts.map((f) => f.familyName)).toContain("Cairo");
      });
    },
  );

  test("is finished after its first second", async () => {
    await stage.withStarter({ id, shape }, async ({ page, show, picture }) => {
      await show(STILL);
      const early = await picture();
      expect(await page.evaluate(unfinished), "what still moves").toEqual([]);
      await show(last);
      const { most, text } = await stage.compare(early, await picture());
      // Where a graphics card paints, as on a Mac, the same letters can come out a level or two
      // apart from one painting to the next. Nobody can see that. Letters that move by a tenth of a
      // pixel change by 30.
      expect(most, `frames ${STILL} and ${last}: ${text}`).toBeLessThanOrEqual(2);
    });
  });
});

test.each(STARTERS)("$id shrinks words to half their size, and only then wraps", async ({ id }) => {
  const sizes = async (words: string) => {
    const values = Object.fromEntries(textsOf(id).map((text) => [text.id, words]));
    return stage.withStarter({ id, shape: "tall", values }, async ({ measure }) => {
      const [drawn] = await measure(STILL);
      return drawn?.layout.texts ?? [];
    });
  };
  const long = WORDS["80 characters"];
  const full = await sizes("Hi");
  const all = [];
  for (let end = 8; end <= long.length; end += 12) all.push(sizes(long.slice(0, end).trim()));
  let shrunk = 0;
  for (const texts of await Promise.all(all)) {
    for (const [at, { setting, fontSize, lines }] of texts.entries()) {
      const share = fontSize / (full[at]?.fontSize ?? 0);
      if (lines > 1) expect(share, `${setting} on ${lines} lines`).toBeCloseTo(0.5, 2);
      else expect(share, `${setting} on one line`).toBeGreaterThanOrEqual(0.499);
      if (lines === 1 && share < 0.95) shrunk++;
    }
  }
  expect(shrunk).toBeGreaterThan(0);
});

test("80 of the widest letters in the widest font still fit", async () => {
  await Promise.all(
    ALL.map(({ id, shape, last }) => {
      const words = "W".repeat(80);
      const values: Values = { font: "Unbounded" };
      for (const text of textsOf(id)) values[text.id] = words;
      return stage.withStarter({ id, shape, values }, async ({ measure }) => {
        for (const { layout } of await measure(last)) {
          expect(faultsIn(layout, wordsWith(id, values)), `${id}, ${shape}`).toEqual([]);
        }
      });
    }),
  );
});

test.each([
  ["opening-title", "Figtree"],
  ["name-label", "Fredoka"],
  ["call-out", "Gloock"],
  ["end-card", "Caveat"],
] as const)("%s in %s draws loose accents as whole letters", async (id, font) => {
  // Czech, Turkish, Romanian, Vietnamese, and Yoruba, of which some letters are never whole.
  const typed = "Příští loď, İğneada, Știință, Tiếng Việt, Ẹ́ ọ̀";
  const drawings: { fonts: string[][]; picture: string }[] = [];
  for (const form of ["NFC", "NFD"]) {
    const words = typed.normalize(form);
    const values = { font, ...Object.fromEntries(textsOf(id).map((text) => [text.id, words])) };
    await stage.withStarter({ id, shape: "wide", values }, async ({ page, show, picture }) => {
      await show(STILL);
      const settings = await page.evaluate(() => {
        const { __hyperframes } = window as unknown as {
          __hyperframes: { getVariables(): Record<string, unknown> };
        };
        return __hyperframes.getVariables();
      });
      expect(settings, "the settings stay as they were typed").toMatchObject(values);
      drawings.push({
        fonts: (await fontsOfEach(page, "[data-var-text]")).map(({ fonts }) =>
          fonts.map((f) => `${f.familyName}: ${f.glyphCount}`).sort(),
        ),
        picture: Buffer.from(await picture()).toString("base64"),
      });
    });
  }
  const [whole, loose] = drawings;
  expect(loose?.fonts).toEqual(whole?.fonts);
  expect(loose?.picture === whole?.picture, "the pictures are the same").toBe(true);
});

// Windows draws them as pairs of letters, which are not as high.
test.each(STARTERS)("lines of country flags do not touch in $id", async ({ id }) => {
  const words = "🇮🇪🇵🇹🇬🇷🇫🇮🇳🇴 ".repeat(8).trim();
  const values = Object.fromEntries(textsOf(id).map((text) => [text.id, words]));
  await stage.withStarter({ id, shape: "tall", values }, async ({ measure }) => {
    for (const { layout } of await measure(STILL)) {
      for (const { setting, lines, collisions } of layout.texts) {
        expect(lines, setting).toBeGreaterThan(1);
        expect(collisions, setting).toEqual([]);
      }
    }
  });
});

test.each(FONTS)("lines with marks above and below do not touch in %s", async (font) => {
  const languages = {
    Vietnamese: "Chuyến phà gỗ đầy ắp Ấm Ế Ỗ gửi quý khách, Ắt Ể Ễ ngày gặp Ấ Ề mùa hạ Ẩ gỡ",
    Yoruba: "Ẹ káàbọ̀ sí ọkọ̀ Ẹ́ Ọ̀ gígùn Ẹ̀gbẹ́ Ọ̀ṣọ́ pẹ̀lú ẹgbẹ́ Ẹ́ Ọ̀ ní ọjọ́ gbogbo Ẹ̀ Ọ́",
    Polish: "ŻÓŁĆ gęślą jaźń, ŚŹĆ Ż gęś pójdź ŃŚ kąpią ŻÓ ĆŚ jąka Ż Ś gęg ŹĆ pą",
  };
  for (const [language, headline] of Object.entries(languages)) {
    const values = { headline, font };
    await stage.withStarter({ id: "opening-title", shape: "tall", values }, async ({ measure }) => {
      for (const { layout } of await measure(STILL)) {
        const [text] = layout.texts;
        expect(text?.lines, language).toBeGreaterThan(1);
        expect(text?.collisions, language).toEqual([]);
      }
    });
  }
});

describe("the end card's logo", () => {
  const draw = async (shape: Shape, logo: string, others: Values = {}) =>
    stage.withStarter({ id: "end-card", shape, values: { ...others, logo } }, async (drawn) => {
      const { measure } = drawn;
      const [{ layout } = { layout: undefined }] = await measure(119);
      if (!layout) throw new Error("nothing was measured");
      expect(faultsIn(layout, wordsWith("end-card", others))).toEqual([]);
      const boxes = [
        ...layout.things.map(({ box }) => box),
        ...layout.texts.flatMap((t) => t.runs),
      ];
      const top = Math.min(...boxes.map((box) => box.top));
      const bottom = Math.max(...boxes.map((box) => box.bottom));
      const height = layout.picture.bottom;
      return { logos: layout.things, above: top / height, below: 1 - bottom / height };
    });

  test.each(Object.keys(SHAPES) as Shape[])(
    "leaves no hole when there is none: %s",
    async (shape) => {
      const { logos, above, below } = await draw(shape, "");
      expect(logos).toEqual([]);
      expect(Math.abs(above - below), `${above} above, ${below} below`).toBeLessThan(0.06);
    },
  );

  test("leaves no hole when its file is broken or empty", async () => {
    await writeFile(join(stage.folderOf("end-card"), "broken.png"), "This is not a picture.");
    await writeFile(join(stage.folderOf("end-card"), "empty.png"), "");
    const [none, ...others] = await Promise.all(
      ["", "broken.png", "empty.png"].map((logo) => draw("square", logo)),
    );
    for (const other of others) expect(other).toEqual(none);
  });

  test.each([
    ["the default words", {}],
    [
      "80 letters in Arabic",
      { headline: EIGHTY_IN_ARABIC, "web-address": EIGHTY_IN_ARABIC, font: "Cairo" },
    ],
    [
      "long words in the widest font",
      {
        headline: "Morning crossings to all of the outer islands, every single day of the summer",
        "web-address":
          "elinferry.example/timetables/summer/outer-islands/morning-crossings/weekday-map",
        font: "Unbounded",
      },
    ],
  ])("shares the height with %s", async (_words, values: Values) => {
    const logos = { upright: [300, 800], "three-by-four": [600, 800], even: [800, 800] };
    for (const [name, [width, height]] of Object.entries(logos)) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fff"/></svg>`;
      await writeFile(join(stage.folderOf("end-card"), `${name}.svg`), svg);
    }
    await Promise.all(
      Object.keys(logos).flatMap((name) =>
        (Object.keys(SHAPES) as Shape[]).map(async (shape) => {
          const { logos: found, above, below } = await draw(shape, `${name}.svg`, values);
          expect(found, `${name}, ${shape}`).toHaveLength(1);
          // As much as the call-out leaves.
          expect(Math.min(above, below), `${name}, ${shape}`).toBeGreaterThan(0.07);
        }),
      ),
    );
  });

  test.each([
    ["wide", 1600, 200],
    ["tall", 200, 1600],
    ["square", 24, 24],
  ])("fits in when it is %s, whatever its size", async (name, width, height) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#fff"/></svg>`;
    await writeFile(join(stage.folderOf("end-card"), `${name}.svg`), svg);
    for (const shape of Object.keys(SHAPES) as Shape[]) {
      const { logos, above, below } = await draw(shape, `${name}.svg`);
      const [{ box } = { box: { left: 0, right: 0, top: 0, bottom: 0 } }] = logos;
      const drawn = { width: box.right - box.left, height: box.bottom - box.top };
      expect(drawn.width / drawn.height, "its proportions").toBeCloseTo(width / height, 1);
      expect(Math.max(drawn.width, drawn.height), "its longer side").toBeGreaterThan(100);
      expect(Math.abs(above - below), `${above} above, ${below} below`).toBeLessThan(0.06);
    }
  });
});

describe("words stay readable", () => {
  test.each([
    ["light words", "#FFF4E0", { white: "#FFFFFF", "a pale sky": "#C9DDEA", black: "#000000" }],
    ["dark words", "#14283A", { white: "#FFFFFF", black: "#000000" }],
    ["words of a middle colour", "#C8553D", { "the same colour": "#C8553D" }],
  ])("the opening title: %s", async (_name, colour, footage) => {
    const values = { "text-colour": colour, "second-line": "" };
    const drawing = { id: "opening-title", shape: "wide", values } as const;
    await stage.withStarter(drawing, async ({ page, show, picture }) => {
      await show(119);
      const png = Buffer.from(await picture()).toString("base64");
      for (const [name, ground] of Object.entries(footage)) {
        // 3 to 1 is what large letters need.
        const contrast = await page.evaluate(edgeContrast, png, ground, colour);
        expect(contrast, `over ${name}`).toBeGreaterThan(3);
      }
    });
  });

  test("the second line, on any accent colour", async () => {
    const accents = ["#FFD27D", "#000000", "#FFFFFF", "#808080", "#1D3B53", "#FF0000", "#00A040"];
    for (const accent of accents) {
      const contrast = await stage.withStarter(
        { id: "opening-title", shape: "wide", values: { "accent-colour": accent } },
        async ({ page, show }) => {
          await show(119);
          return page.evaluate(leafContrast, "second-line");
        },
      );
      expect(contrast, accent).toBeGreaterThan(4.5);
    }
  });

  test.each([
    ["name-label", ["name", "role"]],
    ["call-out", ["text"]],
    ["end-card", ["headline", "web-address"]],
  ] as [StarterId, string[]][])("%s has a ground of its own under all words", async (id, texts) => {
    await stage.withStarter({ id, shape: "wide" }, async ({ page, show }) => {
      await show(89);
      for (const text of texts) {
        expect(await page.evaluate(leafContrast, text), text).toBeGreaterThan(4.5);
      }
    });
  });
});

test.each([
  ["name-label", "panel-colour"],
  ["call-out", "panel-colour"],
  ["end-card", "background-colour"],
] as const)("%s has a see-through second tone if its panel is see-through", async (id, setting) => {
  const values = { [setting]: "#1D3B5380" };
  await stage.withStarter({ id, shape: "square", values }, async ({ page, show, picture }) => {
    await show(89);
    const opacities = await page.evaluate(opacitiesOfPaper);
    expect(opacities.length).toBeGreaterThan(1);
    for (const opacity of opacities) expect(opacity).toBeCloseTo(128 / 255, 1);
    if (id !== "end-card") return;
    // No line is seen where its halves meet.
    const png = Buffer.from(await picture()).toString("base64");
    expect(await page.evaluate(opacitiesAtTheEdge, png)).toEqual([128]);
  });
});

/** Runs in the page. How opaque each surface with a colour of its own is. */
function opacitiesOfPaper(): number[] {
  const context = new OffscreenCanvas(1, 1).getContext("2d") as OffscreenCanvasRenderingContext2D;
  return [...document.querySelectorAll("[data-composition-id] *")].flatMap((element) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = getComputedStyle(element).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const opacity = context.getImageData(0, 0, 1, 1).data[3] as number;
    return opacity ? [opacity / 255] : [];
  });
}

/** Runs in the page. Every opacity there is in the picture's first column. */
async function opacitiesAtTheEdge(png: string): Promise<number[]> {
  const picture = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${png}`)).blob(),
  );
  const context = new OffscreenCanvas(1, picture.height).getContext("2d");
  if (!context) throw new Error("no canvas");
  context.drawImage(picture, 0, 0);
  const { data } = context.getImageData(0, 0, 1, picture.height);
  return [...new Set(data.filter((_value, at) => at % 4 === 3))];
}

/** Runs in the page. The animations and transitions that have not come to their end. */
function unfinished(): string[] {
  return document.getAnimations().flatMap((animation) => {
    const { currentTime, effect } = animation;
    if (Number(currentTime ?? 0) >= Number(effect?.getComputedTiming().endTime)) return [];
    const target = effect instanceof KeyframeEffect ? effect.target : null;
    return [`${target?.id || target?.localName} at ${currentTime} ms`];
  });
}

/** Runs in the page. Writes each letter in each font, in place of the graphic. */
async function writeLetters(fonts: string[], letters: string[]): Promise<void> {
  const stage = document.querySelector("[data-composition-id]") as HTMLElement;
  // What comes after the chosen font is as the graphics have it.
  const others = getComputedStyle(stage).fontFamily.split(",").slice(1).join(",");
  const cells = fonts.flatMap((font) =>
    letters.map((letter) => {
      const cell = document.createElement("div");
      cell.style.font = `500 60px/110px "${font}", ${others}`;
      // Among others, as a browser may choose another file for a letter that is by itself.
      const middle = Object.assign(document.createElement("b"), { textContent: letter });
      middle.dataset.what = `${letter} in ${font}`;
      const words = document.createElement("p");
      words.append("a    ", middle, "    a");
      cell.append(words);
      return cell;
    }),
  );
  const style = document.createElement("style");
  style.textContent = `
    body { display: grid; grid-template-columns: repeat(32, 110px); }
    div { display: grid; justify-content: center; height: 110px; }
    p { margin: 0; color: transparent; white-space: pre; }
    b { font: inherit; color: #000; }`;
  document.head.append(style);
  // HyperFrames has set the size of the graphic on both.
  for (const whole of [document.documentElement, document.body]) {
    whole.style.cssText = "width: auto; height: auto; overflow: visible;";
  }
  document.body.replaceChildren(...cells);
  // Laying them out asks for the files, and one that has come may lead to another.
  do {
    await document.fonts.ready;
    document.body.getBoundingClientRect();
  } while (document.fonts.status === "loading");
}

/**
 * Runs in the page. Counts the separate pieces of ink of each letter, and says which have fewer
 * than they should, or a mark that is not above or below them. Marks that lie on top of each
 * other make one piece.
 */
async function lookAtLetters(png: string, wanted: Record<string, number>) {
  const picture = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${png}`)).blob(),
  );
  const canvas = new OffscreenCanvas(picture.width, picture.height);
  const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
  context.drawImage(picture, 0, 0);
  const wrong: Record<string, string[]> = {};
  for (const letter of document.querySelectorAll("b")) {
    const what = letter.dataset.what ?? "";
    const faults: string[] = [];
    wrong[what] = faults;
    const place = letter.getBoundingClientRect();
    const cell = (letter.closest("div") as Element).getBoundingClientRect();
    // Marks that are beside their letter still belong to it, but nothing of the next cell does.
    const start = Math.max(place.left - 24, cell.left);
    const end = Math.min(place.right + 36, cell.right);
    const [left, top, width, height] = [start, cell.top, end - start, cell.height].map((length) =>
      Math.round(length * devicePixelRatio),
    ) as [number, number, number, number];
    const { data } = context.getImageData(left, top, width, height);
    // At least half covered. The soft edges of two marks can meet, though the marks do not.
    const isInk = (at: number) => (data[at * 4 + 3] ?? 0) > 127;
    const seen = new Uint8Array(width * height);
    const pieces: { size: number; left: number; right: number }[] = [];
    for (let first = 0; first < seen.length; first++) {
      const todo = [first];
      const piece = { size: 0, left: width, right: 0 };
      while (todo.length > 0) {
        const at = todo.pop() as number;
        if (seen[at] || !isInk(at)) continue;
        seen[at] = 1;
        piece.size++;
        piece.left = Math.min(piece.left, at % width);
        piece.right = Math.max(piece.right, at % width);
        todo.push(at - 1, at + 1, at - width, at + width);
      }
      if (piece.size > 0) pieces.push(piece);
    }
    const [base, ...rest] = pieces.sort((a, b) => b.size - a.size);
    if (!base) {
      faults.push(`${what}: nothing`);
      continue;
    }
    // Where marks cross, slivers are left over.
    const marks = rest.filter(({ size }) => size > base.size * 0.04);
    const sign = letter.textContent;
    if (marks.length + 1 < (wanted[sign] ?? 0)) {
      faults.push(`${what}: ${marks.length + 1} pieces, not ${wanted[sign]}`);
    }
    // Czech writes the mark of a "ď" and a "ť" beside it.
    if (/[ďť]/.test(sign)) continue;
    // The dots of an "ï" may lie beside its stem, as it is thin.
    const wide = base.right - base.left;
    const room = wide < 20 * devicePixelRatio ? 15 * devicePixelRatio : wide * 0.1;
    for (const mark of marks) {
      const middle = (mark.left + mark.right) / 2;
      if (middle < base.left - room || middle > base.right + room) {
        faults.push(`${what}: a mark is beside it`);
      }
    }
  }
  return wrong;
}

/**
 * Runs in the page. The contrast of the letters with what is just outside their edges, when the
 * picture lies over footage of one colour. A twentieth of the edges may be worse than this.
 */
async function edgeContrast(png: string, footage: string, colour: string): Promise<number> {
  const bytes = Uint8Array.from(atob(png), (letter) => letter.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const { width, height } = image;
  const context = new OffscreenCanvas(width, height).getContext("2d");
  if (!context) throw new Error("no canvas");
  // First alone, to find the letters; then over the footage, as a viewer sees them.
  context.drawImage(image, 0, 0);
  const alone = context.getImageData(0, 0, width, height).data;
  context.fillStyle = footage;
  context.fillRect(0, 0, width, height);
  context.drawImage(image, 0, 0);
  const seen = context.getImageData(0, 0, width, height).data;

  const wanted = [1, 3, 5].map((at) => Number.parseInt(colour.slice(at, at + 2), 16));
  const isLetter = (x: number, y: number) => {
    const at = (y * width + x) * 4;
    return (
      (alone[at + 3] as number) > 250 &&
      wanted.every((value, part) => Math.abs((alone[at + part] as number) - value) < 6)
    );
  };
  const light = (rgb: number[]) => {
    const [r = 0, g = 0, b = 0] = rgb.map((value) =>
      value <= 10 ? value / 3294.6 : ((value / 255 + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const letters = light(wanted);
  const found: number[] = [];
  // How far outside the letter's edge to look, in pixels: past its smoothed edge, and no further.
  const near = 4;
  for (let y = near; y < height - near; y += 2) {
    for (let x = near; x < width - near; x++) {
      if (isLetter(x, y) || !isLetter(x - near, y) === !isLetter(x + near, y)) continue;
      if (isLetter(x - near + 1, y) || isLetter(x + near - 1, y)) continue;
      const at = (y * width + x) * 4;
      const ground = light([...seen.slice(at, at + 3)]);
      found.push((Math.max(letters, ground) + 0.05) / (Math.min(letters, ground) + 0.05));
    }
  }
  if (found.length < 500) throw new Error(`only ${found.length} edges found`);
  return found.sort((a, b) => a - b)[Math.floor(found.length / 20)] as number;
}

/** Runs in the page. The contrast of some words with the leaf they are on. */
function leafContrast(setting: string): number {
  const context = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  const words = document.querySelector(`[data-var-text="${setting}"]`);
  if (!context || !words) throw new Error(`no ${setting}`);
  const light = (colour: string) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = colour;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, opacity] = context.getImageData(0, 0, 1, 1).data;
    if (opacity !== 255) return undefined;
    const [red = 0, green = 0, blue = 0] = [r, g, b].map((value) =>
      value <= 10 ? value / 3294.6 : ((value / 255 + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const ink = light(getComputedStyle(words).color);
  if (ink === undefined) throw new Error("the words are see-through");
  const { left, right, top, bottom } = words.getBoundingClientRect();
  for (const below of document.elementsFromPoint((left + right) / 2, (top + bottom) / 2)) {
    const ground = light(getComputedStyle(below).backgroundColor);
    if (ground === undefined) continue;
    return (Math.max(ink, ground) + 0.05) / (Math.min(ink, ground) + 0.05);
  }
  return 0;
}

const sourceOf = (id: StarterId) =>
  readFile(new URL(`../templates/${id}/index.html`, import.meta.url), "utf8");

test.each(STARTERS)("$id has nothing that differs from one drawing to the next", async ({ id }) => {
  // Movement is by CSS animations alone, which follow the clock of the page.
  const wrong = /Math\.random|Date\b|performance\.|setTimeout|setInterval|transition|https?:|gsap/i;
  expect((await sourceOf(id)).match(wrong)?.[0]).toBeUndefined();
});

/** Runs in the page. How much of a picture is not see-through, from 0 to 1. */
async function shareDrawn(png: string): Promise<number> {
  const picture = await createImageBitmap(
    await (await fetch(`data:image/png;base64,${png}`)).blob(),
  );
  const canvas = new OffscreenCanvas(picture.width, picture.height);
  const context = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
  context.drawImage(picture, 0, 0);
  const { data } = context.getImageData(0, 0, picture.width, picture.height);
  let drawn = 0;
  for (let at = 3; at < data.length; at += 4) if (data[at]) drawn++;
  return drawn / (data.length / 4);
}

test("the part that all four share is the same in each", async () => {
  const shared = await Promise.all(
    STARTERS.map(
      async ({ id }) =>
        (await sourceOf(id)).match(/\/\/ Shared from here[\s\S]*\/\/ to here\./)?.[0],
    ),
  );
  expect(shared[0]).toMatch(/requestAnimationFrame/);
  expect(new Set(shared).size).toBe(1);
});
