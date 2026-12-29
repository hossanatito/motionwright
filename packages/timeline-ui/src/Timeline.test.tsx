// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type ComponentProps, createRef, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { preview } from "./preview.ts";
import { Timeline, type TimelineHandle } from "./Timeline.tsx";
import type { Clip, EditRequest, Graphic, Project, ProjectState, Track } from "./types.ts";

// jsdom lays nothing out. The timeline is 1112 pixels wide here, of which 112 are for the names,
// and a new project shows 25 seconds, so a frame is 4/3 pixel wide.
const PX = 1000 / 750;
const TOP = { graphics: 30, footage: 85, sound: 150 };

const clip = (id: string, start: number, length: number, source: Clip["source"]): Clip => ({
  ...{ id, source, start, length, trimStart: 0, speedPercent: 100, volumePercent: 100 },
  ...{ fadeIn: 0, fadeOut: 0, fit: "cover", transitionIn: null },
});
const film = { type: "media", mediaId: "film" } as const;
const track = (id: string, kind: Track["kind"], name: string, clips: Clip[]): Track => ({
  ...{ id, kind, name, clips, muted: false, hidden: false },
});

const project = (): Project => ({
  ...{ formatVersion: 1, id: "p", name: "First ferry", frameRate: { num: 30, den: 1 } },
  sizes: [{ id: "16x9", width: 1920, height: 1080 }],
  tracks: [
    track("music", "sound", "Music", [clip("song", 0, 600, { type: "media", mediaId: "song" })]),
    track("footage", "footage", "Footage", [
      clip("one", 0, 150, film),
      clip("two", 150, 150, film),
      clip("three", 390, 90, film),
    ]),
    track("graphics", "graphics", "Graphics", [
      clip("title", 0, 90, { type: "graphic", graphicId: "g" }),
    ]),
  ],
  media: [
    ...[{ id: "film", file: "media/<img>film.mp4", kind: "video", length: 900, hasAudio: true }],
    ...[{ id: "song", file: "media/song.mp3", kind: "audio", length: 900, hasAudio: true }],
  ] as Project["media"],
});
const graphic = {
  ...{ formatVersion: 1, id: "g", name: "Opening title", length: 90, editedByHand: [] },
  engine: { id: "e", version: "1" },
  settings: [{ id: "h", label: "Headline", group: "text", type: "text", default: "Hello" }],
  values: { h: "Morning crossing" },
} as Graphic;

const edits: EditRequest[] = [];
const said: string[] = [];
const timeline = createRef<TimelineHandle>();
let now: Project;
let selection: readonly string[];
let frame: number;
let clockListeners: Set<() => void>;
let replace: (project: Project) => void;

function Bench(props: Partial<ComponentProps<typeof Timeline>> & { start: Project }) {
  const { start, ...others } = props;
  const [project, setProject] = useState(start);
  const [selected, setSelected] = useState<readonly string[]>([]);
  now = project;
  replace = setProject;
  selection = selected;
  const state = { revision: 1, folder: "f", project, graphics: [graphic] } as ProjectState;
  const [clock] = useState(() => ({
    get frame() {
      return frame;
    },
    isPlaying: false,
    onChange(listener: () => void) {
      clockListeners.add(listener);
      return () => void clockListeners.delete(listener);
    },
    seek(to: number) {
      frame = to;
      for (const listener of clockListeners) listener();
    },
  }));
  return (
    <Timeline
      ref={timeline}
      state={state}
      views={{}}
      notes={{}}
      selection={selected}
      onSelect={setSelected}
      waiting={[]}
      clock={clock}
      onEdit={async (make) => {
        const request = make(project);
        if (!request) return false;
        edits.push(request);
        setProject(preview(project, request.edits));
        return true;
      }}
      onHold={() => {}}
      onOpen={() => {}}
      onSay={(text) => said.push(text)}
      {...others}
    />
  );
}

