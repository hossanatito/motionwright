import { useRef } from "react";
import { useEditor, useEditorState } from "../state.ts";
import { useKeptFocus } from "./focus.ts";
import { Icon } from "./icons.tsx";

/** What went wrong, until the user closes it. */
export function Notices() {
  const editor = useEditor();
  const notices = useEditorState(({ notices }) => notices);
  const element = useRef<HTMLDivElement>(null);
  useKeptFocus(element);
  return (
    <div ref={element} className="notices">
      <LateNote />
      {notices.map(({ id, text }) => (
        <div key={id} className="notice" role="alert">
          <Icon name="warning" />
          <p dir="auto">{text}</p>
          <button
            type="button"
            className="icon-button is-small"
            aria-label="Close this message"
            title="Close"
            onClick={() => editor.closeNotice(id)}
          >
            <Icon name="close" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Says that the app has not answered for a while, for as long as that is so. */
export function LateNote() {
  const isLate = useEditorState(({ late, isHeldUp }) => late > 0 || isHeldUp);
  const isHeldUp = useEditorState(({ isHeldUp }) => isHeldUp);
  if (!isLate) return null;
  return (
    <div className="notice" role="alert">
      <Icon name="warning" />
      <p>
        {isHeldUp
          ? "MotionWright has not answered for a while. Your latest changes wait for that, and are not saved yet."
          : "MotionWright is taking longer than it should."}{" "}
        You can wait a little. If nothing changes, close MotionWright and open it again.
      </p>
    </div>
  );
}

/** Reads out what others can see, such as what was undone. */
export function Said() {
  const { text, times } = useEditorState(({ said }) => said);
  // The same words again are only read if something about them is new.
  return (
    <div className="for-screen-readers" role="status" aria-label="What just happened">
      {text}
      {times % 2 === 1 && "\u00a0"}
    </div>
  );
}

/** The programs that draw graphics could not be started. Everything else goes on working. */
export function HelperProblem() {
  const editor = useEditor();
  const helper = useEditorState(({ helper }) => helper);
  if (helper.state !== "failed") return null;
  return (
    <div className="helper-problem" role="alert">
      <Icon name="warning" />
      <div>
        <p>MotionWright couldn't start its video engine</p>
        <p className="quiet">{helper.reason}</p>
      </div>
      <button type="button" className="button" onClick={() => void editor.retryHelper()}>
        Try again
      </button>
    </div>
  );
}
