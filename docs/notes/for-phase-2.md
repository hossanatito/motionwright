# What Phase 1 leaves for Phase 2

Things decided, learned or put off while building the editor. The Phase 2 plan must place each point under "Must be done" in a task, or say why not. Numbers without a computer beside them were measured on a Linux machine with 4 cores.

## Must be done

- **An edit of its own for chat.** `setGraphicValue` always means a change by hand and marks the setting in `editedByHand` (`crates/mw-project/src/apply.rs`). A chat edit may not alter such a value: the rules are in [Project format](../agreements/project-format.md).
- **Versions of a graphic.** The format says that a graphic's folder is copied to `.motionwright/history/` before an AI changes it, so that undo can bring it back. Nothing does that yet. Undo knows only the edits of the timeline and of values.
- **A graphic made by AI.** `new_graphic(name)` gives a folder, and `.add(request)` puts the graphic and its clip into the project as one undo step (`commands/project.rs`). It is deleted by itself if it is never added. The app calls `describe` only when a graphic is made (`commands/graphics.rs`), so an AI edit has to call it again.
- **Stills and the guide.** The helper can make a still (`engine/still`), but no command of the app uses it, and the self-check needs one. The engine's `guide()` cannot be asked for through the helper at all, and its text has been kept short until now (`packages/engine-hyperframes/src/index.ts`).
- **A limit on what a graphic may use.** Nothing limits memory. A graphic with 10 workers took 3.1 GB, and an endless loop that changes `location.hash`, the history or the title fills about 5 GB in 10 to 26 seconds, before the 90 seconds are up that a silent Chrome gets (`packages/engine-hyperframes/src/patience.ts`). With graphics from an AI this is no longer rare.
- **Other people's installers.** Two licences are for the owner to look at before anyone else gets an installer: the Rust crate `option-ext` is under MPL-2.0, and the part that packs the installer under CPL-1.0, with an exception for installers (`apps/desktop/scripts/licences/`).

## Decisions that bind

- **No GSAP.** Its licence does not allow a free visual animation tool to ship it. Templates and the guide use CSS animations and the browser's own. HyperFrames' examples that need GSAP are reported and have to be rewritten. The sync test in `spikes/` contains it, so never publish that.
- **A frame depends only on its time.** The page's clock stands at the frame's time. CSS transitions are reported as a problem and `setInterval` is warned about; `setTimeout` keeps real time.
- **A script that fails stops the export,** also on frame 0 and also if nothing looks wrong. The preview reports it and goes on.
- **A graphic's own words are never shown to the user or kept in the log.** They see fixed sentences, with the file and the line. What the script said is in `problems[].message` of `describe`, and that is what the AI needs to mend it. Never write a job's error message to the log.
- **A clip has no place or size inside the picture** beyond filling or fitting it, and the project format has no field for that. Transitions have a format and an export, but no screen, and the preview shows them as cuts.
- **Changes are made strictly in order.** One that is slow holds up those after it. A graphic that has been added clears redo, like any step. Undo ends when the project closes.
- **A command is added in five places:** see [Commands](../agreements/commands.md). The screens then need it in both `apps/desktop/src/real-app.ts` and `fake-app.ts`.

## Graphics and engines

- **Not on the frame's clock:** dates through `Intl`, `crypto.getRandomValues`, workers, and frames inside the page.
- `describe` and `preparePreview` cannot be cancelled. They run into their time limits at most.
- A graphic gets 15 seconds of its own time for each step, a slow computer up to 90, and a render 5 minutes for such waits together. A Chrome that hangs while it starts is not started again.
- If Chrome's drawing part ends on the way, the render stops and asks for another try (`painter.ts`). A driver that restarts without ending it is not noticed, and a graphic that always brings it down is told to try again each time.
- A file of about 75 MB or more inside a graphic breaks the connection to Chrome.
- **An older Chrome can draw a graphic wrongly without a word.** Chrome 153 lacks `drawElementImage`, and one of HyperFrames' effects was simply missing from the render. The Chrome that the app fetches (158) has it. Run the tests of `packages/engine-hyperframes` with the new one before its version in `tools.json` changes.
- Every job starts a Chrome of its own, each still too. Nothing else may connect to it while it draws, or the background is no longer transparent.
- Emoji come from the computer's own font. Vietnamese is drawn partly by the computer in seven of the eight fonts, so it looks mixed.

