import { changeFade, clock, endOfProject, wordsOf } from "@motionwright/timeline-ui";
import type { ReactNode } from "react";
import { missingMedia } from "../editor/notes.ts";
import type { Clip, EditRequest, Graphic, MediaItem, Project, ProjectState } from "../real-app.ts";
import { nameOf, useEditor, useEditorState } from "../state.ts";
import { Slider } from "../ui/slider.tsx";
import { GraphicSettings } from "./GraphicSettings.tsx";
import "./inspector.css";

/** What can be changed about the chosen clip. */
export function Inspector() {
  const open = useEditorState(({ open }) => open);
  const selection = useEditorState(({ selection }) => selection);
  if (!open) return null;
  const clips = open.project.tracks.flatMap(({ clips }) => clips);
  const [clip, ...others] = clips.filter(({ id }) => selection.includes(id));
  if (!clip) return <ProjectFacts project={open.project} />;
  if (others.length > 0) {
    return (
      <>
        <h2>{others.length + 1} clips</h2>
        <p className="quiet">
          Move, split or delete them together. To change what they are like, choose one of them.
        </p>
      </>
    );
  }
  const { source } = clip;
  if (source.type === "graphic") {
    const graphic = open.graphics.find(({ id }) => id === source.graphicId);
    return <GraphicClip key={clip.id} clip={clip} graphic={graphic} project={open.project} />;
  }
  const item = open.project.media.find(({ id }) => id === source.mediaId);
  return <MediaClip key={clip.id} clip={clip} item={item} open={open} />;
}

function ProjectFacts({ project }: { project: Project }) {
  const [size] = project.sizes;
  const { num, den } = project.frameRate;
  const shape =
    !size || size.width === size.height ? "Square" : size.width > size.height ? "Wide" : "Tall";
  const end = endOfProject(project);
  return (
    <>
      <h2>
        <bdi>{project.name}</bdi>
      </h2>
      <dl className="facts">
        <dt>Shape</dt>
        <dd>
          {shape}, {size?.width} × {size?.height}
        </dd>
        <dt>Length</dt>
        <dd>{end > 0 ? clock(end, project.frameRate) : "Nothing yet"}</dd>
        <dt>Frames</dt>
        <dd>{Math.round((num / den) * 100) / 100} a second</dd>
      </dl>
      <p className="quiet">Choose a clip on the timeline to change it here.</p>
    </>
  );
}

function GraphicClip({
  clip,
  graphic,
  project,
}: {
  clip: Clip;
  graphic: Graphic | undefined;
  project: Project;
}) {
  const editor = useEditor();
  const failure = useEditorState(({ failures }) => failures[graphic?.id ?? ""]);
  const clipProblem = useEditorState(({ clipProblems }) => clipProblems[clip.id]);
  const isCopying = useEditorState(({ copying }) => copying.includes(clip.id));
  if (!graphic)
    return (
      <Missing
        title="Missing graphic"
        text="This graphic is not in the project's folder any more. Delete the clip, or put the folder back and open the project again."
      />
    );
  return (
    <>
      <h2 title={wordsOf(graphic)}>
        <bdi>{graphic.name}</bdi>
      </h2>
      {failure ? (
        <Trouble text={failure}>
          <button
            type="button"
            className="button"
            onClick={() => void editor.drawAgain(graphic.id)}
          >
            Try again
          </button>
        </Trouble>
      ) : (
        clipProblem && <Trouble text={clipProblem} />
      )}
      {isCopying && (
        <p className="quiet inspector-note" role="status">
          Another clip shows this graphic too. This one is getting its own copy.
        </p>
      )}
      <GraphicSettings clip={clip} graphic={graphic} project={project} />
      <Speed clip={clip} project={project} />
      <Fades clip={clip} project={project} />
    </>
  );
}

