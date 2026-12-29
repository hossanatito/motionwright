import { Component, type ReactNode, useEffect, useState } from "react";
import { EditorScreen } from "./editor/EditorScreen.tsx";
import { isForBrowser } from "./editor/keys.ts";
import { LeaveQuestion } from "./editor/LeaveQuestion.tsx";
import type { App as TheApp } from "./real-app.ts";
import { SetupScreen } from "./setup/SetupScreen.tsx";
import { StartScreen } from "./start/StartScreen.tsx";
import { Editor, EditorProvider, useEditor, useEditorState } from "./state.ts";
import { HelperProblem, LateNote, Notices, Said } from "./ui/notices.tsx";

/** The window, over the real app or one that stands in for it. */
export function App({ app }: { app: TheApp }) {
  const [editor] = useState(() => new Editor(app));
  useEffect(() => {
    void editor.start();
    return () => editor.stop();
  }, [editor]);
  useEffect(keepBrowserOut, []);
  return (
    <LastResort>
      <EditorProvider value={editor}>
        <Screen />
        <LeaveQuestion />
        <Said />
      </EditorProvider>
    </LastResort>
  );
}

function Screen() {
  const editor = useEditor();
  const connection = useEditorState(({ connection }) => connection);
  const setup = useEditorState(({ setup }) => setup);
  const folder = useEditorState(({ open }) => open?.folder);
  if (connection === "failed") {
    return (
      <main className="only-message" role="alert">
        <p>
          The window could not reach the rest of MotionWright. If this keeps happening, close
          MotionWright and open it again.
        </p>
        <button type="button" className="button is-main" onClick={() => void editor.start()}>
          Try again
        </button>
      </main>
    );
  }
  if (connection === "starting" || !setup) {
    return (
      <main className="only-message">
        <p role="status">Getting MotionWright ready…</p>
        <LateNote />
      </main>
    );
  }
  if (folder !== undefined) return <EditorScreen key={folder} />;
  return (
    <>
      {setup.state === "ready" ? <StartScreen /> : <SetupScreen setup={setup} />}
      <div className="start-notices">
        <HelperProblem />
        <Notices />
      </div>
    </>
  );
}

/** Keeps out what a browser would do that makes no sense in an app's window. */
function keepBrowserOut() {
  const onKey = (event: KeyboardEvent) => {
    if (isForBrowser(event)) event.preventDefault();
  };
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey) event.preventDefault();
  };
  const onMenu = (event: MouseEvent) => {
    // In a field, the menu offers to copy and to paste.
    const field = "input[type=text], textarea";
    if (!(event.target instanceof Element && event.target.closest(field))) event.preventDefault();
  };
  addEventListener("keydown", onKey);
  addEventListener("wheel", onWheel, { passive: false });
  addEventListener("contextmenu", onMenu);
  return () => {
    removeEventListener("keydown", onKey);
    removeEventListener("wheel", onWheel);
    removeEventListener("contextmenu", onMenu);
  };
}

/** What is left of the window if a mistake in it stops it from being drawn. */
class LastResort extends Component<{ children: ReactNode }, { hasFailed: boolean }> {
  override state = { hasFailed: false };

  static getDerivedStateFromError() {
    return { hasFailed: true };
  }

  override render() {
    if (!this.state.hasFailed) return this.props.children;
    return (
      <main className="only-message" role="alert">
        <p>Something in this window has gone wrong. Everything that was saved is still there.</p>
        <button type="button" className="button is-main" onClick={() => location.reload()}>
          Show the window again
        </button>
      </main>
    );
  }
}
