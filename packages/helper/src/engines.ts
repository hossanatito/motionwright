import type {
  CreateRequest,
  DescribeRequest,
  Engine,
  EngineContext,
  GraphicTarget,
  RenderRequest,
  StillRequest,
} from "@motionwright/engine-api";
import type { Handler } from "./server.ts";

/** Loads an engine, by the id in its manifest. */
type EngineList = Record<string, () => Promise<Engine>>;

/** Every engine the app has. Each is loaded when it is first needed. */
const ENGINES: EngineList = {
  hyperframes: async () => {
    // HyperFrames' own switches against tracking. What the plugin uses of it has none in any case.
    process.env.HYPERFRAMES_NO_TELEMETRY = "1";
    process.env.DO_NOT_TRACK = "1";
    return (await import("@motionwright/engine-hyperframes")).hyperframes;
  },
};

/** What the app sends with every call. `request` is whatever that ability takes. */
interface EngineParams<Request> {
  engine: string;
  ctx: Omit<EngineContext, "log" | "logGraphic">;
  request: Request;
}

/** The methods of `docs/agreements/helper-methods.md`, besides `helper/hello`. */
export function engineHandlers(engines: EngineList = ENGINES): Record<string, Handler> {
  /** Asks one engine for one thing. */
  const ability =
    <Request>(
      ask: (
        engine: Engine,
        ctx: EngineContext,
        request: Request,
        job: Parameters<Handler>[1],
      ) => Promise<unknown>,
    ): Handler =>
    async (params, job) => {
      const { engine: id, ctx, request } = params as EngineParams<Request>;
      const load = Object.hasOwn(engines, id) ? engines[id] : undefined;
      if (!load) throw new Error(`There is no engine "${id}"`);
      const logs = { log: (text: string) => logOwn(id, text), logGraphic };
      return (await ask(await load(), { ...ctx, ...logs }, request, job)) ?? null;
    };

  return {
    "helper/ping": async () => null,
    "engine/list": async () => {
      const manifests = Object.entries(engines).map(async ([id, load]) => {
        try {
          return [(await load()).manifest];
        } catch (error) {
          // The others still work.
          logOwn(id, `could not be loaded: ${error}`);
          return [];
        }
      });
      return (await Promise.all(manifests)).flat();
    },
    "engine/create": ability<CreateRequest>((engine, ctx, request) => engine.create(ctx, request)),
    "engine/describe": ability<DescribeRequest>((engine, ctx, request) =>
      engine.describe(ctx, request),
    ),
    "engine/preparePreview": ability<GraphicTarget>((engine, ctx, target) =>
      engine.preparePreview(ctx, target),
    ),
    "engine/render": ability<RenderRequest>((engine, ctx, request, job) =>
      engine.render(ctx, request, job),
    ),
    "engine/still": ability<StillRequest>((engine, ctx, request, job) =>
      engine.still(ctx, request, job),
    ),
  };
}

/** Logs our own words. The app keeps only lines with this mark in its log file. */
function logOwn(engine: string, text: string): void {
  logLines(`[helper] ${engine}: `, text);
}

/** Logs words from a page or a tool, which can hold a user's text and must never have the mark. */
function logGraphic(text: string): void {
  logLines("graphic: ", text);
}

function logLines(start: string, text: string): void {
  const lines = text.split(/\r\n|\r|\n/).map((line) => `${start}${line}\n`);
  process.stderr.write(lines.join(""));
}
