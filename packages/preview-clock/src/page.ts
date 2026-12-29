// A graphic that plays live: its own page, in a frame that may run scripts and nothing else.
import { connectPreview } from "@motionwright/engine-api/follow-host";
import { ownSentence } from "@motionwright/engine-api/problems";

/** A page that has not said by then that it can draw will not. */
const START_LIMIT_MS = 20_000;
/** Nor one that has not drawn a frame by then. */
const DRAW_LIMIT_MS = 5000;

export class GraphicPage {
  readonly element = document.createElement("iframe");
  readonly #connection: ReturnType<typeof connectPreview>;
  #startedAt = performance.now();
  readonly #onChange: () => void;
  #isReady = false;
  #wanted: number | undefined;
  /** When the frame that it has not shown yet was asked for. */
  #waitingSince: number | undefined;
  #shown: number | undefined;
  /** What is wrong, by what the page said, until it says that it is ready again. */
  #said: string | undefined;
  #tooLate: string | undefined;

  constructor(url: string, name: string, onChange: () => void) {
    this.#onChange = onChange;
    const frame = this.element;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.referrerPolicy = "no-referrer";
    frame.title = name;
    // It is a picture: nothing in it can be used.
    frame.tabIndex = -1;
    frame.style.cssText =
      "position:absolute;inset:0;width:100%;height:100%;border:0;pointer-events:none;" +
      // Without this a page in another colour scheme gets a white ground instead of none.
      "color-scheme:normal";
    this.#connection = connectPreview(frame, {
      onReady: () => {
        this.#isReady = true;
        this.#said = undefined;
        this.#tooLate = undefined;
        this.#shown = undefined;
        if (this.#wanted !== undefined) this.#waitingSince = performance.now();
        onChange();
      },
      onShown: (shown) => {
        const isFirst = this.#shown === undefined || this.#tooLate !== undefined;
        this.#shown = shown;
        this.#waitingSince = undefined;
        this.#tooLate = undefined;
        if (isFirst || shown === this.#wanted) onChange();
      },
      onProblem: (message) => {
        // The page's own words would look as if the app had said them.
        this.#said = ownSentence(message);
        onChange();
      },
    });
    // Connected first, or its first word could be missed.
    frame.src = url;
  }

  get problem(): string | undefined {
    return this.#tooLate ?? this.#said;
  }

  /** The frame it was last asked for is on the screen. */
  get isShown(): boolean {
    return this.#shown !== undefined && this.#shown === this.#wanted;
  }

  /** It draws, so it can be seen, though it may be a frame behind. */
  get isFlowing(): boolean {
    return this.#shown !== undefined;
  }

  show(frame: number, now: number): void {
    if (frame === this.#wanted) return;
    this.#wanted = frame;
    if (this.#isReady) this.#waitingSince ??= now;
    this.#connection.show(frame);
  }

  /** Call it now and then while the graphic is on the screen: a hidden page may well be slow. */
  check(now: number): void {
    const before = this.#tooLate;
    if (!this.#isReady && now - this.#startedAt > START_LIMIT_MS) {
      this.#tooLate = "This graphic did not start.";
    } else if (this.#waitingSince !== undefined && now - this.#waitingSince > DRAW_LIMIT_MS) {
      this.#tooLate = "This graphic has stopped.";
    }
    if (this.#tooLate !== before) this.#onChange();
  }

  /** It was not on the screen until now, so its time starts anew. */
  appear(now: number): void {
    if (this.#waitingSince !== undefined) this.#waitingSince = now;
  }

  /** The window was hidden until now, where a page draws nothing. */
  wake(now: number): void {
    this.#startedAt = now;
    this.appear(now);
    this.#tooLate = undefined;
  }

  close(): void {
    this.#connection.close();
    this.element.remove();
  }
}