const show = (props: Partial<ComponentProps<typeof Timeline>> = {}, start = project()) =>
  render(<Bench start={start} {...props} />);
const clipNamed = (name: RegExp) => screen.getByRole("gridcell", { name });
/** Where an element of the timeline stands, in pixels from frame 0, whatever its zoom is. */
const leftOf = (element: HTMLElement) => {
  const content = element.closest<HTMLElement>("[role=grid]");
  const [, frames] = /^calc\(var\(--frame\) \* ([\d.]+)\)$/.exec(element.style.left) ?? [];
  return Number(frames) * Number.parseFloat(content?.style.getPropertyValue("--frame") ?? "");
};
const startOf = (id: string) =>
  now.tracks.flatMap(({ clips }) => clips).find((one) => one.id === id)?.start;
const at = (frame: number, row: keyof typeof TOP) => ({
  clientX: 112 + frame * PX,
  clientY: TOP[row] + 10,
});
const down = (target: Element, frame: number, row: keyof typeof TOP, more = {}) =>
  fireEvent.pointerDown(target, { button: 0, ...at(frame, row), ...more });
const move = (target: Element, frame: number, row: keyof typeof TOP, more = {}) =>
  fireEvent.pointerMove(target, { ...at(frame, row), ...more });
const up = (target: Element) => act(async () => void fireEvent.pointerUp(target));

beforeEach(() => {
  edits.length = 0;
  said.length = 0;
  frame = 0;
  clockListeners = new Set();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1112);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1112, 300),
  );
  // There is no real pointer here that could be captured.
  vi.spyOn(HTMLElement.prototype, "setPointerCapture").mockReturnValue(undefined);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("names each clip for a screen reader, with its words, its place and its track", () => {
  show();
  const names = screen.getAllByRole("gridcell").map((cell) => cell.getAttribute("aria-label"));
  expect(names).toContain("Morning crossing, Opening title, 0:00.00 to 0:03.00, Graphics");
  expect(names).toContain("song.mp3, 0:00.00 to 0:20.00, Music");
  expect(screen.getAllByRole("rowheader").map((head) => head.textContent)).toEqual([
    ...["Graphics", "Footage", "Music"],
  ]);
});

test("shows a graphic's words on its clip, and a file's name as text, never as HTML", () => {
  const { container } = show();
  expect(clipNamed(/^Morning/).querySelector("b")?.textContent).toBe("Morning crossing");
  expect(clipNamed(/film.*0:05\.00 to/).textContent).toBe("<img>film.mp4");
  expect(container.querySelectorAll("img")).toHaveLength(0);
});

test("says on a clip what is wrong with it", () => {
  show({ notes: { one: { tone: "problem", text: "The file is missing" } } });
  expect(clipNamed(/^<img>film.*Footage\. The file is missing$/).textContent).toContain(
    "The file is missing",
  );
});

test("dragging a clip sends one edit, when it ends", async () => {
  show();
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  down(three, 400, "footage");
  for (const to of [410, 440, 470, 500]) move(three, to, "footage");
  // It is shown where it would land, but nothing has been sent.
  expect(leftOf(three)).toBeCloseTo(490 * PX, 2);
  expect(edits).toEqual([]);
  await up(three);
  expect(edits.map(({ label }) => label)).toEqual(["Move clip"]);
  expect(startOf("three")).toBe(490);
  expect(said.at(-1)).toBe("Move clip: 0:16.10 to 0:19.10, Footage");
});

test("an edge that comes near another snaps to it, unless Alt is held", async () => {
  show();
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  down(three, 400, "footage");
  move(three, 314, "footage");
  expect(leftOf(three)).toBeCloseTo(300 * PX, 2);
  expect(document.querySelector(".tl-guide")).not.toBeNull();
  move(three, 314, "footage", { altKey: true });
  expect(leftOf(three)).toBeCloseTo(304 * PX, 2);
  expect(document.querySelector(".tl-guide")).toBeNull();
});

