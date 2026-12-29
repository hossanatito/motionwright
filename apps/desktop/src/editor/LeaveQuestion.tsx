import { useEffect, useRef } from "react";
import { useEditor, useEditorState } from "../state.ts";
import { Dialog } from "../ui/dialog.tsx";

/** The project cannot be saved, but the user wants to leave it or to close the app. */
export function LeaveQuestion() {
  const question = useEditorState(({ question }) => question);
  return question && <Question {...question} />;
}

function Question({
  leaving,
  reason,
  times,
  isTrying,
}: {
  leaving: "project" | "app";
  reason: string;
  times: number;
  isTrying: boolean;
}) {
  const editor = useEditor();
  const shown = useRef(0);
  useEffect(() => {
    if (leaving !== "app" || shown.current === times) return;
    // The app has to hear of it each time. Otherwise it ends while the user is still reading.
    shown.current = times;
    editor.app.quitBlockedShown().catch((error: unknown) => console.error(error));
  }, [editor, leaving, times]);
  return (
    <Dialog title="Your latest changes are not saved" onClose={() => editor.goOnWorking()}>
      <p role="alert">{reason}</p>
      <p>
        {leaving === "app"
          ? "If you close MotionWright now, the latest changes may be lost."
          : "If you close the project now, the latest changes may be lost."}
      </p>
      <div className="buttons">
        <button type="button" className="button" onClick={() => editor.goOnWorking()}>
          Go on working
        </button>
        <button
          type="button"
          className="button"
          disabled={isTrying}
          onClick={() => void editor.leaveWithoutSaving()}
        >
          Close without saving
        </button>
        <button
          type="button"
          className="button is-main"
          disabled={isTrying}
          onClick={() => void editor.tryLeavingAgain()}
        >
          {isTrying ? "Trying…" : "Try again"}
        </button>
      </div>
    </Dialog>
  );
}
