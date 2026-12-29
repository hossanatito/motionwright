// Projects to try the window with. The pictures are drawn, so that nobody's footage is needed.
import type { FakeProject } from "../src/fake-app.ts";
import type { Clip, Graphic, MediaItem, MediaView, Setting, Track } from "../src/real-app.ts";

interface Sample {
  projects?: FakeProject[];
  views?: (item: MediaItem) => Partial<MediaView>;
}

const RATE = 30;
const HOME = "C:\\Users\\You\\Documents\\MotionWright";
const DAY = 86_400_000;

let count = 0;
/** The same ids each time, so that a test can be read. */
const id = () => `00000000-0000-4000-8000-${String(++count).padStart(12, "0")}`;

export async function makeSample(name: string, pictureWidth: number): Promise<Sample> {
  switch (name) {
    case "launch":
      return {};
    case "none":
      return { projects: [] };
    case "ferry":
      return ferry(pictureWidth, "First ferry");
    case "tall":
      return ferry(pictureWidth, "First ferry, for phones", { width: 1080, height: 1920 });
    case "square":
      return ferry(pictureWidth, "First ferry, for a feed", { width: 1080, height: 1080 });
    case "odd":
      return odd(pictureWidth);
    case "many":
      return many(pictureWidth);
  }
  throw new Error(`There is no sample called ${name}.`);
}

// ---- Parts ----

const clip = (source: Clip["source"], from: number, to: number, more: Partial<Clip> = {}): Clip => {
  const [start, end] = [Math.round(from * RATE), Math.round(to * RATE)];
  return {
    ...{ id: id(), source, start, length: end - start, trimStart: 0, speedPercent: 100 },
    ...{ volumePercent: 100, fadeIn: 0, fadeOut: 0, fit: "cover", transitionIn: null, ...more },
  };
};
const track = (kind: Track["kind"], name: string, clips: Clip[]): Track => ({
  ...{ id: id(), kind, name, muted: false, hidden: false, clips },
});
const video = (name: string, seconds: number, hasAudio = true): MediaItem => ({
  ...{ id: id(), file: `media/${name}`, kind: "video", length: seconds * RATE },
  ...{ width: 1920, height: 1080, hasAudio },
});
const sound = (name: string, seconds: number): MediaItem => ({
  ...{ id: id(), file: `media/${name}`, kind: "audio", length: seconds * RATE, hasAudio: true },
});
const of = ({ id: mediaId }: MediaItem): Clip["source"] => ({ type: "media", mediaId });

const text = (name: string, words: string): Setting => ({
  ...{ id: name.toLowerCase().replace(" ", "-"), label: name, group: "text", type: "text" },
  ...{ default: words, maxLength: 80 },
});
const colour = (name: string, value: string): Setting => ({
  ...{ id: name.toLowerCase().replace(" ", "-"), label: name, group: "colour", type: "colour" },
  default: value,
});
const FONT: Setting = {
  ...{ id: "font", label: "Font", group: "font", type: "font", default: "Figtree" },
};
function graphic(name: string, seconds: number, ...lines: [string, string][]): Graphic {
  const settings = [
    ...lines.map(([label, words]) => text(label, words)),
    FONT,
    ...[colour("Text colour", "#FFF6E6"), colour("Accent colour", "#FFD58A")],
    colour("Shadow colour", "#1D3346"),
  ];
  return {
    ...{ formatVersion: 1, id: id(), name, engine: { id: "hyperframes", version: "0.1.0" } },
    ...{ length: seconds * RATE, settings, values: {}, editedByHand: [] },
  };
}
const drawn = ({ id: graphicId }: Graphic): Clip["source"] => ({ type: "graphic", graphicId });

const document = (
  name: string,
  tracks: Track[],
  media: MediaItem[],
  graphics: Graphic[],
  size = { width: 1920, height: 1080 },
): FakeProject => ({
  folder: `${HOME}\\${name.replace(/[<>:"/\\|?*]/g, "")}`,
  openedAt: Date.now(),
  project: {
    ...{ formatVersion: 1, id: id(), name, frameRate: { num: RATE, den: 1 } },
    sizes: [{ id: "size", ...size }],
    ...{ tracks, media },
  },
  graphics,
});