function MediaClip({
  clip,
  item,
  open,
}: {
  clip: Clip;
  item: MediaItem | undefined;
  open: ProjectState;
}) {
  const editor = useEditor();
  const clipProblem = useEditorState(({ clipProblems }) => clipProblems[clip.id]);
  const { project } = open;
  const problem = (item && missingMedia(open).get(item.id)) ?? clipProblem;
  if (!item)
    return <Missing title="Missing file" text="This file is not in the project any more." />;
  const track = project.tracks.find(({ clips }) => clips.includes(clip));
  const [size] = project.sizes;
  const { width, height } = item;
  const isOtherShape =
    size && width && height && Math.abs(width / height - size.width / size.height) > 0.01;
  return (
    <>
      <h2 title={nameOf(item)}>
        <bdi>{nameOf(item)}</bdi>
      </h2>
      {problem && (
        <Trouble text={problem}>
          {missingMedia(open).has(item.id) && (
            <p className="quiet">
              Put it back into the folder “media” of the project, and open the project again.
            </p>
          )}
        </Trouble>
      )}
      {item.kind !== "image" && <Speed clip={clip} project={project} />}
      {item.hasAudio && <Volume clip={clip} />}
      {isOtherShape && track?.kind !== "sound" && (
        <label className="field">
          <span>Size in the picture</span>
          <select
            className="input"
            value={clip.fit}
            onChange={({ target }) =>
              void editor.edit(() => ({
                label: "Change size",
                edits: [{ type: "updateClip", clipId: clip.id, fit: target.value as Clip["fit"] }],
              }))
            }
          >
            <option value="cover">Fill the picture</option>
            <option value="contain">Show all of it</option>
          </select>
        </label>
      )}
      <Fades clip={clip} project={project} />
    </>
  );
}

const Missing = ({ title, text }: { title: string; text: string }) => (
  <>
    <h2>{title}</h2>
    <Trouble text={text} />
  </>
);

const Trouble = ({ text, children }: { text: string; children?: ReactNode }) => (
  <div className="trouble" role="alert">
    <p>{text}</p>
    {children}
  </div>
);

/** A value of a clip. What is typed is shown as it is, also before it is put within its bounds. */
function useClipValue(
  clip: Clip,
  field: "speedPercent" | "volumePercent" | "fadeIn" | "fadeOut",
  make: (project: Project, value: number) => EditRequest | undefined,
) {
  const editor = useEditor();
  const key = `${clip.id}/${field}`;
  const value = Number(useEditorState(({ typed }) => typed[key]) ?? clip[field]);
  return {
    value,
    onChange: (value: number, isHeld: boolean) =>
      editor.later(key, value, ({ project }, last) => make(project, Number(last)), isHeld),
    onRelease: () => editor.release(key),
  };
}

function Speed({ clip, project }: { clip: Clip; project: Project }) {
  const editor = useEditor();
  const speed = useClipValue(clip, "speedPercent", (project, percent) =>
    editor.changeSpeed(project, clip.id, percent),
  );
  return (
    <>
      <Slider label="Speed" unit="%" min={25} max={200} step={5} {...speed} />
      {editor.isCutOff(project, clip) && (
        <p className="quiet inspector-note" role="status">
          The end is cut off by the next clip
        </p>
      )}
    </>
  );
}

function Volume({ clip }: { clip: Clip }) {
  const volume = useClipValue(clip, "volumePercent", (_, percent) => {
    const volumePercent = Math.max(0, Math.min(200, Math.round(percent)));
    return {
      label: "Change volume",
      edits: [{ type: "updateClip", clipId: clip.id, volumePercent }],
    };
  });
  return <Slider label="Volume" unit="%" min={0} max={200} step={5} {...volume} />;
}

function Fades({ clip, project }: { clip: Clip; project: Project }) {
  const rate = project.frameRate.num / project.frameRate.den;
  const toFrames = (seconds: number) => Math.round(seconds * rate);
  const fadeIn = useClipValue(clip, "fadeIn", (now, frames) =>
    changeFade(now, clip.id, "fadeIn", frames),
  );
  const fadeOut = useClipValue(clip, "fadeOut", (now, frames) =>
    changeFade(now, clip.id, "fadeOut", frames),
  );
  // In tenths of a second, which is as fine as an eye can tell.
  const most = Math.max(0.1, Math.floor((clip.length / rate / 2) * 10) / 10);
  return [
    { label: "Fade in", fade: fadeIn },
    { label: "Fade out", fade: fadeOut },
  ].map(({ label, fade: { value, onChange, onRelease } }) => (
    <Slider
      key={label}
      label={label}
      unit=" s"
      min={0}
      max={most}
      step={0.1}
      value={value / rate}
      write={(seconds) => seconds.toFixed(1)}
      onChange={(seconds, isHeld) => onChange(toFrames(seconds), isHeld)}
      onRelease={onRelease}
    />
  ));
}
