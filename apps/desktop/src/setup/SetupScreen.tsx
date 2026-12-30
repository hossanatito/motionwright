import pins from "../../src-tauri/tools.json" with { type: "json" };
import type { SetupState } from "../real-app.ts";
import { Foot } from "../start/Foot.tsx";
import { useEditor } from "../state.ts";
import "../start/start.css";
import "./setup.css";

// Neither is part of MotionWright's installer, so their licences are told of here, where they are
// downloaded. The addresses are written out, as the window cannot open a web page.
const PROGRAMS = [
  {
    name: "Chrome",
    why: "draws your titles and other graphics",
    terms: `Version ${pins.chrome.version}, made by Google from the open source Chromium project (https://www.chromium.org/). It comes under Google’s terms of service (https://www.google.com/chrome/terms/). The licences of what is in it come with the download, in the file LICENSE.headless_shell.`,
  },
  {
    name: "FFmpeg",
    why: "reads your footage and writes the finished video",
    // The source is the one that the build names in its README.txt. Change it with the version.
    terms: `Version ${pins.ffmpeg.version}, built by gyan.dev. It is free software under the GNU General Public License, version 3, and a program of its own, apart from MotionWright. The licence comes with the download, in the file LICENSE. Its source code: https://github.com/FFmpeg/FFmpeg/commit/946fcce07b`,
  },
];

/** What the window shows until the programs it needs are there. No project can be opened before. */
export function SetupScreen({ setup }: { setup: Exclude<SetupState, { state: "ready" }> }) {
  const editor = useEditor();
  return (
    <main className="start">
      <h1>MotionWright</h1>
      <section className="start-panel setup" aria-labelledby="setup">
        <h2 id="setup">Two free programs to download first</h2>
        <p>MotionWright needs them to make videos. This happens only once.</p>
        <ul>
          {PROGRAMS.map(({ name, why, terms }) => (
            <li key={name}>
              <b>{name}</b> {why}
              <p className="quiet setup-terms">{terms}</p>
            </li>
          ))}
        </ul>
        {setup.state === "failed" ? (
          <div className="setup-problem" role="alert">
            <p>The download did not work</p>
            <p className="quiet">{setup.reason}</p>
            <button
              type="button"
              className="button is-main"
              onClick={() => void editor.startSetup()}
            >
              Try again
            </button>
          </div>
        ) : (
          <Progress setup={setup} />
        )}
      </section>
      <Foot />
    </main>
  );
}

function Progress({ setup }: { setup: Exclude<SetupState, { state: "ready" | "failed" }> }) {
  let text = "Starting the download";
  let share: number | undefined = 0;
  let amount = "";
  if (setup.state === "needed") amount = `0 of ${megabytes(setup.bytes)}`;
  else if (setup.state === "downloading") {
    text = `Downloading ${setup.what}`;
    share = setup.total > 0 ? setup.done / setup.total : 0;
    amount = `${megabytes(setup.done)} of ${megabytes(setup.total)}`;
  } else {
    text = "Checking and unpacking";
    share = undefined;
  }
  return (
    <div className="progress">
      <div>
        <span role="status">{text}</span>
        <span className="numbers quiet">{amount}</span>
      </div>
      <progress aria-label="Download" max={1} value={share} />
      <p className="quiet">Your projects open here as soon as this is done.</p>
    </div>
  );
}

const megabytes = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;