test("Escape ends a drag without a change", async () => {
  show();
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  down(three, 400, "footage");
  move(three, 600, "footage");
  fireEvent.keyDown(window, { key: "Escape" });
  await up(three);
  expect(edits).toEqual([]);
  expect(leftOf(three)).toBeCloseTo(390 * PX, 2);
});

test("a small tremble while clicking moves nothing", async () => {
  show();
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  down(three, 400, "footage");
  move(three, 401, "footage");
  await up(three);
  expect(edits).toEqual([]);
  expect(selection).toEqual(["three"]);
});

test("dragging an edge trims, also when the pointer is quicker than the drawing", async () => {
  show();
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  const edge = three.querySelector("[data-edge=end]") as Element;
  await act(async () => {
    down(edge, 479, "footage");
    move(edge, 439, "footage");
    fireEvent.pointerUp(edge);
  });
  expect(edits.map(({ label }) => label)).toEqual(["Trim clip"]);
  expect(clipNamed(/0:13\.00 to 0:14\.20/)).toBeDefined();
});

test("clicks choose clips, with Ctrl or Shift several", async () => {
  show();
  const click = async (target: Element, frame: number, more = {}) => {
    down(target, frame, "footage", more);
    await up(target);
  };
  const [one, two] = [clipNamed(/0:00\.00 to 0:05\.00/), clipNamed(/0:05\.00 to 0:10\.00/)];
  await click(one, 50);
  await click(two, 200, { ctrlKey: true });
  expect(selection).toEqual(["one", "two"]);
  expect(one.getAttribute("aria-selected")).toBe("true");
  await click(one, 50, { shiftKey: true });
  expect(selection).toEqual(["two"]);
  // An empty place chooses nothing, and puts the playhead there.
  await click(screen.getByRole("grid"), 330);
  expect(selection).toEqual([]);
  expect(frame).toBe(330);
});

test("closes a gap with its button", async () => {
  show();
  const button = screen.getByRole("button", { name: "Close gap, 0:10.00 to 0:13.00, Footage" });
  await act(async () => void fireEvent.click(button));
  expect(edits.map(({ label }) => label)).toEqual(["Close gap"]);
  expect(startOf("three")).toBe(300);
  expect(document.activeElement).toBe(clipNamed(/0:10\.00 to 0:13\.00/));
});

test("steps from clip to clip and to gaps, with one Tab stop", () => {
  show();
  const step = (...directions: ("left" | "right" | "up" | "down")[]) => {
    for (const direction of directions) act(() => timeline.current?.step(direction));
    return document.activeElement?.getAttribute("aria-label");
  };
  expect(step("right")).toMatch(/^Morning crossing/);
  expect(step("down")).toMatch(/0:00\.00 to 0:05\.00, Footage/);
  expect(selection).toEqual(["one"]);
  expect(step("right", "right")).toMatch(/^Close gap/);
  expect(selection).toEqual([]);
  expect(step("right")).toMatch(/0:13\.00 to 0:16\.00/);
  expect(step("right")).toMatch(/0:13\.00 to 0:16\.00/);
  expect(step("down")).toMatch(/^song/);
  expect(document.querySelectorAll(".tl [tabindex='0']")).toHaveLength(1);
});

test("nudges that follow each other are one edit, and stop at a neighbour", async () => {
  vi.useFakeTimers();
  show();
  act(() => timeline.current?.focus("three"));
  for (const by of [-10, -10, 1]) act(() => timeline.current?.nudge(by));
  expect(clipNamed(/0:12\.11 to/)).toBeDefined();
  expect(edits).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(edits).toHaveLength(1);
  expect(startOf("three")).toBe(371);
  // Pushing on against the clip before adds nothing that has to be taken back again.
  for (const by of [-60, -60, -60, 1]) act(() => timeline.current?.nudge(by));
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(startOf("three")).toBe(301);
});