## Preview

- Each live graphic has a random host out of 256 and a process of its own, about 40 MB each. Six are live at once (`packages/preview-clock/src/pages.ts`). Memory was measured with Chrome on Linux only.
- Any new way out of a graphic's page belongs in `packages/preview-clock/safety/hostile.html`. `safety/window.ts` tries them all in the built app on Windows, as WebView2 changes on its own.
- **Browsers say nothing of a switch they don't know,** and full Chrome and the headless shell know different ones. Only the last `--disable-features` counts. A switch that protects needs a test that sees it work.
- A graphic can still send packets to the preview server's own port on this computer. The server does not listen for them, though another program could be on that number.
- **Cheaper copies of the last picture.** `new VideoFrame(video)` took 0.0 ms, and the copy that is drawn now (`packages/preview-clock/src/film.ts`) 15 to 18 ms, at 1080p without a graphics card. It needs `crossOrigin` on the videos, and only one such frame may be kept at a time. Not tried with hardware decoding.
- The preview misses scripts that are written into the page late, and errors in a frame inside the graphic. The export finds them.
- A sound file that does not answer is silent for some seconds before it is asked for again. If the window is held up for over 5 seconds without sound, playing stops.

## Project

- A graphic's folder is kept when nothing uses it, and never listed. There is no way to clean up yet.
- After a power cut the last second or two can be missing. A journal that does not fit the files is kept as `journal-unused.jsonl`.
- If a project cannot be saved, the user can try again or close without saving. There is no "save a copy".
- Not checked when a project opens: that its fonts are there, and that its engine is installed.
- Starting the app again in the moment in which it still closes, about 0.2 seconds, does nothing.

## Footage and sound

- **Refused:** HEIC, AVIF, TIFF and Photoshop pictures, WebP that moves, and a video whose sound cannot be used. Importing such a video without its sound needs a new field in `ImportChanged`.
- **An imported file appears only when its lighter copy is done.** One second of 4K HDR, made as phones film it, took 1.75 seconds, so 10 minutes of it would take about 17. Decoding on the graphics card is not used, and would be a task of its own.
- **Nothing in `.motionwright/cache` is ever cleared:** old renders of each change, sounds as WAV (about 690 MB an hour, again for each speed), and what exports keep.
- A JPEG that is cut off half way is imported without a word. The estimate of the room on the disk is too low for grainy film.

## Export

- Graphics are rendered over their whole length, also when a clip shows a part.
- Sounds that are too loud together are cut off, alike in the preview and the export. A limiter would have to go into both.
- An FFmpeg that hangs is not noticed. The user can cancel.
- A damaged place in the footage can come out black without a message.
- **Time, on 4 busy cores, so only a guide:** 300 clips of 20 frames each (200 seconds) in Full HD took 570 seconds. An hour of one clip took 19 minutes, but at only 320×180. An hour in Full HD has not been measured.
- **Memory of FFmpeg:** 1.1 to 1.7 GB for 4K footage in a Full HD export, and close to 4 GB for three 4K HDR layers with two graphics in a 4K export. It does not grow with the length.
- **Measured on GitHub's Windows machine:** a film of 16 seconds with four graphics took 82 seconds. The window differed from the video by at most 0.08 % with rendered graphics and 0.81 % with live ones.

## Running and testing

- A program that writes a file writes under another name and renames it when it is whole, because closing the app ends it on the way (`run_tool` in `crates/mw-runtime`). Closing takes at most 8 seconds.
- A helper that does not answer for 60 seconds counts as stuck and is replaced. So an adapter may not keep Node busy that long.
- After a crash of the app, Windows ends everything it started. Linux and macOS are sure to end the helper only.
- A proxy that is set by a script (PAC) is most likely not followed for the downloads.
- A new package without a licence text stops the build. So will the window's first `import()` in running code, until `"\0vite/preload-helper.js"` is in `virtual` in `apps/desktop/scripts/notices.mjs`.
- `cargo run -p mw-runtime --example fetch-tools` fetches the Chrome and FFmpeg that the app uses. Test with those: other versions behave differently.
- On Linux the app's own window shows neither live graphics nor renders, so the whole-app test uses Chrome in its place (`packages/preview-clock/safety/linux-window.ts`).
- No one has used the editor with a real screen reader yet.