// ---- The projects ----

const HEADLINE: [string, string] = ["Headline", "Morning crossing"];
const SECOND_LINE: [string, string] = ["Second line", "Six o’clock, the first boat out"];

async function ferry(
  pictureWidth: number,
  name: string,
  size?: { width: number; height: number },
): Promise<Sample> {
  const [harbour, elin, bay, wake] = [
    ...[video("harbour-wide.mp4", 14, false), video("the-elin.mp4", 22)],
    ...[video("out-of-the-bay.mp4", 31, false), video("wake.mp4", 9, false)],
  ] as const;
  const [tide, voice, voice2] = [
    ...[sound("slow-tide.mp3", 108), sound("captain-voice.wav", 41)],
    sound("captain-voice-2.wav", 12),
  ] as const;
  const title = graphic("Opening title", 5, HEADLINE, SECOND_LINE);
  const label = graphic(
    "Name label",
    5,
    ["Name", "Captain of the Elin"],
    ["Role", "Ingrid Solheim"],
  );
  const call = graphic("Call-out", 4, ["Text", "40 minutes"]);
  const end = graphic(
    "End card",
    5,
    ["Headline", "All aboard"],
    ["Web address", "elinferry.example"],
  );
  const tracks = [
    track("sound", "Music", [clip(of(tide), 0, 24)]),
    track("sound", "Voice", [clip(of(voice), 6.8, 12.2), clip(of(voice2), 15, 19.4)]),
    track("footage", "Footage", [
      ...[clip(of(harbour), 0, 6.5), clip(of(elin), 6.5, 12.5), clip(of(bay), 14.5, 24)],
    ]),
    track("graphics", "Graphics", [
      clip(drawn(title), 0, 4.5, { fadeIn: 12, fadeOut: 15 }),
      ...[clip(drawn(label), 7, 11), clip(drawn(call), 15.5, 18.5), clip(drawn(end), 20.5, 24)],
    ]),
  ];
  const media = [harbour, elin, bay, wake, tide, voice, voice2];
  const scenes = {
    [harbour.id]: "wide",
    [elin.id]: "ferry",
    [bay.id]: "hills",
    [wake.id]: "water",
  };
  const others = [
    ...[
      { name: "Lighthouse keepers", days: 1 },
      { name: "Elin, winter timetable", days: 4 },
    ],
    ...[
      { name: "Herring festival", days: 23, missing: true },
      { name: "Test", days: 61 },
    ],
  ].map(({ name, days, missing = false }) => ({
    ...document(name, [], [], []),
    ...{ openedAt: Date.now() - days * DAY, missing },
  }));
  return {
    projects: [document(name, tracks, media, [title, label, call, end], size), ...others],
    views: await viewsOf(media, scenes, pictureWidth),
  };
}

/** Names and words that a window can trip over. */
async function odd(pictureWidth: number): Promise<Sample> {
  const long =
    "a very long file name that somebody gave to the footage of the crossing on a Tuesday, take 2.mp4";
  const film = video(long, 20);
  const html = video("<img src=x onerror=alert(1)>.mp4".replaceAll("<", "‹").replace(">", "›"), 20);
  const arabic = sound("العبور الأول في الصباح.mp3", 60);
  const eighty = "Twelve boats, forty minutes, one very cold morning and nobody who wants to leave";
  const graphics = [
    graphic("Opening title", 5, ["Headline", eighty], ["Second line", "👩‍👩‍👧‍👦 ⛴️ 🇳🇴 🌊"]),
    graphic("Opening title", 5, ["Headline", "العبور الأول في الصباح"], ["Second line", ""]),
    graphic("Name label", 5, ["Name", "<b>Bold</b> & <script>alert(1)</script>"], ["Role", ""]),
    graphic("Call-out", 5, ["Text", "👩‍👩‍👧‍👦".repeat(11)]),
  ];
  const tracks = [
    track("sound", "موسيقى", [clip(of(arabic), 0, 20)]),
    track("footage", "Footage from the camera on the bridge", [
      ...[clip(of(film), 0, 10), clip(of(html), 10, 20)],
    ]),
    track(
      ...(["graphics", "<i>Titles</i> 🚢"] as const),
      graphics.map((one, n) => clip(drawn(one), n * 5, n * 5 + 5)),
    ),
  ];
  const media = [film, html, arabic];
  const name =
    "Our crossing 🚢 <b>العبور</b> with a name that goes on for much longer than it should";
  return {
    projects: [document(name, tracks, media, graphics)],
    views: await viewsOf(media, { [film.id]: "wide", [html.id]: "ferry" }, pictureWidth),
  };
}