test("the clips wait for a nudge no longer when something else is done", async () => {
  vi.useFakeTimers();
  show();
  act(() => timeline.current?.focus("three"));
  act(() => timeline.current?.nudge(5));
  await act(async () => timeline.current?.settle());
  expect(startOf("three")).toBe(395);
});

test("tells where something from outside would land", () => {
  show();
  const thing = { name: "Call-out", kinds: ["graphics"], length: 90 } as const;
  const { clientX, clientY } = at(50, "footage");
  let place: unknown;
  // It is held over the footage, but can only go on the graphics. The nearest free place counts.
  act(() => {
    place = timeline.current?.hover(thing, clientX, clientY);
  });
  expect(place).toEqual({ trackId: "graphics", start: 90 });
  expect(document.querySelector(".is-ghost")?.textContent).toBe("Call-out");
  act(() => {
    place = timeline.current?.hover(thing, 5000, clientY);
  });
  expect(place).toBeUndefined();
  expect(document.querySelector(".is-ghost")).toBeNull();
});

test("draws only the clips in and near the view, and always the one with the focus", () => {
  const long = project();
  long.tracks.push(
    track(
      ...(["many", "footage", "More footage"] as const),
      Array.from({ length: 150 }, (_, n) => clip(`many-${n}`, n * 60, 60, film)),
    ),
  );
  show({}, long);
  const drawn = () =>
    within(screen.getAllByRole("row")[0] as HTMLElement).getAllByRole("gridcell").length;
  expect(drawn()).toBe(150);
  act(() => timeline.current?.focus("many-0"));
  for (let n = 0; n < 12; n++) act(() => timeline.current?.zoom("in"));
  expect(drawn()).toBeLessThan(30);
  const scroller = document.querySelector(".tl") as HTMLElement;
  act(() => {
    scroller.scrollLeft = 90_000;
    fireEvent.scroll(scroller);
  });
  expect(drawn()).toBeLessThan(30);
  expect(document.activeElement?.getAttribute("data-clip")).toBe("many-0");
});

test("zooms around the playhead", () => {
  show();
  frame = 300;
  act(() => timeline.current?.zoom("in"));
  const scroller = document.querySelector(".tl") as HTMLElement;
  // It was 400 pixels from the left, and still is.
  expect(300 * PX * 1.5 - scroller.scrollLeft).toBeCloseTo(400);
  act(() => timeline.current?.zoom("fit"));
  expect(leftOf(clipNamed(/0:13\.00 to/))).toBeCloseTo(390 * PX, 5);
});

test("draws a wave anew once the user has stopped zooming, not at each step", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(3000).fill(200)));
  const setTransform = vi.fn();
  const context = { setTransform, fillRect() {} } as unknown as CanvasRenderingContext2D;
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(context as never);
  const views = {
    song: { strip: null, pictureUrl: null, peaksUrl: "http://a/song", preparing: false },
  } as unknown as ComponentProps<typeof Timeline>["views"];
  show({ views });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(setTransform).toHaveBeenCalledTimes(1);
  for (let n = 0; n < 5; n++) {
    act(() => timeline.current?.zoom("in"));
    await act(() => vi.advanceTimersByTimeAsync(50));
  }
  expect(setTransform).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(setTransform).toHaveBeenCalledTimes(2);
});

const scroller = () => document.querySelector(".tl") as HTMLElement;
/**
 * A browser scrolls to whole pixels only, and no further than there is something to see. The clock
 * stands still, because steps with long pauses between them would not be one pinch.
 */
const scrollAsBrowsersDo = () => {
  vi.useFakeTimers();
  const [element, content] = [scroller(), document.querySelector<HTMLElement>(".tl-content")];
  let left = 0;
  const within = (to: number) => {
    const most = Number.parseFloat(content?.style.width ?? "") - element.clientWidth;
    return Math.max(0, Math.min(Math.floor(most), Math.round(to)));
  };
  Object.defineProperty(element, "scrollLeft", {
    get: () => {
      left = within(left);
      return left;
    },
    set: (to: number) => {
      left = within(to);
    },
  });
};
const frameWidth = () =>
  Number.parseFloat(
    document.querySelector<HTMLElement>("[role=grid]")?.style.getPropertyValue("--frame") ?? "",
  );
