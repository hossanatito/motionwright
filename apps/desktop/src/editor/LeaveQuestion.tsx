import { useEffect, useRef } from "react";
import { type Question as QuestionAsked, useEditor, useEditorState } from "../state.ts";
import { Dialog } from "../ui/dialog.tsx";

/** The project cannot be saved, but the user wants to leave it or to close the app. */
export function LeaveQuestion() {
  const question = useEditorState(({ question }) => question);
  return question && <Question {...question} />;
}

function Question({ leaving, reason, canGoOn, times, isTrying }: QuestionAsked) {
  const editor = useEditor();
  const shown = useRef(0);
  useEffect(() => {
    if (leaving !== "app" || shown.current === times) return;
    // The app has to hear of it each time. Otherwise it ends while the user is still reading.
    shown.current = times;
    editor.app.quitBlockedShown().catch((error: unknown) => console.error(error));
  }, [editor, leaving, times]);
  const said = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (isTrying) return;
    // The next key must not close without saving only because no other choice is there, or
    // because the one that had the focus is gone. The focus goes to what there is to read then.
    const isOnChoice = document.activeElement?.closest("dialog") !== null;
    if (!canGoOn || !isOnChoice) said.current?.focus();
  }, [canGoOn, isTrying]);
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
        <button
          type="button"
          className="button"
          disabled={isTrying}
          onClick={() => void editor.leaveWithoutSaving()}
        >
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
