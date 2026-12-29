import { type FormEvent, useId, useState } from "react";
import type { RecentProject, Shape } from "../real-app.ts";
import { useEditor, useEditorState } from "../state.ts";
import { Icon } from "../ui/icons.tsx";
import { Foot } from "./Foot.tsx";
import "./start.css";

const SHAPES: { shape: Shape; name: string; use: string; size: string }[] = [
  { shape: "wide", name: "Wide", use: "YouTube, TV, a website", size: "1920 × 1080" },
  { shape: "tall", name: "Tall", use: "Phones, reels, stories", size: "1080 × 1920" },
  { shape: "square", name: "Square", use: "Posts in a feed", size: "1080 × 1080" },
];

/** What the window shows while no project is open. */
export function StartScreen() {
  const recent = useEditorState(({ recent }) => recent) ?? [];
  const isMoving = useEditorState(({ isMoving }) => isMoving);
  return (
    <main className="start" aria-busy={isMoving}>
      <h1>MotionWright</h1>
      <div className="start-panels">
        <NewProject isFirst={recent.length === 0} />
        <RecentProjects recent={recent} />
      </div>
      <Foot />
    </main>
  );
}

function NewProject({ isFirst }: { isFirst: boolean }) {
  const editor = useEditor();
  const isMoving = useEditorState(({ isMoving }) => isMoving);
  const [name, setName] = useState(isFirst ? "My first video" : "My video");
  const [shape, setShape] = useState<Shape>("wide");
  const group = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (name.trim()) void editor.createProject(name.trim(), shape);
  };
  return (
    <form className="start-panel" onSubmit={submit}>
      <h2>New project</h2>
      <label className="field">
        <span>Name</span>
        <input
          type="text"
          className="input"
          dir="auto"
          value={name}
          onChange={(event) => setName(event.target.value)}
          onFocus={(event) => event.target.select()}
        />
      </label>
      <fieldset className="shapes">
        <legend>Shape</legend>
        {SHAPES.map((one) => (
          <label key={one.shape}>
            <input
              type="radio"
              name={group}
              checked={shape === one.shape}
              onChange={() => setShape(one.shape)}
            />
            <span className="shape-room" aria-hidden="true">
              <i className={`shape-${one.shape}`} />
            </span>
            <b>{one.name}</b>
            <span>{one.use}</span>
            <span className="numbers">{one.size}</span>
          </label>
        ))}
      </fieldset>
      <button type="submit" className="button is-main" disabled={!name.trim() || isMoving}>
        Make project
      </button>
      <p className="quiet">
        Projects are kept in your Documents, in the folder MotionWright. Everything you do is saved
        by itself.
      </p>
    </form>
  );
}

function RecentProjects({ recent }: { recent: RecentProject[] }) {
  const editor = useEditor();
  const isMoving = useEditorState(({ isMoving }) => isMoving);
  const id = useId();
  return (
    <section className="start-panel" aria-labelledby={id}>
      <h2 id={id}>Your projects</h2>
      {recent.length === 0 ? (
        <p className="quiet start-empty">The projects you make are listed here.</p>
      ) : (
        <ul className="recent">
          {recent.map((one) => (
            <li key={one.folder}>
              <button
                type="button"
                disabled={one.missing || isMoving}
                title={one.folder}
                onClick={() => void editor.openProject(one.folder)}
              >
                <bdi>{one.name}</bdi>
                <span className="recent-when">
                  {one.missing ? "Its folder was moved or deleted" : lastOpened(one.openedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <button
        type="button"
        className="button"
        disabled={isMoving}
        onClick={() => void editor.chooseProject()}
      >
        <Icon name="folder" />
        Open another project
      </button>
    </section>
  );
}

const DAY = 86_400_000;

/** Such as `Opened yesterday`. */
export function lastOpened(at: number, now = Date.now()): string {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (at >= midnight) return "Opened today";
  const days = Math.ceil((midnight - at) / DAY);
  if (days === 1) return "Opened yesterday";
  if (days < 7) return `Opened ${days} days ago`;
  const isThisYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  const date = new Intl.DateTimeFormat("en-GB", {
    ...{ day: "numeric", month: "long" },
    ...(isThisYear ? {} : { year: "numeric" }),
  });
  return `Opened on ${date.format(at)}`;
}
