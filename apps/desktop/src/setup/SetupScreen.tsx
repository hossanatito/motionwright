import type { SetupState } from "../real-app.ts";
import { Foot } from "../start/Foot.tsx";
import { useEditor } from "../state.ts";
import "../start/start.css";
import "./setup.css";

const PROGRAMS = [
  { name: "Chrome", why: "draws your titles and other graphics" },
  { name: "FFmpeg", why: "reads your footage and writes the finished video" },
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
          {PROGRAMS.map(({ name, why }) => (
            <li key={name}>
              <b>{name}</b> {why}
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