/** Five hundred clips, to see that the timeline stays smooth. */
async function many(pictureWidth: number): Promise<Sample> {
  const media = [video("harbour-wide.mp4", 14), video("the-elin.mp4", 22), sound("tide.mp3", 108)];
  const [harbour, elin, tide] = media as [MediaItem, MediaItem, MediaItem];
  const graphics = Array.from({ length: 125 }, (_, n) =>
    graphic("Name label", 5, ["Name", `Person number ${n + 1}`]),
  );
  const row = (source: (n: number) => Clip["source"]) =>
    Array.from({ length: 125 }, (_, n) => clip(source(n), n * 4, n * 4 + (n % 5 ? 4 : 3)));
  const tracks = [
    track(
      "sound",
      "Music",
      row(() => of(tide)),
    ),
    track(
      "footage",
      "Footage",
      row((n) => of(n % 2 ? harbour : elin)),
    ),
    track(
      "footage",
      "Footage 2",
      row((n) => of(n % 2 ? elin : harbour)),
    ),
    track(
      "graphics",
      "Graphics",
      row((n) => drawn(graphics[n] as Graphic)),
    ),
  ];
  const scenes = { [harbour.id]: "wide", [elin.id]: "ferry" };
  return {
    projects: [document("Five hundred clips", tracks, media, graphics)],
    views: await viewsOf(media, scenes, pictureWidth),
  };
}

// ---- Drawing ----

/** A strip has a picture only every five seconds here, as those of long videos do. */
const [EVERY, COLUMNS] = [5 * RATE, 4];

async function viewsOf(media: MediaItem[], scenes: Record<string, string>, width: number) {
  const views = new Map<string, Partial<MediaView>>();
  for (const [n, item] of media.entries()) {
    const seconds = (item.length ?? 0) / RATE;
    const peaksUrl = item.hasAudio ? drawPeaks(seconds, 0.7 + n * 0.3) : null;
    const scene = scenes[item.id];
    if (!scene) views.set(item.id, { peaksUrl });
    else {
      const url = await drawStrip(scene, Math.ceil((item.length ?? 1) / EVERY), width);
      const strip = { url, everyFrames: EVERY, width, height: (width * 9) / 16 };
      views.set(item.id, { peaksUrl, strip });
    }
  }
  return (item: MediaItem) => views.get(item.id) ?? {};
}

const BOXES: Record<string, [x: number, y: number, width: number, height: number]> = {
  wide: [0, 0, 1600, 900],
  ferry: [560, 330, 640, 360],
  hills: [900, 250, 560, 315],
  water: [100, 560, 480, 270],
};

async function drawStrip(scene: string, pictures: number, width: number): Promise<string> {
  const height = (width * 9) / 16;
  const [x, y, across, down] = BOXES[scene] ?? [0, 0, 1600, 900];
  const image = new Image();
  image.src = `data:image/svg+xml,${encodeURIComponent(harbour([x, y, across, down], width))}`;
  await image.decode();
  const canvas = window.document.createElement("canvas");
  canvas.width = Math.min(pictures, COLUMNS) * width;
  canvas.height = Math.ceil(pictures / COLUMNS) * height;
  const context = canvas.getContext("2d");
  for (let n = 0; n < pictures; n++) {
    context?.drawImage(image, (n % COLUMNS) * width, Math.floor(n / COLUMNS) * height);
  }
  const { promise, resolve } = Promise.withResolvers<Blob | null>();
  canvas.toBlob(resolve, "image/jpeg", 0.9);
  const blob = await promise;
  return blob ? URL.createObjectURL(blob) : "";
}

