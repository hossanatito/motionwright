# Phase 1: Editor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A person on Windows builds a video from starter graphics, footage and sound, edits it, undoes it, and exports an MP4, without a terminal and without AI.

**Architecture:** Rust owns the open project and every change to it. The React screens hold a copy, draw the timeline and run one preview clock. The Node helper loads the HyperFrames plugin and prepares previews and renders. FFmpeg makes editing copies, sound files and the final MP4.

**Tech Stack:** As Phase 0, plus `chrome-headless-shell`, a Windows build of FFmpeg with x264, `tauri-plugin-dialog`, `tauri-plugin-single-instance`, and IBM Plex Sans for the screens.

**Spec:** `docs/superpowers/specs/2026-12-28-motionwright-design.md`, with `docs/product-requirements.md`, `docs/notes/phase-1-answers.md` and `docs/notes/for-phase-1.md`. The shared agreements are in `docs/agreements/`.

## Before building starts

- The owner approved this plan on 29 December 2026 and asked for all of it in one run. So the tasks that hold whatever the sync test says (1 to 6 and 9) start at once, on a branch of their own. Tasks 7, 8 and 10 wait until the sync test has passed on the owner's laptop. If only the rendered graphics passed, `LIVE_GRAPHICS` in Task 7 is `false` and the preview plays rendered graphics only. Nothing else changes.
- Phase 1 joins `main` after Phase 0, each through its own pull request.

## Global Constraints

Everything under "Global Constraints" in the Phase 0 plan still holds. Added for this phase:

- **The look** is `docs/design/editor-look.png`. Colours: window `#1F1F1F`, panels `#2D2D2D`, timeline and stage `#262626`, fields `#1C1C1C`, lines `#454545`, text `#DEDEDE`, quiet text `#9B9B9B` (lightened where it falls under 4.5:1), selection `#F4F1E8`, playhead `#E8643C`, graphic clips `#5A6690`, sound clips `#3D5548` with `#9CC4AB` waves. Font: IBM Plex Sans, shipped with the app.
- **No AI and no chat panel.** Nothing on screen mentions them.
- **One shape per project:** wide 1920×1080, tall 1080×1920 or square 1080×1080. Export is that size or twice it, so wide goes up to 3840×2160.
- **Deleting a clip leaves its gap.** Closing a gap moves only the later clips on that track.
- **Projects** are made in `Documents/MotionWright/<name>/`. Imported files are copied into `media/`.
- **The original footage is never changed,** and the export always reads it, never the editing copy.
- **Only Rust uses the internet,** and only to download Chrome and FFmpeg. The window's own network is blocked.
- **Every action works from the keyboard,** and every control has a name a screen reader can say.
- **HyperFrames** stays at exactly `0.10.80`.

## Review Focus

1. **A phone video with an uneven frame rate, turned sideways, or in HDR:** it plays upright with believable colours, stays in step with its sound, and the export matches the preview. Pinned in Tasks 3 and 9.
2. **The disk fills up during an import, a save or an export:** the app says so, the project on disk stays whole, and no half file is left. Pinned in Tasks 2, 3 and 9.
3. **The download on first launch breaks off** (no internet, a hotel login page, closing the app): the next try carries on or starts cleanly, and a wrong file is never used. Pinned in Task 6.
4. **The app or computer dies while someone is editing:** at most the last two seconds are lost, and the project opens. Pinned in Tasks 2 and 10.
5. **A long headline, emoji, or right-to-left text in a starter graphic:** nothing is cut off, in any of the three shapes. Pinned in Task 5.

## How the work is split

| Track | Tasks | Owns |
| --- | --- | --- |
| Base | 1 | Shared types and empty stand-ins, everywhere |
| A. Project | 2 | `crates/mw-project`, `src-tauri/src/commands/{project,edits}.rs` |
| B. Media | 3 | `crates/mw-media`, `commands/media.rs` |
| C. Graphics | 4, 5 | `packages/engine-hyperframes`, `packages/helper`, `packages/engine-api`, `commands/graphics.rs` |
| D. Set-up | 6 | `crates/mw-runtime`, `commands/setup.rs`, `helper_host.rs` |
| E. Preview | 7 | `packages/preview-clock`, `commands/preview.rs`, `src-tauri/src/preview_server.rs` |
| F. Screens | 8 | `packages/timeline-ui`, `apps/desktop/src` |
| G. Export | 9 | `crates/mw-export`, `commands/export.rs` |
| Join | 10 | Merge, whole-app tests, workflows, notices, checklist |

