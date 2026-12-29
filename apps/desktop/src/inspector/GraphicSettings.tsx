import type { ReactNode } from "react";
import type { Clip, Graphic, Project, Setting, SettingValue } from "../real-app.ts";
import { nameOf, settingValue, useEditor, useEditorState } from "../state.ts";
import { Slider } from "../ui/slider.tsx";

/** The families that come with the app, for graphics. They are in packages/engine-hyperframes. */
const FONTS = [
  ...["Figtree", "Sofia Sans Extra Condensed", "Unbounded", "Fredoka", "Gloock"],
  ...["Courier Prime", "Caveat", "Cairo"],
];

/** The settings of a graphic, as it lists them. Its colours stand together in one row. */
export function GraphicSettings({
  clip,
  graphic,
  project,
}: {
  clip: Clip;
  graphic: Graphic;
  project: Project;
}) {
  const colours = graphic.settings.filter(({ type }) => type === "colour");
  return graphic.settings.map((setting) => {
    const props = { clip, graphic, setting };
    if (setting.type !== "colour") {
      return <OneSetting key={setting.id} {...props} project={project} />;
    }
    if (setting !== colours[0]) return null;
    return (
      <fieldset key="colours" className="field">
        <legend>{colours.length === 1 ? "Colour" : "Colours"}</legend>
        <div className="swatches">
          {colours.map((one) => (
            <Colour key={one.id} {...props} setting={one} />
          ))}
        </div>
      </fieldset>
    );
  });
}

type SettingProps = { clip: Clip; graphic: Graphic; setting: Setting };

function useSetting({ clip, graphic, setting }: SettingProps) {
  const editor = useEditor();
  const key = `${clip.id}/${setting.id}`;
  const typed = useEditorState(({ typed }) => typed[key]);
  return {
    value: typed ?? settingValue(graphic, setting.id) ?? "",
    set: (value: SettingValue, isHeld = false) =>
      editor.setValue(clip.id, setting.id, value, isHeld),
    send: () => editor.release(key),
  };
}

const Field = ({ label, children }: { label: string; children: ReactNode }) => (
  // biome-ignore lint/a11y/noLabelWithoutControl: the control is among the children
  <label className="field">
    <span>{label}</span>
    {children}
  </label>
);

function OneSetting(props: SettingProps & { project: Project }) {
  const { setting, project } = props;
  const { value, set, send } = useSetting(props);
  /** For what is chosen with one click, so that nothing more is to come. */
  const choose = (next: SettingValue) => {
    set(next);
    send();
  };
  const { label } = setting;
  switch (setting.type) {
    case "text": {
      const most = setting.maxLength ?? Infinity;
      return (
        <Field label={label}>
          <input
            type="text"
            className="input"
            dir="auto"
            value={String(value)}
            onChange={({ target, nativeEvent }) => {
              // What is being put together with an input method is cut only when it is whole.
              const isWhole = !(nativeEvent as InputEvent).isComposing;
              const text = target.value;
              if (isWhole) set([...text].slice(0, most).join(""));
              // Nor is it sent before that.
              else set(text, true);
            }}
            onCompositionEnd={({ currentTarget }) =>
              set([...currentTarget.value].slice(0, most).join(""))
            }
            onBlur={send}
            onKeyDown={({ key }) => key === "Enter" && send()}
          />
        </Field>
      );
    }
    case "font": {
      const fonts = FONTS.includes(String(value)) ? FONTS : [String(value), ...FONTS];
      return (
        <Field label={label}>
          <select
            className="input"
            value={String(value)}
            onChange={(event) => choose(event.target.value)}
          >
            {fonts.map((font) => (
              <option key={font}>{font}</option>
            ))}
          </select>
        </Field>
      );
    }
    case "choice":
      return (
        <Field label={label}>
          <select
            className="input"
            value={String(value)}
            onChange={(event) => choose(event.target.value)}
          >
            {setting.options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </Field>
      );
    case "image": {
      const pictures = project.media.filter(({ kind }) => kind === "image");
      const isOther = value !== "" && !pictures.some(({ file }) => file === value);
      return (
        <>
          <Field label={label}>
            <select
              className="input"
              value={String(value)}
              onChange={(event) => choose(event.target.value)}
            >
              <option value="">No picture</option>
              {isOther && <option value={String(value)}>{nameOf({ file: String(value) })}</option>}
              {pictures.map((item) => (
                <option key={item.id} value={item.file}>
                  {nameOf(item)}
                </option>
              ))}
            </select>
          </Field>
          {pictures.length === 0 && (
            <p className="quiet inspector-note">Import a picture first, then choose it here.</p>
          )}
        </>
      );
    }
    case "toggle":
      return (
        <label className="toggle">
          <input
            type="checkbox"
            checked={value === true}
            onChange={(event) => choose(event.target.checked)}
          />
          {label}
        </label>
      );
    case "number": {
      const { min = 0, max = 100, step = 1 } = setting;
      return (
        <Slider
          label={label}
          unit=""
          {...{ min, max, step }}
          value={Number(value)}
          onChange={(next, isHeld) => set(Math.max(min, Math.min(max, next)), isHeld)}
          onRelease={send}
        />
      );
    }
    case "colour":
      return null;
  }
}

/** A colour is `#RRGGBB`, or `#RRGGBBAA` where it lets something through. That part is kept. */
function Colour(props: SettingProps) {
  const { value, set, send } = useSetting(props);
  const { label } = props.setting;
  const [solid, seeThrough] = [String(value).slice(0, 7), String(value).slice(7)];
  return (
    <span className="swatch" style={{ background: solid }} title={label}>
      <input
        type="color"
        aria-label={label}
        value={solid.toLowerCase()}
        onChange={(event) => set(`${event.target.value.toUpperCase()}${seeThrough}`)}
        onBlur={send}
      />
    </span>
  );
}
