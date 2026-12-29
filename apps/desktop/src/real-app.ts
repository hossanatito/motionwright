// The app as the screens see it: one method for each command and one `on…` method for each event.
// `fake-app.ts` makes another one of the same type, so no screen knows which of the two it has.
// Screens and packages take the types from here too, and not from the generated bindings.
import type { InvokeOptions } from "@tauri-apps/api/core";
import { commands, events } from "./generated/bindings.ts";

// The bindings hold two forms of some types: `_Serialize`, as Rust writes them, with every field
// there, and `_Deserialize`, as Rust reads them, where a field with a default may be left out.
export type {
  AppStatus,
  ChoiceOption,
  Clip_Serialize as Clip,
  ClipId,
  ClipSource,
  Edit_Deserialize as Edit,
  EditRequest_Deserialize as EditRequest,
  ExportRequest,
  ExportState,
  Fit,
  FrameRate,
  Graphic_Serialize as Graphic,
  GraphicFailed,
  GraphicId,
  GraphicPreview,
  GraphicRendered,
  GraphicTemplate,
  HelperStatus,
  ImportChanged,
  ImportState,
  MediaId,
  MediaItem_Serialize as MediaItem,
  MediaKind,
  MediaView_Serialize as MediaView,
  OutputSize,
  Problem,
  Project_Serialize as Project,
  ProjectState_Serialize as ProjectState,
  RecentProject,
  SaveStatus,
  Setting_Serialize as Setting,
  SettingValue,
  SetupState,
  Shape,
  Strip,
  Track_Serialize as Track,
  TrackId,
  TrackKind,
  Transition,
} from "./generated/bindings.ts";

type Commands = typeof commands;
type Events = typeof events;

type Method<Command> = Command extends (...args: infer Args) => Promise<infer Answer>
  ? (
      ...args: Required<Args> extends [...infer Own, InvokeOptions] ? Own : never
    ) => Promise<[Answer] extends [null] ? void : Answer>
  : never;

type Payload<Event extends Events[keyof Events]> = Parameters<
  Parameters<Event["listen"]>[0]
>[0]["payload"];

/**
 * A method that fails rejects with an `Error` whose message is a sentence for the user. An `on…`
 * method answers once it is listening, with a function that stops it.
 */
export type App = { [Name in keyof Commands]: Method<Commands[Name]> } & {
  [Name in keyof Events as `on${Capitalize<Name>}`]: (
    listener: (payload: Payload<Events[Name]>) => void,
  ) => Promise<() => void>;
};

/** The app behind the window. */
export const realApp = Object.fromEntries([
  ...Object.entries(commands).map(([name, command]) => [name, method(command)]),
  ...Object.entries(events).map(([name, event]) => [
    `on${name.charAt(0).toUpperCase()}${name.slice(1)}`,
    (listener: (payload: unknown) => void) => event.listen(({ payload }) => listener(payload)),
  ]),
]) as App;

function method(command: Commands[keyof Commands]) {
  return async (...args: unknown[]) => {
    try {
      return await (command as (...args: unknown[]) => Promise<unknown>)(...args);
    } catch (error) {
      // Rust's answer is the bare sentence.
      throw error instanceof Error ? error : new Error(String(error));
    }
  };
}