Task 1 is merged first. The tracks then run side by side, each in its own worktree, against the stand-ins, as many at once as the computer can build: first Tasks 2, 4 and 6; then 3, 5 and 9, which use them; then 7 and 8, which wait for the sync test. Step 5 of Task 4 is done at the start of Task 5, because it needs Tasks 2 and 6. A track that needs a shared type changed asks the controller; it does not change it alone. `lib.rs`, `build.rs`, `capabilities/default.json` and the generated bindings are written once in Task 1 and changed only by the controller. Each task is reviewed when it finishes, and the whole branch at the end.

---

### Task 1: Agreements for the phase

**Files:**
- Create: `crates/{mw-media,mw-export}`, `packages/{engine-hyperframes,preview-clock,timeline-ui}` (empty, tested by CI)
- Create: `apps/desktop/src-tauri/src/commands/{mod,app,project,edits,graphics,media,preview,export,setup}.rs`, replacing `commands.rs`
- Create: `apps/desktop/src/fake-app.ts`, `docs/agreements/helper-methods.md`, `docs/agreements/fixtures/timing.json`
- Modify: `docs/agreements/{commands,engine-interface}.md`, `packages/engine-api/src/{types,conformance}.ts`, `crates/mw-runtime/src/lib.rs`, `lib.rs`, `build.rs`, `capabilities/default.json`, `ci.yml`

**Interfaces, produced for every other task.** All commands are `async`; `Result` errors are a sentence for the user.

```rust
// project, edits
create_project(name: String, shape: Shape) -> ProjectState        // Shape: Wide, Tall, Square
open_project(folder: String) -> ProjectState
choose_project() -> Option<ProjectState>                          // Windows' own folder window
close_project() -> ()
recent_projects() -> Vec<RecentProject>                           // { name, folder, opened_at, missing }
apply_edit(request: EditRequest) -> ProjectState
undo() -> ProjectState;  redo() -> ProjectState
struct ProjectState { revision: u64, folder: String, project: Project, graphics: Vec<Graphic>, problems: Vec<Problem>, undo: Option<String>, redo: Option<String> }
event ProjectChanged(ProjectState)
event SaveChanged(SaveStatus)                                     // Saved, Saving, Failed { reason }

// graphics
graphic_templates() -> Vec<GraphicTemplate>                       // { engine, id, name, seconds }
add_graphic(template: String, track_id: TrackId, start: Frames) -> ProjectState
copy_graphic(graphic_id: GraphicId) -> GraphicId              // a copy no clip uses yet; not an undo step

// media
choose_media() -> ();  import_media(files: Vec<String>) -> ()
event ImportChanged { file, state }                               // Copying { share }, Preparing { share }, Done { media_id }, Failed { reason }
media_view(media_id: MediaId) -> MediaView                        // { video_url, picture_url, strip: { url, every_frames, width, height }, peaks_url }, each an Option
sound_url(media_id: MediaId, speed_percent: u32) -> String        // 48 kHz stereo WAV, pitch kept

// preview
prepare_graphic(graphic_id: GraphicId) -> GraphicPreview          // { key, live_url }
event GraphicRendered { graphic_id, key, url }
event GraphicFailed { graphic_id, key, reason }

// export
start_export(request: ExportRequest) -> ();  cancel_export() -> () // { scale: 1 | 2 }; asks where to save
event ExportChanged(ExportState)                                  // Rendering { share }, Combining { share }, Done { file }, Failed { reason }, Cancelled

// set-up
setup_status() -> SetupState;  start_setup() -> ()
event SetupChanged(SetupState)                                    // Needed { bytes }, Downloading { what, done, total }, Checking, Ready, Failed { reason }
```

