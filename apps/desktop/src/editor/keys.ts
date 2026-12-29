// Which keys do what in the editor.

export type Command =
  | { do: "play" | "start" | "end" | "split" | "delete" | "undo" | "redo" }
  | { do: "zoomIn" | "zoomOut" | "zoomToFit" | "selectAll" | "open" | "leave" | "keys" }
  | { do: "step"; frames: number }
  | { do: "go"; direction: "left" | "right" | "up" | "down"; isMore: boolean }
  | { do: "nudge"; frames: number; tracksUp: number }
  | { do: "startHere" | "endHere" | "moveHere" };

type Press = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/**
 * The letter or digit that a key stands for. Where it writes neither that nor a sign, as on a
 * Russian keyboard, or for the digits on a French one, its place counts.
 */
function letterOf({ key, code }: Pick<Press, "key" | "code">): string {
  if (/^[a-z]$/i.test(key)) return key.toLowerCase();
  const [, place] = /^(?:Key|Digit)([A-Z\d])$/.exec(code) ?? [];
  return place && key.length === 1 && !/^[ -~]$/.test(key) ? place.toLowerCase() : key;
}

const ARROWS = {
  ArrowLeft: { direction: "left", by: -1, up: 0 },
  ArrowRight: { direction: "right", by: 1, up: 0 },
  ArrowUp: { direction: "up", by: 0, up: 1 },
  ArrowDown: { direction: "down", by: 0, up: -1 },
} as const;

export function commandFor(press: Press): Command | undefined {
  const { key, altKey, shiftKey } = press;
  const ctrl = press.ctrlKey || press.metaKey;
  // The right Alt key of many keyboards says that Ctrl is held as well.
  if (ctrl && altKey) return undefined;
  const arrow = ARROWS[key as keyof typeof ARROWS];
  if (arrow) {
    const { direction, by, up } = arrow;
    if (altKey) return { do: "nudge", frames: by * (shiftKey ? 10 : 1), tracksUp: up };
    if (ctrl || by === 0) return { do: "go", direction, isMore: ctrl && shiftKey };
    return { do: "step", frames: by * (shiftKey ? 10 : 1) };
  }
  if (altKey) return undefined;
  const letter = letterOf(press);
  if (ctrl) {
    if (letter === "z") return { do: shiftKey ? "redo" : "undo" };
    if (letter === "y") return { do: "redo" };
    if (letter === "a") return { do: "selectAll" };
    if (key === "+" || key === "=") return { do: "zoomIn" };
    if (key === "-" || key === "_") return { do: "zoomOut" };
    if (letter === "0") return { do: "zoomToFit" };
    return undefined;
  }
  switch (key) {
    case " ":
      return { do: "play" };
    case "Home":
      return { do: "start" };
    case "End":
      return { do: "end" };
    case "Delete":
    case "Backspace":
      return { do: "delete" };
    case "Enter":
      return { do: "open" };
    case "Escape":
      return { do: "leave" };
    case "?":
    case "F1":
      return { do: "keys" };
  }
  switch (letter) {
    case "s":
      return { do: "split" };
    case "q":
      return { do: "startHere" };
    case "w":
      return { do: "endHere" };
    case "m":
      return { do: "moveHere" };
  }
  return undefined;
}

/** What the user can read about the keys. */
export const KEYS: { title: string; keys: [string, string][] }[] = [
  {
    title: "Playing",
    keys: [
      ["Space", "Play or pause"],
      ["← →", "One frame back or on"],
      ["Shift ← →", "Ten frames back or on"],
      ["Home, End", "To the start or the end"],
    ],
  },
  {
    title: "Choosing clips",
    keys: [
      ["Ctrl ← →", "The clip or gap before or after"],
      ["↑ ↓", "The nearest clip on the track above or below"],
      ["Ctrl Shift ← →", "One more clip"],
      ["Ctrl A", "All clips"],
      ["Enter", "Change the clip, or close the gap"],
      ["Escape", "Back to the clip, or choose nothing"],
    ],
  },
  {
    title: "Changing clips",
    keys: [
      ["S", "Split at the playhead"],
      ["Delete", "Delete, and leave a gap"],
      ["Alt ← →", "Move by one frame, with Shift by ten"],
      ["Alt ↑ ↓", "Move to the track above or below"],
      ["M", "Move to the playhead"],
      ["Q, W", "Start or end at the playhead"],
      ["Ctrl Z, Ctrl Y", "Undo, redo"],
    ],
  },
  {
    title: "Looking",
    keys: [
      ["Ctrl +, Ctrl −", "Zoom in or out"],
      ["Ctrl 0", "The whole video"],
      ["F1", "This list"],
    ],
  },
];

/**
 * Whether the thing that has the focus wants this key itself: a field wants all of them, a slider
 * its arrows, and a button that was reached by keyboard the two that press it.
 */
export function isTaken(target: EventTarget | null, key: string): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest("dialog, [role=menu]") || target.isContentEditable) return true;
  if (target.matches("select, textarea")) return true;
  const isMove = /^(Arrow|Home|End|Page)/.test(key);
  if (target instanceof HTMLInputElement) {
    if (target.type === "range" || target.type === "radio") return isMove;
    if (target.type !== "checkbox" && target.type !== "color") return true;
  }
  if (key === "Enter") return target.matches("button, input, summary, a");
  if (key !== " ") return false;
  return target.matches("input") || (target.matches("button") && target.matches(":focus-visible"));
}

/** Keys with which a browser would leave the page, print it or change its size. */
export function isForBrowser(press: KeyboardEvent): boolean {
  const { key, ctrlKey, altKey } = press;
  if (/^F(3|5|7)$/.test(key) || /^Browser/.test(key)) return true;
  if (altKey && !ctrlKey) return key === "ArrowLeft" || key === "ArrowRight";
  return ctrlKey && !altKey && /^[-+=_0rpfgjuos]$/.test(letterOf(press));
}
