import { Dialog } from "../ui/dialog.tsx";
import { KEYS } from "./keys.ts";

export function KeysDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="Keyboard" onClose={onClose}>
      <div className="keys">
        {KEYS.map(({ title, keys }) => (
          <section key={title}>
            <h3>{title}</h3>
            <dl>
              {keys.map(([key, what]) => (
                <div key={key}>
                  <dt>{key}</dt>
                  <dd>{what}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      <p className="quiet">
        On the timeline, hold Alt while you drag to keep clips from snapping, and turn the wheel
        with Ctrl to zoom.
      </p>
      <div className="buttons">
        <button type="button" className="button is-main" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}