```rust
// mw-runtime, used by Tasks 4, 7 and 9
impl Helper { pub fn job(&self, method: &str, params: Value) -> Job; }
impl Job {
    pub fn progress(&mut self) -> &mut Receiver<Progress>;        // { done, total, message }
    pub fn cancel(&self);                                         // asks once; `finished` still answers
    pub async fn finished(self) -> Result<Value, HelperError>;    // after a cancel: when the work has stopped
}
pub struct Tools { pub chrome: PathBuf, pub ffmpeg: PathBuf, pub ffprobe: PathBuf }
pub async fn run_tool(program: &Path, args: &[OsString], cancel: CancellationToken, line: impl FnMut(&str)) -> Result<(), ToolError>; // written in Task 1; Task 6 adds the job object
```

```ts
// Helper methods: engine/list, engine/create, engine/describe, engine/preparePreview, engine/render, engine/still, helper/ping
// Params: { engine: string; ctx: Omit<EngineContext, "log">; request }, each request as in types.ts
// Added to types.ts:
interface EngineManifest { templates: { id: string; name: string; seconds: number }[] }
interface EngineContext { fontsDir: string }
interface GraphicTarget { scale?: 1 | 2 }   // pixels are size × scale; the layout is that of size
```

`timing.json` holds cases of `{ clip, timelineFrame, sourceFrame, opacity, volume }` for trim, speeds 10 to 1000%, fades, overlaps and a held last frame. Rust and TypeScript are both tested against it, so preview and export cannot disagree.

- [ ] **Step 1: Write `timing.json`** and its description in `project-format.md`, worked out by hand from "How a clip plays".
- [ ] **Step 2: Add the types and commands.** Each command answers `Err("This part is not built yet.")`. `every_command_is_named_in_every_place` and `bindings_are_up_to_date` pass.
- [ ] **Step 3: Write `fake-app.ts`:** the same commands and events in memory, over the `launch-video` fixture, so Tasks 7 and 8 run in an ordinary browser.
- [ ] **Step 4: Add `scale` and `templates` to the engine tests** and make the plain engine pass: scale 2 of 320×180 gives 640×360 pixels with the layout unchanged, within 2% of the picture when shrunk.
- [ ] **Step 5: Write `run_tool`** with tests: it gives each line as it comes, keeps the last lines for an error, ends the program at once on a cancel, and opens no console window.
- [ ] **Step 6: Add a macOS job to `ci.yml`** that compiles the app and runs the Rust and TypeScript tests. It is reported and does not block.
- [ ] **Step 7: Run every check. Commit.**

---

### Task 2: Project, undo and saving

**Files:** `crates/mw-project/src/{apply,history,store,lock,recent}.rs`, `commands/{project,edits}.rs`; tests in `crates/mw-project/tests/{apply,history,store}.rs`

**Interfaces, produced:**

```rust
pub struct Document { pub project: Project, pub graphics: BTreeMap<GraphicId, Graphic> }
pub fn apply(document: &Document, request: &EditRequest) -> Result<Document, EditError>;
pub struct OpenProject; // create, open, state, apply, undo, redo, add_graphic_folder, close
```

A new project has four empty tracks, from back to front: Music, Voice, Footage, Graphics. `apply` is pure: it returns a new document or an error, never half a change. Undo keeps the documents before each step, up to 200 steps, and lasts until the project is closed. The disk gets `motionwright.json` and any changed `graphic.json`, each written to a new file, flushed and swapped in, at most 2 seconds after an edit. An edit is also appended at once to `.motionwright/history/journal.jsonl`, which is cleared after each save and replayed when a project opens.

- [ ] **Step 1: Write failing `apply` tests:** one per edit, using the example in `project-format.md`; the split table; every refusal in the format document; two edits in one request where the state between them breaks a rule and the end does not.
- [ ] **Step 2: Write a failing property test:** for 10,000 random valid requests, `undo` gives back the exact document, and `redo` the exact result.
- [ ] **Step 3: Implement** `apply` and history.
- [ ] **Step 4: Write failing store tests:** a program killed at every point of a save leaves a project that opens with the old or new state; a journal with a torn last line replays the rest; a full disk gives `Failed` and leaves the old files whole; a name such as `CON`, `a/b` or `Zoë's film` makes a folder Windows accepts, and a taken name gets a number.
- [ ] **Step 5: Implement** the store. A project open in another copy of the app is refused through an operating-system lock on `.motionwright/open.lock`: "This project is already open in another window."
- [ ] **Step 6: Connect the commands.** A second start of the app brings the first window forward.
- [ ] **Step 7: Run everything. Commit** as edits, history, store, commands.

