import { endOfProject } from "@motionwright/timeline-ui";
import { useEffect, useId, useState } from "react";
import type { ExportState } from "../real-app.ts";
import { isExporting, type State, useEditor, useEditorState } from "../state.ts";
import { Dialog } from "../ui/dialog.tsx";
import "./export.css";

/**
 * How much of the whole export is done. Drawing and putting together count as one half each, unless
 * there was nothing to draw.
 */
function shareOf({ export: state, hasDrawn }: State): number {
  if (state?.state === "rendering") return state.share / 2;
  if (state?.state === "combining") return hasDrawn ? 0.5 + state.share / 2 : state.share;
  return state?.state === "done" ? 1 : 0;
}

const percent = (share: number) => `${Math.floor(share * 100)}%`;

/** Opens the export, and shows how it goes while the user goes on working. */
export function ExportButton() {
  const editor = useEditor();
  const state = useEditorState((state) => state.export);
  const share = useEditorState(shareOf);
  const [isOpen, setIsOpen] = useState(false);
  /** The export has ended while nobody was looking. */
  const [isNews, setIsNews] = useState(false);
  const kind = state?.state;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new end is news
  useEffect(() => {
    if (kind === "done") editor.say("The export is finished");
    if (!isOpen && (kind === "done" || kind === "failed")) setIsNews(true);
  }, [kind, editor]);
  let label = "Export";
  if (isExporting(state)) label = `Exporting ${percent(share)}`;
  else if (isNews && kind === "done") label = "Export finished";
  else if (isNews && kind === "failed") label = "Export failed";
  return (
    <>
      <button
        type="button"
        className="button is-main export-button numbers"
        onClick={() => {
          setIsOpen(true);
          setIsNews(false);
        }}
      >
        {label}
      </button>
      {isOpen && <ExportDialog state={state} onClose={() => setIsOpen(false)} />}
    </>
  );
}

function ExportDialog({ state, onClose }: { state: State["export"]; onClose: () => void }) {
  /** After the end, the user can start over. */
  const [isAgain, setIsAgain] = useState(state?.state === "cancelled");
  const [scale, setScale] = useState<1 | 2>(1);
  const editor = useEditor();
  const start = () => {
    setIsAgain(false);
    void editor.startExport(scale);
  };
  if (!state || state.state === "cancelled" || isAgain) {
    return (
      <Dialog title="Export the video" onClose={onClose}>
        <Sizes scale={scale} onScale={setScale} onStart={start} onClose={onClose}>
          {state?.state === "cancelled" && !isAgain && "The export was cancelled. No file is left."}
        </Sizes>
      </Dialog>
    );
  }
  if (state.state === "done")
    return <Done file={state.file} onAgain={() => setIsAgain(true)} onClose={onClose} />;
  if (state.state === "failed") {
    return (
      <Dialog title="The video could not be exported" onClose={onClose}>
        <p role="alert">{state.reason}</p>
        <div className="buttons">
          <button type="button" className="button" onClick={onClose}>
            Close
          </button>
          <button type="button" className="button is-main" onClick={() => setIsAgain(true)}>
            Try again
          </button>
        </div>
      </Dialog>
    );
  }
  return <UnderWay state={state} onClose={onClose} />;
}

function Sizes({
  scale,
  onScale,
  onStart,
  onClose,
  children,
}: {
  scale: 1 | 2;
  onScale: (scale: 1 | 2) => void;
  onStart: () => void;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const group = useId();
  const project = useEditorState(({ open }) => open?.project);
  const [size] = project?.sizes ?? [];
  const isEmpty = !project || endOfProject(project) === 0;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onStart();
      }}
    >
      {children && (
        <p className="quiet" role="status">
          {children}
        </p>
      )}
      <fieldset className="export-sizes">
        <legend>Size</legend>
        {([1, 2] as const).map((one) => (
          <label key={one}>
            <input
              type="radio"
              name={group}
              checked={scale === one}
              onChange={() => onScale(one)}
            />
            <b className="numbers">
              {(size?.width ?? 0) * one} × {(size?.height ?? 0) * one}
            </b>
            <span>
              {one === 1
                ? "Right for most uses"
                : "Twice as sharp. It takes longer, and the file is larger"}
            </span>
          </label>
        ))}
      </fieldset>
      <p className="quiet">
        {isEmpty
          ? "There is nothing on the timeline yet, so there is nothing to export."
          : "You get one MP4 file. Next, choose its name and where it is saved."}
      </p>
      <div className="buttons">
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="button is-main" disabled={isEmpty}>
          Choose where to save
        </button>
      </div>
    </form>
  );
}

function UnderWay({
  state,
  onClose,
}: {
  state: Exclude<NonNullable<State["export"]>, { state: "done" | "failed" | "cancelled" }>;
  onClose: () => void;
}) {
  const editor = useEditor();
  const [isStopping, setIsStopping] = useState(false);
  const isChoosing = state.state === "choosing";
  const isBefore = isChoosing || state.state === "settling";
  const share = useEditorState(shareOf);
  let doing = isStopping ? "Stopping" : DOING[state.state];
  if (state.state === "settling" && state.waitingFor) doing = state.waitingFor;
  return (
    <Dialog title="Exporting the video" onClose={onClose}>
      <div className="progress">
        <div>
          <span role="status">{doing}</span>
          <span className="numbers quiet">{!isBefore && percent(share)}</span>
        </div>
        <progress aria-label="Export" max={1} value={isBefore ? 0 : share} />
      </div>
      <p className="quiet">
        {state.state === "settling"
          ? "The export begins as soon as they are made. You can cancel it until then."
          : "You can go on working. What you change now is not in this video any more."}
      </p>
      <div className="buttons">
        <button
          type="button"
          className="button"
          disabled={isChoosing || isStopping}
          onClick={() => {
            setIsStopping(true);
            void editor.cancelExport();
          }}
        >
          Cancel the export
        </button>
        <button type="button" className="button is-main" onClick={onClose}>
          Go on working
        </button>
      </div>
    </Dialog>
  );
}

const DOING = {
  settling: "Making your last changes",
  choosing: "Waiting for you to choose a place",
  rendering: "Drawing the graphics",
  combining: "Putting the video together",
};

function Done({
  file,
  onAgain,
  onClose,
}: Pick<Extract<ExportState, { state: "done" }>, "file"> & {
  onAgain: () => void;
  onClose: () => void;
}) {
  const editor = useEditor();
  return (
    <Dialog title="Your video is ready" onClose={onClose}>
      <p className="quiet">Saved as</p>
      <p className="export-file" dir="auto">
        {file}
      </p>
      <div className="buttons">
        <button type="button" className="button" onClick={onAgain}>
          Export again
        </button>
        <button type="button" className="button" onClick={onClose}>
          Close
        </button>
        <button type="button" className="button is-main" onClick={() => void editor.showExport()}>
          Show in folder
        </button>
      </div>
    </Dialog>
  );
}
