# Commands between Rust and the screens

One of the three shared agreements in the [build design](../superpowers/specs/2026-12-28-motionwright-design.md). Rust owns the project and does all the work. The screens ask for things with commands and hear about changes through events.

## The groups

Each group has a file in `apps/desktop/src-tauri/src/commands/`, where the types and every command are described. Until a group is built, its commands answer "This part is not built yet."

| Group | What it does | Built in |
| --- | --- | --- |
| `app` | How the app and its helper are doing; start the helper again | Phase 0 |
| `project` | Create, open, close, recent projects | Phase 1 |
| `quit` | Closing the app: what the window has to do first, and what happens if the project cannot be saved | Phase 1 |
| `edits` | One command that takes any `Edit`, plus undo and redo | Phase 1 |
| `graphics` | List templates, create, copy. Changing settings is an edit | Phase 1 |
| `media` | Import, and what the window shows and plays of a file: video, picture, strip, waves, sound | Phase 1 |
| `preview` | Prepare a graphic's preview, and hear when its exact version is rendered | Phase 1 |
| `export` | Start, progress, cancel | Phase 1 |
| `setup` | Download Chrome and FFmpeg, report progress. Finding AI tools comes with the AI group | Phase 1 |
| AI | Find AI tools, start a task, stream its progress, stop it | Phase 2 |

`Edit` is defined in `crates/mw-project` and described in [the project format](project-format.md).

## The commands and events of Phase 1

Every command is `async` and can fail with a sentence for the user.

| Command | Answers with |
| --- | --- |
| `create_project(name, shape)` | `ProjectState`. The shape is `Wide`, `Tall` or `Square` |
| `open_project(folder)` | `ProjectState` |
| `choose_project()` | `ProjectState`, or nothing if the user picks no folder |
| `close_project(discard)` | Nothing. With `discard` it closes without saving |
| `recent_projects()` | A list of `{ name, folder, opened_at, missing }`, the latest first |
| `quit_without_saving()` | Nothing. The app ends |
| `quit_blocked_shown()` | Nothing |
| `ready_to_close(attempt, problem)` | Nothing. `attempt` is the number from `Closing`, and `problem` is empty or a sentence for the user |
| `apply_edit(request)`, `undo()`, `redo()` | `ProjectState` |
| `graphic_templates()` | A list of `{ engine, id, name, seconds }` |
| `add_graphic(template, track_id, start, new_track)` | `ProjectState` |
| `copy_graphic(graphic_id)` | The copy's id |
| `choose_media()`, `import_media(files)` | Nothing. `ImportChanged` tells the rest |
| `media_view(media_id)` | `MediaView` |
| `sound_url(media_id, speed_percent)` | The address of a WAV file |
| `prepare_graphic(graphic_id)` | `{ key, live_url, rendered_url }`, the last two may be `null` |
| `start_export(request)`, `cancel_export()` | Nothing. `ExportChanged` tells the rest |
| `show_export()` | Nothing. It shows the last finished export in its folder |
| `show_licences()` | Nothing. It shows the list of licences that came with the app in its folder |
| `setup_status()` | `SetupState` |
| `start_setup()` | Nothing. `SetupChanged` tells the rest |

| Event | Says |
| --- | --- |
| `ProjectChanged` | The new `ProjectState` |
| `SaveChanged` | Saved, saving, or failed with a reason |
| `Closing` | The user closes the app while a project is open. Nothing is saved yet. `attempt` is its number |
| `QuitBlocked` | The user wants to close the app, but the project cannot be saved, or the window has said that it is not ready, and why. `still_saving` is true when the only reason is that it is still being saved |
| `ImportChanged` | An `import_id`, its file, and how it is going: copying, preparing, done, failed or cancelled |
| `MediaViewChanged` | An item whose `media_view` is worth asking for again |
| `GraphicRendered`, `GraphicFailed` | A graphic, the `key` it was rendered for, and the video's address or the reason |
| `ExportChanged` | Rendering, combining, done, failed or cancelled |
| `SetupChanged` | Needed, downloading, checking, ready or failed |