---

### Task 3: Media

**Files:** `crates/mw-media/src/{probe,import,editing_copy,strip,peaks,sound,serve}.rs`, `commands/media.rs`; tests with files made by FFmpeg in `crates/mw-media/tests/`

**Interfaces:** consumes `Tools`, `run_tool` and `Edit::AddMedia`; produces `media_view`, `sound_url`, and for Task 9 `pub fn original(project: &Path, item: &MediaItem) -> PathBuf` and `pub async fn sound_at_speed(tools: &Tools, project: &Path, item: &MediaItem, speed_percent: u32, cancel: CancellationToken) -> Result<PathBuf, MediaError>`, the same file the preview plays.

A video is **played as it is** when it is H.264, 8-bit 4:2:0, at most 1920×1080, upright, BT.709 or unmarked, of even frame rate equal to the project's, with a keyframe at least every 2 seconds. Any other gets an **editing copy**: H.264 at the project's frame rate, longest side at most 1920, turned upright, HDR brought to BT.709, a keyframe every 15 frames, no sound. Everything made here goes in `.motionwright/cache/` under a name made from the source's content and the recipe, so it can be deleted and is made again.

- [ ] **Step 1: Write failing probe tests** for: even and uneven frame rates; turned 90°; HEVC 10-bit HLG; 29.97 footage in a 30 project; MP3, WAV, M4A; PNG, JPEG, transparent PNG; a text file named `.mp4` and an empty file, each refused in plain words.
- [ ] **Step 2: Write failing import tests:** a taken name gets a number; the same file twice is offered as the one already there; too little disk space is refused before copying, with how much is needed; a cancel or failure leaves nothing in `media/`.
- [ ] **Step 3: Write a failing timing test:** in an editing copy of an uneven 60-second video with a frame counter and a click each second, frame `n` shows the source at `n` ÷ frame rate within one frame, and each click lands within one frame of its number.
- [ ] **Step 4: Implement** probing, import, editing copies, strips (one picture a second, 120 px high), peaks (100 a second) and sounds at a speed (`atempo`, chained outside 50 to 200%).
- [ ] **Step 5: Implement serving** on the `mwmedia` scheme: byte ranges, only files of the open project's `media/` and cache, answered off the window's thread, tested with a 6 GB sparse file and with `..`, encoded and absolute paths refused.
- [ ] **Step 6: Connect the commands. Run everything. Commit.**

---

### Task 4: HyperFrames plugin

**Files:** `packages/engine-hyperframes/src/{index,create,describe,preview,render,settings}.ts`, `packages/helper/src/engines.ts`, `commands/graphics.rs`, `apps/desktop/scripts/prepare-runtime.mjs`

**Interfaces:** consumes `Engine` and the helper methods; produces `hyperframes: Engine`, and the handlers `createServer` is given.

- [ ] **Step 1: Run `defineEngineTests`** on an empty plugin with a template `engine-test`. Expected: FAIL.
- [ ] **Step 2: Implement** until it passes, building on `spikes/sync-test/tools/{render-hyperframes,bundle-preview}.mjs` and the engine interface's advice on cancelling. The preview seeks with `window.__player.renderSeek(seconds)`. The runtime, GSAP and fonts are copied into each preview from inside the app; nothing is fetched.
- [ ] **Step 3: Prove scale 2** for all three shapes. If HyperFrames' presets have no square, draw at twice the device scale instead, and say so in the report.
- [ ] **Step 4: Add the engine handlers** to the helper, with `helper/ping`. An unknown engine is refused by name. The helper sets the no-tracking switches before HyperFrames loads.
- [ ] **Step 5: Implement `commands/graphics.rs`** as "Making a graphic" in `commands.md` says. `copy_graphic` makes the copy's folder and adds it to the open project. The screens call it before a hand edit when another clip uses the same graphic, then send `setClipGraphic` and the change in one request, so that one undo takes back both.
- [ ] **Step 6: Ship it:** `prepare-runtime.mjs` puts the plugin and only its production packages in `runtime/`, without any browser. No path in it is over 150 characters. Record the installer's size.
- [ ] **Step 7: Check `npm audit`'s findings** against what the plugin can reach, and list each with a verdict in `docs/notes/hyperframes-audit.md`.
- [ ] **Step 8: Run everything. Commit.**

