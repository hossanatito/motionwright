// What the app says about the files and the graphics near the playhead, kept up to date.
import type { Graphic, GraphicId, MediaId, MediaView } from "../../../apps/desktop/src/real-app.ts";
import type { PreviewSource } from "./stage.ts";

const sentenceOf = (error: unknown, otherwise: string) =>
  error instanceof Error && error.message !== "" ? error.message : otherwise;

export interface FileAnswer {
  view?: MediaView;
  problem?: string;
}

/** Where the footage and pictures are. */
export class FileAnswers {
  readonly #app: PreviewSource;
  readonly #onChange: () => void;
  readonly #answers = new Map<MediaId, FileAnswer & { isAsking: boolean; isOld: boolean }>();

  constructor(app: PreviewSource, onChange: () => void) {
    this.#app = app;
    this.#onChange = onChange;
  }

  get(mediaId: MediaId): FileAnswer {
    const known = this.#answers.get(mediaId);
    if (known) return known;
    this.#answers.set(mediaId, { isAsking: false, isOld: false });
    void this.#ask(mediaId);
    return {};
  }

  /** There is more to know of this file. */
  changed(mediaId: MediaId): void {
    const known = this.#answers.get(mediaId);
    if (!known) return;
    // The answer that is on its way may be from before the change.
    if (known.isAsking) known.isOld = true;
    else void this.#ask(mediaId);
  }

  /** The clips of these files are near; the others can be asked for again when they are. */
  keepOnly(near: ReadonlySet<MediaId>): void {
    for (const mediaId of this.#answers.keys()) {
      if (!near.has(mediaId)) this.#answers.delete(mediaId);
    }
  }

  async #ask(mediaId: MediaId): Promise<void> {
    const answer = this.#answers.get(mediaId);
    if (!answer) return;
    answer.isAsking = true;
    do {
      answer.isOld = false;
      try {
        answer.view = await this.#app.mediaView(mediaId);
        answer.problem = undefined;
      } catch (error) {
        answer.view = undefined;
        answer.problem = sentenceOf(error, "This file cannot be shown.");
      }
    } while (answer.isOld);
    answer.isAsking = false;
    if (this.#answers.get(mediaId) === answer) this.#onChange();
  }
}

export interface GraphicAnswer {
  /** Names the look that the addresses are for. */
  key?: string;
  /** Without one it has no live page. */
  liveUrl?: string;
  renderedUrl?: string;
  problem?: string;
}

interface Asked extends GraphicAnswer {
  /** The graphic as it was when it was asked for. */
  look: string;
  isAsking: boolean;
  /** What came before the answer to the question. */
  early: Map<string, { url: string } | { reason: string }>;
}

/** Where the pages and the renders of the graphics are. */
export class GraphicAnswers {
  readonly #app: PreviewSource;
  readonly #onChange: () => void;
  readonly #answers = new Map<GraphicId, Asked>();

  constructor(app: PreviewSource, onChange: () => void) {
    this.#app = app;
    this.#onChange = onChange;
  }

  /** Asks again when the graphic looks different. Until then the answer is still for the old look. */
  get(graphic: Graphic, frame: { width: number; height: number; rate: string }): GraphicAnswer {
    const { engine, length, settings, values } = graphic;
    const look = JSON.stringify([engine, length, settings, values, frame]);
    const known = this.#answers.get(graphic.id);
    if (known?.look === look) return known;
    const asked: Asked = known ?? { look, isAsking: false, early: new Map() };
    asked.look = look;
    this.#answers.set(graphic.id, asked);
    if (!asked.isAsking) void this.#ask(graphic.id, asked);
    return asked;
  }

  async #ask(graphicId: GraphicId, asked: Asked): Promise<void> {
    asked.isAsking = true;
    for (let look = ""; look !== asked.look; ) {
      look = asked.look;
      asked.early.clear();
      try {
        const { key, liveUrl, renderedUrl } = await this.#app.prepareGraphic(graphicId);
        const early = asked.early.get(key);
        asked.key = key;
        asked.liveUrl = liveUrl ?? undefined;
        asked.renderedUrl = renderedUrl ?? (early && "url" in early ? early.url : undefined);
        asked.problem = early && "reason" in early ? early.reason : undefined;
      } catch (error) {
        asked.problem = sentenceOf(error, "This graphic cannot be shown.");
      }
    }
    asked.isAsking = false;
    if (this.#answers.get(graphicId) === asked) this.#onChange();
  }

  rendered(graphicId: GraphicId, key: string, url: string): void {
    const asked = this.#answers.get(graphicId);
    if (asked?.isAsking) asked.early.set(key, { url });
    if (!asked) return;
    if (asked.key !== key) {
      // Mostly a render of an older look, which is of no use. But someone else may have asked again
      // for a graphic that could not be prepared.
      if (asked.problem !== undefined && !asked.isAsking) void this.#ask(graphicId, asked);
      return;
    }
    asked.renderedUrl = url;
    asked.problem = undefined;
    this.#onChange();
  }

  failed(graphicId: GraphicId, key: string, reason: string): void {
    const asked = this.#answers.get(graphicId);
    if (asked?.isAsking) asked.early.set(key, { reason });
    if (!asked || asked.key !== key) return;
    asked.problem = reason;
    this.#onChange();
  }

  keepOnly(near: ReadonlySet<GraphicId>): void {
    for (const graphicId of this.#answers.keys()) {
      if (!near.has(graphicId)) this.#answers.delete(graphicId);
    }
  }
}
