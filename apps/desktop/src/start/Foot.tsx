import { useEditorState } from "../state.ts";

/** How the app itself is doing. The scripts that try the built app read these words. */
export function Foot() {
  const version = useEditorState(({ appVersion }) => appVersion);
  const { state } = useEditorState(({ helper }) => helper);
  return (
    <footer className="foot">
      <span>Version {version}</span>
      {state === "starting" && <span role="status">Starting the video engine…</span>}
      {state === "ready" && <span role="status">The video engine is running</span>}
    </footer>
  );
}