---

### Task 5: The four starter graphics

**Files:** `packages/engine-hyperframes/templates/{opening-title,name-label,call-out,end-card}/`, `packages/engine-hyperframes/fonts/` (eight open-licence families, with licences)

| Template | Seconds | Settings, in this order |
| --- | --- | --- |
| Opening title | 4 | Headline, second line, font, text colour, accent colour, position (left, centre) |
| Name label | 4 | Name, role, font, text colour, panel colour, side (left, right) |
| Call-out | 3 | Text, font, text colour, panel colour, corner (four) |
| End card | 4 | Logo, headline, web address, font, text colour, background colour |

Each comes in during its first second and then stays: its last frame is the finished picture. It never leaves by itself, so stretching its clip on the timeline keeps it on screen longer, with no change to the graphic. `add_graphic` gives the clip a 12-frame fade-out, which takes it off. The first text setting is what the timeline writes on the clip. The four share one manner without looking the same. Use the frontend-design skill for them.

- [ ] **Step 1: Write failing tests** for each template in each shape, with real Chrome: the engine tests pass; at every fifth frame after the first second, and on the last, no text is cut off, overlaps other text or leaves the picture, with the defaults, with 80 characters, one 40-letter word, emoji, Arabic, and an empty second line; an end card without a logo has no hole.
- [ ] **Step 2: Build** the four until they pass. Text shrinks to fit, down to half its size, then wraps.
- [ ] **Step 3: Make a contact sheet** of all four in all shapes and look at it. The controller sends it to the owner.
- [ ] **Step 4: Commit.**

---

### Task 6: Set-up and the helper

**Files:** `crates/mw-runtime/src/{download,tools,job,process_group,helper}.rs`, `commands/setup.rs`, `helper_host.rs`, `apps/desktop/src-tauri/tools.json`

`tools.json` pins each program's version, address, size and SHA-256. Chrome is `chrome-headless-shell` for `win64` from `storage.googleapis.com/chrome-for-testing-public`, at the version HyperFrames 0.10.80's Puppeteer asks for. FFmpeg is a pinned release with x264, libvpx and ProRes from a publisher FFmpeg's own site lists. Both go in the user's local app data, not the project.

- [ ] **Step 1: Write failing download tests** against a local server: a broken connection carries on where it stopped; a server without ranges starts again; a wrong checksum is deleted and named; a web page in place of the file, a full disk, and closing half-way are each a clear failure with a retry; an unpacked path outside the folder is refused; a ready tool is not fetched again.
- [ ] **Step 2: Implement** downloads and set-up, using the system's proxy settings.
- [ ] **Step 3: Write failing process tests:** killing the app with Task Manager leaves no helper, Chrome or FFmpeg (a Windows job object; a process group elsewhere); no console window appears for any program, `taskkill` included.
- [ ] **Step 4: Implement `Job`,** progress and cancel-then-wait, keeping `request`.
- [ ] **Step 5: Notice a stuck helper:** `helper/ping` every 10 seconds while work is running; after 30 seconds without an answer it is ended and started again, and its jobs fail with "The graphics helper stopped answering."
- [ ] **Step 6: Run everything,** with the real downloads on GitHub's Windows machine. **Commit.**

---

### Task 7: Preview

**Files:** `packages/preview-clock/src/{clock,schedule,steering,sound,stage,index}.ts`, `src-tauri/src/preview_server.rs`, `commands/preview.rs`

**Interfaces, produced for Task 8:**

```ts
export function createStage(element: HTMLElement, app: PreviewSource): Stage;
type PreviewSource = Pick<App, "prepareGraphic" | "mediaView" | "soundUrl" | "onGraphicRendered" | "onGraphicFailed">; // App is the type of fake-app.ts
interface Stage {
  setProject(state: ProjectState): void;
  play(): void; pause(): void; seek(frame: number): void;
  readonly frame: number; readonly playing: boolean;
  on(event: "frame" | "playing" | "problem", listener): () => void;
  close(): void;
}
export function sourceFrame(clip: Clip, timelineFrame: number): number;
export function levels(clip: Clip, timelineFrame: number): { opacity: number; volume: number };
```

