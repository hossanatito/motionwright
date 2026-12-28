# Commands between Rust and the screens

One of the three shared agreements in the [build design](../superpowers/specs/2026-12-28-motionwright-design.md). Rust owns the project and does all the work. The screens ask for things with commands and hear about changes through events.

## The groups

| Group | What it does | Added in |
| --- | --- | --- |
| App | How the app and its helper are doing; start the helper again | Phase 0, built |
| Project | Create, open, close, recent projects | Phase 1 |
| Edits | One `apply edit` command that takes any `Edit`, plus undo and redo. Rust answers with the new state: the project, its graphics (each `graphic.json`) and the problems the project rules find now | Phase 1 |
| Graphics | List templates, create, copy. Changing settings stays in Edits | Phase 1 |
| Media | Import, list, thumbnails, waveforms | Phase 1 |
| Preview | Prepare a graphic's preview, ask for its exact rendered version | Phase 1 |
| Export | Start, progress, cancel | Phase 1 |
| Set-up | Download Chrome and FFmpeg, report progress. Finding AI tools comes with the AI group | Phase 1 |
| AI | Find AI tools, start a task, stream its progress, stop it | Phase 2 |

`Edit` is defined in `crates/mw-project` and described in [the project format](project-format.md).

## Making a graphic

1. Rust picks the folder name and the id, and makes the folder.
2. The engine's `create` fills `src/`.
3. Rust writes `graphic.json` from what `describe` reports.
4. The clip is added with `addClip`.

If a step fails, or `describe` reports an error, Rust deletes the folder. Copying a graphic makes a new folder and id in the same way; `setClipGraphic` then points a clip at the copy.

## The pattern to copy

`apps/desktop/src-tauri/src/commands.rs` holds the first commands and the first event. Each new group gets a file of its own beside it, written the same way:

- A command is an `async` function marked `#[tauri::command]`. It does no work itself: it calls the part of Rust that does, and answers.
- What it takes and answers with are plain types that derive `specta::Type`. Field names are camelCase in TypeScript.
- State it needs is added with `.manage()` on the builder in `lib.rs`, not in `setup`, because the window can call a command as soon as it exists.
- A long job answers at once and reports through an event. Never make the window wait for a render.
- A failure is written for the user, in plain words. Technical detail goes to the log.

On the screen's side, `apps/desktop/src/App.tsx` shows the three rules that are easy to miss:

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

Only the app's own window. A graphic's preview runs in a sandboxed frame on an address of its own and must not be able to reach any command, because graphics may be written by an AI tool or come from a stranger. That still has to be [proved in WebView2](../notes/for-phase-1.md).