Most commands answer quickly, so the window may tell the user that something is wrong after 15 seconds without an answer. These may take longer, and get no such limit:

- `choose_project`, `choose_media` and `start_export`, because they wait for the user to pick something.
- `sound_url`, because the sound may have to be made first.
- `add_graphic` and `copy_graphic`, because an engine has to make the graphic, and a graphic's files can be many or large.

What the types alone do not say:

- **`ProjectState` is all the window needs to draw a project.** `ProjectChanged` brings it after every change and every opening, also when a command has just answered with the same state.
- **The higher `revision` is the newer state.** It never goes down while the app runs, also not when another project is opened. The window ignores a state with a lower one than it shows.
- **`graphics` lists what is in use**: the graphics that a clip or a transition uses, and those that `copy_graphic` has made since the project was opened. One that was undone or is no longer used is not listed, though its folder is kept.
- **A project that cannot be saved is not closed.** `close_project(false)`, `create_project`, `open_project` and `choose_project` are then refused with the reason, and the project stays open. To try again, the window sends the same command once more. `close_project(true)` closes without saving and never waits, also not for a save that hangs. What was not saved stays in the project's journal and comes back when it is opened again, unless the journal could not be written either.
- **If `create_project` cannot make the new project**, the one that was open is opened again, without its undo steps. `ProjectChanged` tells so.
- **Closing the app asks the window first.** With a project open, `Closing` comes before anything is saved. The window sends the changes that it still holds back, waits for their answers, and calls `ready_to_close` with the `attempt` of that `Closing`. With an empty `problem` the app saves and ends. With a sentence in it, for example because a change was refused or an export is under way, nothing is saved or closed, and `QuitBlocked` comes with that sentence as its reason. If the user then tries again, `Closing` comes again, with another number.
- **`Closing` waits 3 seconds.** After that the app goes on as if the window were ready, so the window calls `ready_to_close` as soon as it can. Only the first answer to a `Closing` counts. One with another number than the one the app waits for changes nothing, so an answer that comes late is never taken for the next one.
- **A second attempt while the app waits for that answer** sends no second `Closing`. It is treated like one during the save: `QuitBlocked` comes, with the reason that the project is still being saved, and the 15 seconds below begin. The first attempt goes on meanwhile. If it fails, `QuitBlocked` comes once more with the real reason, always after that one, so the window shows the reason that came last, and the choices that go with it. `ready_to_close` does not stop the 15 seconds; only `quit_blocked_shown` does. `quit_without_saving` ends the app also while it waits, and nothing is saved then.
- **Closing the app saves next.** While that fails or takes long, the window stays, and `QuitBlocked` comes each time the user tries to close it. The window calls `quit_blocked_shown` as soon as it shows the question, and again for every later `QuitBlocked`, also when the question is already on the screen: otherwise the app ends while the user is reading it. The question says that the latest changes may be lost. Then it offers to try again, with `close_project(false)` and, once that has worked, `quit_without_saving`; to end the app as it is, with `quit_without_saving`; or to go on working, which needs no command. With `still_saving` it may not offer to go on working, because the app ends once the save has worked. With any other reason, `still_saving` is false and it offers all three. If a save that hung works after all, the app ends as the user had asked.
- **A window that does not answer traps nobody.** If the user tries to close it a second time and `quit_blocked_shown` does not come within 15 seconds, the app ends without saving, as after a crash.
- **Work under way is given up only if the user says so.** Closing the project ends its export and its imports, so the window asks before it leaves the project or lets the app close: go on working, or close anyway. For the app it answers `Closing` at once with a sentence in `problem`, and shows its question when `QuitBlocked` comes. Rust then waits for nothing, so the user can take their time, and each further attempt to close goes the same way: `Closing`, `ready_to_close`, `QuitBlocked`, `quit_blocked_shown`. When the work ends first, the question goes, and the project stays open. "Close anyway" is `close_project(false)`, and for the app then `quit_without_saving`, so a project that cannot be saved still stays. Rust itself does not ask: an app that gets no answer to `Closing` in time, or that Windows ends, closes with the work under way.
- **An imported file is an edit.** It is added with `addMedia`, as an undo step of its own, just before `ImportChanged` says it is done. Imports go on side by side or in turn; `import_id` tells them apart. Once the project is closed, or another is opened, its imports are cancelled. The last event of each is then that it was cancelled, also for one that had not begun.
- **Files that are imported together get room on the disk together.** If they do not fit, none of them is copied, and each one fails with the same reason, which says what all of them need and what is free. Imports that are going on keep their room, and 100 MB always stay free, so that the project can be saved.
- **No sound is left out silently.** A video whose sound cannot be read is refused, and the reason says so. One whose sound track is empty, or hidden as a whole by a cut, comes in as a video without sound.
- **A file that the project holds already is not copied again.** Its import is done with the `media_id` of the item that is there, and nothing is added.
- **`media_view` answers at once** and starts to make whatever is missing, also when the cache was deleted. While `preparing` is true, an empty field may still be filled; when it is false, empty means that the item has none. `MediaViewChanged` says to ask again. It is sent too when nothing more will come, so `preparing` always ends. What failed because the disk was full, or because FFmpeg could not be run, is tried again when the window asks another time; anything else, only when the file has changed or the project is opened again. If it comes while the window still waits for an answer, the window asks once more.
- **A large picture has a smaller copy for the window:** when its longer side is over 3840 pixels, or its file over 20 MB. The size in the project is that of the user's own file. A video's strip holds at most 600 pictures, so `every_frames` grows with a long video.
- **Without FFmpeg nothing is prepared.** Before the set-up is ready, `media_view` gives what is there with `preparing` false. Once it is ready, `MediaViewChanged` comes for each item that was asked for in the meantime.
- **The addresses** begin with `http://mwmedia.localhost/` on Windows and `mwmedia://localhost/` elsewhere, so the window takes them as they come. They hold only for the open project, and change when the file does. Pieces can be asked for with `Range`. An answer to `Range` can be shorter than asked: at most 4 MiB, and `Content-Range` says which part it is. A file over 256 MiB comes only in pieces.
- **`video_url` has a picture for each source frame**: frame `n` stands from `n ÷ rate` seconds on. To show it, seek to its middle, `(n + 0.5) ÷ rate`. Play the video muted, because its sound comes from `sound_url`.
- **`add_graphic` refuses a place that is taken**, as `moveClip` does and with the same sentence. Nothing changes then.
- **`new_track` makes the track of a new graphic in the same undo step.** It is empty, or `{ index, track }` as in the edit [`addTrack`](project-format.md#addtrack), and `track_id` is then the id of that track. If the place, the track or its id is refused, no graphic is made. If the graphic cannot be made, there is no track either.
- **`copy_graphic` is not an undo step.** To change one of two clips that show the same graphic, the window asks for a copy, then sends `setClipGraphic` and the change in one request, so that one undo takes back both.
- **A strip** is one image of many small pictures, in rows from left to right. Each is `width` by `height`, so the number in a row is the image's width divided by `width`. Picture `n` shows source frame `n × every_frames`. Rows keep a long video's strip within the size browsers can show.
- **Waves** (`peaks_url`) are bytes, one for each hundredth of a second at 100% speed: how loud its loudest moment is, from 0 for silence to 255.
- **A `key` names what a graphic looks like.** No two graphics have the same one, so a copy has its own. An event whose key is not the newest one is out of date and is ignored.
- **`prepare_graphic` also has the graphic rendered.** If that key is rendered already, `rendered_url` is filled and no event follows. Otherwise `GraphicRendered` or `GraphicFailed` is sent for the key, normally after `prepare_graphic` has answered; one that comes while the window still waits belongs to that answer. Asking again before it has come starts nothing new. After a failure, asking again tries again.
- **A `live_url` works until the graphic is prepared with a new key**, the project is closed, or 24 other graphics have been asked for since. Asking again always answers with one that works. It is `null` if there can be no live pages, because the computer let the app have no port. Then only the render is shown, once it is there.
- **The graphic asked for last is rendered first.** The window asks for one as the playhead comes near it, so Rust is not told where the playhead is. When a graphic is asked for with a new key, the render of its old key is given up. A render that is given up, for that or because the project was closed, sends nothing.
- **A `share`** goes from 0 to 1.

## The app as the screens see it

The screens call no generated binding directly. They are given an `App`, from `apps/desktop/src/real-app.ts`: an object with one method for each command, such as `createProject(name, shape)`, and one for each event, such as `onProjectChanged(listener)`.

- A command that fails rejects with an `Error` whose `message` is the sentence for the user.
- An `on…` method answers once it is listening, with a function that stops it.
- What Tauri itself says, for example about a number with a fraction where Rust takes whole ones, is no sentence for a user. It goes to the log, and the message is "That change could not be made."
- `onFilesDropped(listener)` is the one event that is not Rust's: Tauri tells the full paths of files dropped on the window. Because Tauri takes such drops, the browser's own drag and drop does not work inside the window on Windows. Drag clips with pointer events.
- The types come from `real-app.ts` too, under plain names: `Clip`, `Project`, `EditRequest`.

`realApp` is the one over the real commands. `createFakeApp()` in `fake-app.ts` makes one of the same type that keeps everything in memory, over the launch video in `crates/mw-project/tests/fixtures`. With it the screens run in an ordinary browser and in tests. It follows a command added in Rust only when it is written there too; the compiler says so. It also has `send(event, payload)`, to act out what does not happen by itself, such as files dropped on the window. After a save that failed, the project cannot be saved or closed there either, until a save is sent that worked; `closing` acts out closing the app, and waits without a limit for `readyToClose` with the same number; `quitBlocked` can also be sent by itself. It refuses the same edits as Rust: both have to pass [the same cases](project-format.md#edits). It renders graphics by itself, each to the same small video; `renderPace` sets how long that takes.

## Making a graphic

1. Rust picks the id, and `new_graphic` of the open project makes the folder.
2. The engine's `create` fills `src/`.
3. Rust writes `graphic.json` from what `describe` reports.
4. The graphic is added to the project, with an `addClip` for its clip in the same step, and an `addTrack` before it if the track is new.

If a step fails, or `describe` reports an error, the new folder is deleted. That happens by itself when `new_graphic`'s answer goes away without having been added. Copying a graphic makes a new folder and id in the same way; its `graphic.json` is written from the open project, because the file in the first folder can be a little older. `setClipGraphic` then points a clip at the copy.

## The pattern to copy

`apps/desktop/src-tauri/src/commands/app.rs` holds the first commands and the first event. The other groups are written the same way:

- A command is an `async` function marked `#[tauri::command]`. It does no work itself: it calls the part of Rust that does, and answers.
- What it takes and answers with are plain types that derive `specta::Type`. Field names are camelCase in TypeScript.
- State it needs is added with `.manage()` in its group's `prepare`, which `lib.rs` calls before the window exists, because the window can call a command as soon as it does. A plugin or an address scheme that only one group needs is added there too, so that groups do not all change `lib.rs`.
- A long job answers at once and reports through an event. Never make the window wait for a render.
- A failure is written for the user, in plain words. Technical detail goes to the log, with `log::error!`. The log is a file on the user's computer, so it must hold nothing of a project but the names of files.

On the screens' side, `apps/desktop/src/App.tsx` shows the three rules that are easy to miss:

- Listen first, then ask for the present state. Otherwise a change in between is lost.
- An event that arrives while a command is being answered is newer than the answer, and wins.
- A command or a listener can be refused. Show that, with a way to try again.

## Adding a command

1. Write it in its group's file.
2. Add it to `api` in `src/lib.rs`.
3. Name it in `build.rs`.
4. Allow it in `capabilities/default.json`.
5. Write the TypeScript side again: `cargo test -p motionwright-desktop -- --ignored write_bindings`.

The window can call only what steps 3 and 4 name. Tests fail if the places disagree or if the TypeScript is out of date. `apps/desktop/src/generated/bindings.ts` is never edited by hand.

## Who may call them

Only the app's own window. A graphic's preview runs in a sandboxed frame on an address of its own and must not be able to reach any command, because graphics may be written by an AI tool or come from a stranger. `packages/preview-clock/safety/window.ts` tries that in the built app on Windows, each time GitHub builds it.
