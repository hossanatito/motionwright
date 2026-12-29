import type { App } from "./real-app.ts";

/** How long a command may take before the user is told that something is wrong. */
export const ANSWER_LIMIT = 15_000;

/** These wait for the user or for long work, so they may take as long as they need. */
const UNLIMITED = new Set<keyof App>([
  "chooseProject",
  "chooseMedia",
  "startExport",
  "soundUrl",
  "addGraphic",
  "copyGraphic",
]);

/**
 * The same app, that tells when a command has not answered in time. `onLate` is given a promise
 * that ends when the answer comes after all.
 */
export function watchCalls(app: App, onLate: (answered: Promise<void>) => void): App {
  const watched = (name: keyof App) => {
    const call = (...args: unknown[]) =>
      (app[name] as (...args: unknown[]) => Promise<unknown>)(...args);
    if (UNLIMITED.has(name) || /^on[A-Z]/.test(name)) return call;
    return (...args: unknown[]) => {
      const answer = call(...args);
      const answered = answer.then(
        () => {},
        () => {},
      );
      const timer = setTimeout(() => onLate(answered), ANSWER_LIMIT);
      void answered.then(() => clearTimeout(timer));
      return answer;
    };
  };
  const names = Object.keys(app) as (keyof App)[];
  return Object.fromEntries(names.map((name) => [name, watched(name)])) as unknown as App;
}