const pinch = (x: number, deltaY: number) =>
  fireEvent.wheel(scroller(), { ctrlKey: true, clientX: 112 + x, deltaY });
/** The frame under a place in the window. */
const frameAt = (x: number) => (scroller().scrollLeft + x) / frameWidth();

test("zooms around the pointer, however small the steps are", () => {
  show();
  scrollAsBrowsersDo();
  const before = frameAt(700);
  for (let n = 0; n < 100; n++) {
    pinch(700, -2);
    fireEvent.scroll(scroller());
  }
  expect(frameWidth()).toBeCloseTo(PX * 1.004 ** 200, 5);
  expect(Math.abs(frameAt(700) - before) * frameWidth()).toBeLessThan(1);
  for (let n = 0; n < 100; n++) pinch(300, 2);
  expect(Math.abs(frameAt(300) - (before - 400 / (PX * 1.004 ** 200))) * PX).toBeLessThan(1);
});

test.each([300, 700, 1000])("from the opening view, a pinch at %i keeps its place", (x) => {
  show();
  scrollAsBrowsersDo();
  const before = frameAt(x);
  const drift = () => Math.abs(frameAt(x) - before) * frameWidth();
  // The content outgrows the view after 28 steps, so this goes past that place and back again.
  for (const by of [-2, 2]) {
    for (let n = 0; n < 40; n++) {
      pinch(x, by);
      fireEvent.scroll(scroller());
      expect(drift()).toBeLessThan(1);
    }
  }
  expect(frameWidth()).toBeCloseTo(PX, 5);
});

test("a pinch that comes back finds its place, also if it could not be kept meanwhile", () => {
  show();
  scrollAsBrowsersDo();
  for (let n = 0; n < 25; n++) pinch(100, -40);
  scroller().scrollLeft = 200;
  fireEvent.scroll(scroller());
  const before = frameAt(900);
  // There is nothing before the first frame, so the timeline cannot be scrolled that far.
  for (let n = 0; n < 25; n++) pinch(900, 50);
  expect(scroller().scrollLeft).toBe(0);
  for (let n = 0; n < 25; n++) pinch(900, -50);
  expect(Math.abs(frameAt(900) - before) * frameWidth()).toBeLessThan(1);
});

test("a pinch after scrolling keeps what is under the pointer then", () => {
  show();
  scrollAsBrowsersDo();
  for (let n = 0; n < 10; n++) pinch(300, -50);
  scroller().scrollLeft += 500;
  fireEvent.scroll(scroller());
  const before = frameAt(300);
  pinch(300, -50);
  expect(Math.abs(frameAt(300) - before) * frameWidth()).toBeLessThan(1);
});

test("draws once for each step of a pinch, and moves the ruler with one value", () => {
  // The tracks are made each time the timeline is drawn.
  const trackActions = vi.fn(() => null);
  show({ trackActions });
  scrollAsBrowsersDo();
  pinch(700, -2);
  const marks = () => [...document.querySelectorAll<HTMLElement>(".tl-ruler span")];
  const places = marks().map((mark) => mark.style.left);
  expect(places.length).toBeGreaterThan(5);
  trackActions.mockClear();
  for (let n = 0; n < 5; n++) {
    pinch(700, -2);
    fireEvent.scroll(scroller());
  }
  expect(trackActions).toHaveBeenCalledTimes(5 * project().tracks.length);
  expect(marks().map((mark) => mark.style.left)).toEqual(places);
});

test("scrolling after a pinch at the largest zoom brings the clips that are there", () => {
  show();
  scrollAsBrowsersDo();
  for (let n = 0; n < 25; n++) pinch(0, -40);
  const before = screen.queryAllByRole("gridcell").length;
  scroller().scrollLeft = 390 * frameWidth();
  fireEvent.scroll(scroller());
  expect(screen.queryAllByRole("gridcell").length).not.toBe(before);
  expect(clipNamed(/0:13\.00 to/)).toBeDefined();
});