The clock, the steering and what they learned come from `spikes/sync-test/app/src`, rewritten with tests and not copied whole. Sound is read in 10-second pieces of the WAV and scheduled on the audio clock, so it leads. A graphic plays live until `GraphicRendered` arrives, then its transparent video replaces it on a still or hidden frame.

Graphics are served by a small Rust server on `127.0.0.1` at a random port, each preview under its own random address, because Tauri treats its own schemes as trusted.

- [ ] **Step 1: Write failing tests** for `sourceFrame` and `levels` against `timing.json`, for which clips are loaded (those within 2 seconds of the playhead), and for steering with the sync test's stop cases of 120 ms to 3 s.
- [ ] **Step 2: Implement** the stage. In Chrome, a 60-second project of two footage tracks, two graphics and music holds every layer within one frame, measured with the sync test's markers.
- [ ] **Step 3: Write failing safety tests, run in WebView2 on GitHub's Windows machine:** a hostile graphic cannot call a command, read `mwmedia`, the parent or another preview, or reach a listening server by fetch, image, WebRTC, preconnect or leaving its page.
- [ ] **Step 4: Implement** the server, the policy in `engine-interface.md`, and the network switches in the window's browser arguments, keeping those that wry sets.
- [ ] **Step 5: Implement `commands/preview.rs`:** one render at a time, the graphic under the playhead first; a newer edit cancels the older render; results are kept in the cache by source, values, size, frame rate and engine version.
- [ ] **Step 6: Say what is wrong on the stage** when a graphic fails or footage is missing, with the rest still playing. **Run everything. Commit.**

---

### Task 8: Screens and timeline

**Files:** `packages/timeline-ui/src/`, `apps/desktop/src/{start,setup,editor,media,inspector,export}/`, `apps/desktop/src/state.ts`; tests beside them, and `apps/desktop/e2e/` with Playwright against `fake-app.ts`

**Interfaces:** consumes the generated bindings and `createStage`; produces the whole window. `packages/timeline-ui` turns gestures into `EditRequest`s through pure functions: `moveClips`, `trimStart`, `trimEnd`, `splitAt`, `closeGap`, `snap`.

| Screen | Holds |
| --- | --- |
| Start | New project (name and shape), open, recent projects |
| Set-up | What is downloaded and why, one progress bar, retry. Projects open once it is done, because even an import needs FFmpeg |
| Editor | As the picture: media and graphics, stage and transport, settings of the selected clip, timeline |
| Export | Size, where it is saved, progress, cancel, then "Show in folder" |

Keys: Space plays; arrows step a frame, with Shift ten; S splits; Delete removes; Ctrl+Z and Ctrl+Y undo and redo; Ctrl with + and − zooms; Home and End.

- [ ] **Step 1: Write failing tests for the pure functions:** snapping to clip edges, the playhead and 0, within 8 screen pixels; a move onto another clip stops at its edge; trimming cannot pass the ends of footage or sound; a graphic may be stretched, and holds its last frame; closing a gap moves only later clips on that track, in one undo step; speed changes keep the clip's start.
- [ ] **Step 2: Implement** the timeline: strips and waves only for what is in view, smooth with 500 clips.
- [ ] **Step 3: Write failing whole-window tests** against the fake: make a project, import, add a title, type a headline and see it on the clip and stage, drag, trim, split, delete, close the gap, undo it all to the start, export, cancel. The same journey with the keyboard only.
- [ ] **Step 4: Implement** the screens. Dragging sends one edit, when it ends. Typing sends one edit after 400 ms of quiet or on leaving the field, and is one undo step.
- [ ] **Step 5: Cover the unhappy states:** nothing imported yet, missing media, a failed save, a failed graphic, a command that does not answer in 15 seconds.
- [ ] **Step 6: Compare** the editor at 1440×900 and 1280×720, at 100% and 150% scaling, with the picture. Check contrast, focus and names with axe. **Commit.**

---

### Task 9: Export

**Files:** `crates/mw-export/src/{plan,graph,run,cache}.rs`, `commands/export.rs`; tests in `crates/mw-export/tests/`

