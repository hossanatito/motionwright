import { useEffect, useLayoutEffect, useRef } from "react";
import { isExporting, isImporting, type Question, useEditor, useEditorState } from "../state.ts";
import { Dialog } from "../ui/dialog.tsx";

/** For how long a click or a key can be meant for what was on the screen before, in milliseconds. */
const TOO_SOON = 500;

/** Something is in the way when the user wants to leave the project or to close the app. */
export function LeaveQuestion() {
  const question = useEditorState(({ question }) => question);
  if (!question) return null;
  // Each has a dialog of its own, so the focus does not stay on a choice of the other one.
  return question.about === "work" ? <AboutWork {...question} /> : <AboutSaving {...question} />;
}

/** Tells the app each time that the question is there. Otherwise it ends while the user reads. */
function useShown({ leaving, times }: Question) {
  const editor = useEditor();
  const shown = useRef(0);
  useEffect(() => {
    if (leaving !== "app" || shown.current === times) return;
    shown.current = times;
    editor.app.quitBlockedShown().catch((error: unknown) => console.error(error));
  }, [editor, leaving, times]);
}

/** An export or an import is under way, and would end. */
function AboutWork(question: Question) {
  const editor = useEditor();
  const isExport = useEditorState((state) => isExporting(state.export));
  const isImport = useEditorState(({ imports }) => isImporting(imports));
  useShown(question);
  const goOn = useRef<HTMLButtonElement>(null);
  // The next key can be meant for something else, so it must not find the other choice.
  useLayoutEffect(() => goOn.current?.focus(), []);
  const { title, lost } = wordsFor(isExport, isImport);
  const what = question.leaving === "app" ? "MotionWright" : "the project";
  return (
    <Dialog title={title} onClose={() => editor.goOnWorking()}>
      <p role="alert">{`If you close ${what} now, ${lost}`}</p>
      <div className="buttons">
        <button type="button" className="button" onClick={() => void editor.closeAnyway()}>
          Close anyway
        </button>
        <button
          ref={goOn}
          type="button"
          className="button is-main"
          onClick={() => editor.goOnWorking()}
        >
          Go on working
        </button>
      </div>
    </Dialog>
  );
}

/** What is under way, and what would be lost. At least one of the two is. */
function wordsFor(isExport: boolean, isImport: boolean): { title: string; lost: string } {
  const video = "the export stops, and there will be no video.";
  const files = "files that are not ready yet will not be in your project.";
  if (!isImport) return { title: "The video is still being exported", lost: video };
  if (!isExport) return { title: "Files are still being added", lost: `the ${files}` };
  return {
    title: "The video is still being exported, and files are still being added",
    lost: `${video} The ${files}`,
  };
}

/** The project cannot be saved, or not yet. */
function AboutSaving(question: Question) {
  const { leaving, reason, canGoOn, isTrying } = question;
  const editor = useEditor();
  useShown(question);
  const said = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (isTrying) return;
    // The next key must not close without saving only because no other choice is there, or
    // because the one that had the focus is gone. The focus goes to what there is to read then.
    const isOnChoice = document.activeElement?.closest("dialog") !== null;
    if (!canGoOn || !isOnChoice) said.current?.focus();
  }, [canGoOn, isTrying]);
  // The question can come under the pointer in the middle of a double click, and with other choices
  // the buttons move. What cannot be taken back has to wait until the user can have seen it.
  const since = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: with it, the choices change
  useLayoutEffect(() => {
    since.current = performance.now();
  }, [canGoOn]);
  const closeWithoutSaving = () => {
    if (performance.now() - since.current >= TOO_SOON) void editor.leaveWithoutSaving();
  };
  return (
    <Dialog
      title={
        canGoOn || isTrying
          ? "Your latest changes are not saved"
          : "The project is still being saved"
      }
      onClose={canGoOn ? () => editor.goOnWorking() : undefined}
    >
      <p ref={said} role="alert" tabIndex={-1}>
        {reason}
      </p>
      <p>
        {leaving === "app"
          ? "If you close MotionWright now, the latest changes may be lost."
          : "If you close the project now, the latest changes may be lost."}
      </p>
      <div className="buttons">
        {canGoOn && (
          <button type="button" className="button" onClick={() => editor.goOnWorking()}>
            Go on working
          </button>
        )}
        <button type="button" className="button" disabled={isTrying} onClick={closeWithoutSaving}>
          Close without saving
        </button>
        {(canGoOn || isTrying) && (
          <button
            type="button"
            className="button is-main"
            disabled={isTrying}
            onClick={() => void editor.tryLeavingAgain()}
          >
            {isTrying ? "Trying…" : "Try again"}
          </button>
        )}
      </div>
    </Dialog>
  );
}