/** A harbour at dusk. */
function harbour(box: number[], width: number): string {
  const windows = (n: number, x: number, step: number, rest: string) =>
    Array.from(
      { length: n },
      (_, i) => `<rect x="${x + i * step}" ${rest} rx="2" fill="#ffd58a"/>`,
    );
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${(width * 9) / 16}" viewBox="${box.join(" ")}"><defs>
<linearGradient id="s" x2="0" y2="1"><stop offset="0" stop-color="#2c4a63"/><stop offset=".55" stop-color="#8a8f9c"/><stop offset=".8" stop-color="#e0a98a"/><stop offset="1" stop-color="#f0c7a0"/></linearGradient>
<linearGradient id="w" x2="0" y2="1"><stop offset="0" stop-color="#c79a86"/><stop offset=".25" stop-color="#6d7a88"/><stop offset="1" stop-color="#1d3346"/></linearGradient>
<filter id="b"><feGaussianBlur stdDeviation="2.2"/></filter><filter id="r" x="0" y="0" width="1" height="1"><feTurbulence type="fractalNoise" baseFrequency=".008 .11" numOctaves="3" seed="4"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 .86  0 0 0 0 .76  1.7 0 0 0 -.78"/></filter></defs>
<rect width="1600" height="560" fill="url(#s)"/><circle cx="1130" cy="452" r="46" fill="#ffe3bd" filter="url(#b)"/>
<g filter="url(#b)"><path d="M0 470 180 420 340 455 520 395 760 470 980 430 1200 478 1400 425 1600 465V560H0Z" fill="#5f6d80"/><path d="M0 520 240 480 460 525 700 500 1010 535 1300 500 1600 530V565H0Z" fill="#3f5166"/></g>
<rect y="555" width="1600" height="345" fill="url(#w)"/><rect y="555" width="1600" height="345" filter="url(#r)" opacity=".55"/><path d="M1085 560H1175L1230 900H1010Z" fill="#ffdcb0" opacity=".25" filter="url(#b)"/>
<g transform="translate(640 455)"><path d="M0 92H470L440 150H40Z" fill="#e9e4da"/><path d="M12 116H458L440 150H40Z" fill="#a33f35"/><path d="M60 50H400V92H60Z" fill="#f4efe6"/><path d="M110 14H330V50H110Z" fill="#e4ddd0"/><path d="M262-28H306V14H262Z" fill="#a33f35"/><path d="M150-14H222V14H150Z" fill="#f4efe6"/>
${windows(11, 78, 28, 'y="62" width="17" height="14"').join("")}${windows(6, 126, 32, 'y="25" width="20" height="13"').join("")}<path d="M40 150H440L420 172H70Z" fill="#101d29" opacity=".45"/></g></svg>`;
}

function drawPeaks(seconds: number, seed: number): string {
  const peaks = Uint8Array.from({ length: Math.round(seconds * 100) }, (_, n) => {
    const i = n / 4.5;
    const parts = [Math.sin(i * 0.19 + seed) / 2, Math.sin(i * 0.53 * seed) * 0.3];
    const loud = Math.abs((parts[0] ?? 0) + (parts[1] ?? 0) + Math.sin(i * 1.7 + seed) * 0.2);
    const swell = 0.6 + 0.4 * Math.sin(n / (seconds * 2.3) + seed) * Math.sin(n / (seconds * 0.7));
    return Math.round((loud * 0.85 + 0.08) * swell * 255);
  });
  return URL.createObjectURL(new Blob([peaks]));
}