**Interfaces:** consumes `Helper::job`, `run_tool`, `Tools`, `original` and `sound_at_speed`; produces `pub fn plan(document: &Document, scale: u32) -> ExportPlan`, which is pure, and `pub async fn export(plan: ExportPlan, tools: &Tools, helper: &Helper, cancel: CancellationToken, progress: impl FnMut(ExportState)) -> Result<PathBuf, ExportError>`.

The MP4 is H.264 High, 4:2:0, BT.709 and marked so, CRF 18, 48 kHz stereo AAC at 320 kbit/s, ready to stream. Graphics are rendered to ProRes 4444 and kept in the cache. The file is written beside its final name and renamed when it is whole.

- [ ] **Step 1: Write failing plan tests** against `timing.json`: layer order, gaps as black, hidden and muted tracks, `cover` and `contain`, overlaps, held last frames, sounds that start and end between AAC blocks.
- [ ] **Step 2: Write failing whole-export tests** with marked material: every 50th frame of the MP4 shows the frame numbers the plan says; every click is within one frame; the length is exact; a tall, square and twice-size export; a 30000/1001 project.
- [ ] **Step 3: Implement.** Pass FFmpeg its filter graph in a file, so that 300 clips do not pass Windows' limit on command length.
- [ ] **Step 4: Write failing trouble tests:** cancel at each stage answers within 7 seconds and leaves no file or program; a full disk and a file open in a player are said in plain words; a name already taken is replaced only after Windows' own question; the computer does not sleep during an export.
- [ ] **Step 5: Prove reuse:** a second export renders no graphic, and changing one headline renders one.
- [ ] **Step 6: Connect the commands. Run everything. Commit.**

---

### Task 10: Join and hand over

**Files:** `apps/desktop/e2e/windows/`, `.github/workflows/{windows-app,mac-app}.yml`, `docs/checklists/phase-1.md`, `docs/notes/for-phase-2.md`, `README.md`, `THIRD-PARTY-NOTICES.txt` (generated)

- [ ] **Step 1: Merge** the tracks and replace the fake with the real commands. The controller settles shared files.
- [ ] **Step 2: Write the whole-app test** and run it on GitHub's Windows machine against the installed app, in a folder with a space and an accent: real downloads, an uneven phone-like video, a sound, all four graphics, edits, undo, an export checked frame by frame, then the app killed two seconds after an edit and opened again with that edit there.
- [ ] **Step 3: Compare preview and export** in WebView2 at 8 frames, with the sync test's rule for a match.
- [ ] **Step 4: Build on macOS** and list where its screenshots differ. This does not block.
- [ ] **Step 5: Generate the third-party notices** for Rust, npm, fonts and Node, ship them, and fail the build when one is missing. FFmpeg's and Chrome's licences are shown where they are downloaded.
- [ ] **Step 6: Write the owner's checklist:** make a real video from their own footage in one sitting, with what to look for and how to report it, and time it from the end of the downloads.
- [ ] **Step 7: Whole-branch review,** fixes, all workflows green, then hand over to the owner.

**Phase 1 is finished when** the owner makes and exports a video of their own on their laptop within 15 minutes of the downloads ending, its preview stays in step, and the work is on `main` through a pull request the owner approved.

## Where each note from Phase 0 goes

| Note | Task |
| --- | --- |
| Children end with the app; progress; waiting for a cancel; a hung helper | 6 |
| Time to clean up; engine calls and fonts; HyperFrames' dependencies | 1, 4 |
| No commands and no network for graphics; fonts and modules in previews | 7 |
| One project, two copies of the app | 2 |
| Third-party notices | 10 |
| Engine tests for straight alpha, BT.709 and no sound | 4 |
| Crash dumps, early-closing output, reused parent ids | Not in this phase: rare, and nothing is lost |
| An edit of its own for chat | Phase 2 |

## Decisions made here, not by the owner

- Undo lasts until the project is closed. After that, earlier steps are gone.
- Closing a gap moves one track only.
- There is no moving or resizing of a picture inside the frame, beyond filling or fitting it. The project format has no place for it yet.
- Transitions between clips wait for Phase 6. Overlapping clips are refused by the timeline.
- The starter graphics come in with movement and leave with a plain fade, so that they can be stretched freely.
- Eight fonts are shipped. The user's own fonts come with the brand kit in Phase 3.
- Unsigned test installers go on until Phase 6, as the design says.