test("follows the size of the window, also after the whole video was asked for twice", () => {
  let resized = () => {};
  const Observer = class {
    constructor(onResize: () => void) {
      resized = onResize;
    }
    observe() {}
    disconnect() {}
  };
  vi.stubGlobal("ResizeObserver", Observer);
  show();
  for (let n = 0; n < 2; n++) act(() => timeline.current?.zoom("fit"));
  Object.defineProperty(scroller(), "clientWidth", { value: 612 });
  act(() => resized());
  expect(frameWidth()).toBeCloseTo(PX / 2, 5);
});

test("snaps by what is near on the screen, whatever the zoom", async () => {
  show();
  act(() => timeline.current?.zoom("in"));
  act(() => timeline.current?.zoom("in"));
  const px = PX * 1.5 * 1.5;
  scroller().scrollLeft = 600;
  fireEvent.scroll(scroller());
  const x = (frame: number) => ({ clientX: 112 + frame * px - 600, clientY: TOP.footage + 10 });
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  fireEvent.pointerDown(three, { button: 0, ...x(400) });
  // Four frames are 12 pixels here, which is out of reach. Two frames are not.
  fireEvent.pointerMove(three, x(314));
  expect(leftOf(three) / px).toBeCloseTo(304);
  fireEvent.pointerMove(three, x(312));
  expect(leftOf(three) / px).toBeCloseTo(300);
  await up(three);
  expect(startOf("three")).toBe(300);
});

test("a gesture that the system breaks off changes nothing", async () => {
  show();
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  down(three, 400, "footage");
  move(three, 600, "footage");
  await act(async () => void fireEvent.pointerCancel(three));
  await up(three);
  expect(edits).toEqual([]);
  expect(leftOf(three)).toBeCloseTo(390 * PX, 2);
});

test("scrolls on while a clip is held at the edge, and takes the clip along", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (draw: FrameRequestCallback) => frames.push(draw));
  const draw = () => act(() => frames.shift()?.(0));
  show();
  act(() => timeline.current?.zoom("in"));
  const px = PX * 1.5;
  scroller().scrollLeft = 200;
  fireEvent.scroll(scroller());
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  const y = TOP.footage + 10;
  const at = (frame: number) => 112 + frame * px - 200;
  fireEvent.pointerDown(three, { button: 0, clientX: at(400), clientY: y });
  fireEvent.pointerMove(three, { clientX: 1100, clientY: y, altKey: true });
  const before = leftOf(three);
  for (let n = 0; n < 3; n++) draw();
  expect(scroller().scrollLeft).toBe(200 + 3 * 14);
  expect(leftOf(three) - before).toBeCloseTo(3 * 14, -0.5);
  // Away from the edge it stops.
  fireEvent.pointerMove(three, { clientX: 700, clientY: y, altKey: true });
  while (frames.length > 0) draw();
  expect(scroller().scrollLeft).toBe(200 + 3 * 14);
  await up(three);
  expect(edits).toHaveLength(1);
});

test("says nothing of a change that was refused", async () => {
  show({ onEdit: async () => false });
  const three = clipNamed(/0:13\.00 to 0:16\.00/);
  down(three, 400, "footage");
  move(three, 500, "footage");
  await up(three);
  const button = screen.getByRole("button", { name: "Close gap, 0:10.00 to 0:13.00, Footage" });
  await act(async () => void fireEvent.click(button));
  expect(said).toEqual([]);
});

test("tells that a nudge is held back, until it is sent", async () => {
  vi.useFakeTimers();
  const onHold = vi.fn();
  show({ onHold });
  act(() => timeline.current?.focus("three"));
  act(() => timeline.current?.nudge(5));
  expect(onHold).toHaveBeenLastCalledWith(true);
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(edits).toHaveLength(1);
  expect(onHold).toHaveBeenLastCalledWith(false);
});

