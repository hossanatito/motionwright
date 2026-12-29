import { useState } from "react";
import { ExportButton } from "../export/ExportDialog.tsx";
import { useEditor, useEditorState } from "../state.ts";
import { NameDialog } from "../ui/dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import { MenuButton } from "../ui/menu.tsx";

/** The project's name, whether it is saved, and the way out: a video, or the other projects. */
export function TopBar({
  onKeys,
  side,
}: {
  onKeys: () => void;
  /** In a small window, the panel at the side can be folded away. */
  side: { isOpen: boolean; onToggle: () => void } | undefined;
}) {
  const editor = useEditor();
  const name = useEditorState(({ open }) => open?.project.name) ?? "";
  const [isRenaming, setIsRenaming] = useState(false);
  return (
    <header className="top-bar">
      {side && (
        <button
          type="button"
          className="icon-button"
          aria-label="Media, graphics and settings"
          aria-expanded={side.isOpen}
          title={side.isOpen ? "Hide the panel" : "Show the panel"}
          onClick={side.onToggle}
        >
          <Icon name="panel" />
        </button>
      )}
      <h1>
        <MenuButton
          label={`Project ${name}`}
          className="project-name"
          items={[
            { label: "All projects", run: () => void editor.leave() },
            { label: "Rename", run: () => setIsRenaming(true) },
            { label: "Keyboard", keys: "F1", run: onKeys },
          ]}
        >
          <bdi>{name}</bdi>
          <Icon name="down" size={14} />
        </MenuButton>
      </h1>
      <Saved />
      <div className="space" />
      <ExportButton />
      {isRenaming && (
        <NameDialog
          title="Rename project"
          name={name}
          onName={(name) =>
            void editor.edit(() => ({
              label: "Rename project",
              edits: [{ type: "renameProject", name }],
            }))
          }
          onClose={() => setIsRenaming(false)}
        />
      )}
    </header>
  );
}

function Saved() {
  const save = useEditorState(({ save }) => save);
  const isWaiting = useEditorState(({ isWaiting }) => isWaiting);
  if (save.state !== "failed") {
    const isSaved = save.state === "saved" && !isWaiting;
    return <span className="saved">{isSaved ? "Saved" : "Saving…"}</span>;
  }
  const text = `Not saved. ${save.reason} MotionWright goes on trying.`;
  return (
    <span className="saved is-problem" role="alert" title={text}>
      <Icon name="warning" size={16} />
      <span>{text}</span>
    </span>
  );
}
