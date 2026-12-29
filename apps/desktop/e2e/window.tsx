// The whole window over the stand-in app, for the tests here and for looking at it in a browser:
// run `pnpm --filter @motionwright/desktop dev` and open /e2e/window.html?sample=ferry. It is no
// part of the app that people get.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../packages/engine-hyperframes/fonts/fonts.css";
import { App } from "../src/App.tsx";
import { createFakeApp, type FakeApp } from "../src/fake-app.ts";
import "../src/styles.css";
import { makeSample } from "./sample.ts";

declare global {
  interface Window {
    /** A test can put its own function in the place of any command. */
    app: FakeApp;
    /** What the window has asked of the app, in order. */
    calls: { name: string; args: unknown[] }[];
  }
}

const asked = new URLSearchParams(location.search);
const number = (name: string, otherwise: number) => Number(asked.get(name) ?? otherwise);
const sample = await makeSample(asked.get("sample") ?? "ferry", number("pictures", 320));

const app = createFakeApp({
  pace: number("pace", 60),
  renderPace: number("renderPace", 60),
  makePace: number("makePace", 0),
  firstLaunch: asked.has("firstLaunch"),
  ...sample,
});
window.calls = [];
window.app = Object.fromEntries(
  Object.entries(app).map(([name, method]) => [
    name,
    (...args: unknown[]) => {
      if (name !== "send" && !/^on[A-Z]/.test(name)) window.calls.push({ name, args });
      return (method as (...args: unknown[]) => unknown)(...args);
    },
  ]),
) as FakeApp;

const root = document.getElementById("root");
if (!root) throw new Error("window.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <App app={window.app} />
  </StrictMode>,
);