test("draws nothing anew when something else changes", async () => {
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(3000).fill(200)));
  const setTransform = vi.fn();
  const context = { setTransform, fillRect() {} } as unknown as CanvasRenderingContext2D;
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(context as never);
  const views = {
    song: { strip: null, pictureUrl: null, peaksUrl: "http://a/other", preparing: false },
  } as unknown as ComponentProps<typeof Timeline>["views"];
  show({ views });
  await vi.waitFor(() => expect(setTransform).toHaveBeenCalledTimes(1), 30_000);
  // The app answers with a project whose parts are all new objects.
  act(() => replace({ ...structuredClone(now), name: "Second ferry" }));
  await act(async () => {});
  expect(now.name).toBe("Second ferry");
  expect(setTransform).toHaveBeenCalledTimes(1);
});

test("the focus goes to the gap that a clip leaves, and to the timeline when none is left", async () => {
  show();
  act(() => timeline.current?.focus("two"));
  // Only what it was last counts: by now it is the second half of what it was.
  const change = (how: (clips: Clip[]) => Clip[]) =>
    act(() =>
      replace({
        ...now,
        tracks: now.tracks.map((one) =>
          one.id === "footage" ? { ...one, clips: how(one.clips) } : one,
        ),
      }),
    );
  change((clips) =>
    clips.map((one) => (one.id === "two" ? { ...one, start: 280, length: 20 } : one)),
  );
  expect(document.activeElement?.getAttribute("data-clip")).toBe("two");
  change((clips) => clips.filter(({ id }) => id !== "two"));
  expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Close gap, 0:05\.00/);
  change(() => []);
  expect(document.activeElement).toBe(scroller());
});

test("the focus goes to the next track when one is removed with its button", () => {
  show({ trackActions: ({ name }) => <button type="button">{name}, more</button> });
  screen.getByRole("button", { name: "Footage, more" }).focus();
  act(() => replace({ ...now, tracks: now.tracks.filter(({ id }) => id !== "footage") }));
  expect(document.activeElement?.textContent).toBe("Music, more");
});

test("while many clips are in view, a zoom leaves them alone until it rests", () => {
  vi.useFakeTimers();
  const start = project();
  const clips = Array.from({ length: 300 }, (_, n) => clip(`c${n}`, n * 5, 5, film));
  const many = {
    ...start,
    tracks: start.tracks.map((one) => (one.id === "footage" ? { ...one, clips } : one)),
  };
  show({}, many);
  const target = document.querySelector<HTMLElement>("[data-clip=c6]");
  if (!target) throw new Error("the clip is not there");
  act(() => timeline.current?.focus("c6"));
  act(() => void vi.advanceTimersByTime(250));
  const before = leftOf(target);
  const observer = new MutationObserver(() => {});
  observer.observe(screen.getByRole("grid"), { subtree: true, childList: true, attributes: true });
  for (let n = 0; n < 3; n++) act(() => timeline.current?.zoom("in"));
  expect(document.querySelector(".tl-plain canvas")).not.toBeNull();
  expect(observer.takeRecords()).toEqual([]);
  expect(document.activeElement).toBe(target);
  act(() => void vi.advanceTimersByTime(250));
  expect(document.querySelector(".tl-plain")).toBeNull();
  expect(leftOf(target)).toBeCloseTo(before * 1.5 ** 3);

  // What the user presses is looked for only when the clips are in their places.
  act(() => timeline.current?.zoom("in"));
  const placedAt: number[] = [];
  document.elementFromPoint = () => {
    placedAt.push(leftOf(target));
    return target;
  };
  fireEvent.pointerDown(scroller(), { button: 0, clientX: 300, clientY: 100 });
  expect(placedAt[0]).toBeCloseTo(before * 1.5 ** 4);
  expect(selection).toEqual(["c6"]);
  Reflect.deleteProperty(document, "elementFromPoint");
});
