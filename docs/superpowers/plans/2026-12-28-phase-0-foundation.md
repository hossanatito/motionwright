# Phase 0: Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prove two engines, footage and sound can stay in sync in Tauri on Windows, and lay down the app skeleton and shared agreements that Phases 1 to 7 build on.

**Architecture:** A Cargo workspace and a pnpm workspace share one repository. A thin Tauri shell starts a Node helper through a tested Rust crate. The project format is defined in Rust and the engine interface in TypeScript. The sync test is a separate throwaway app under `spikes/sync-test`, outside both workspaces.

**Tech Stack:** Rust 1.100, Tauri 2.13, tauri-specta, Node 22.24.0, pnpm 10.28.0, TypeScript 7, React 19, Vite 8, Vitest 5, Biome 2, HyperFrames 0.10.80, Remotion 4.0.552, FFmpeg, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-28-motionwright-design.md` (and `docs/product-requirements.md`)

## Global Constraints

- Windows 10 and 11 (64-bit) is the target. Linux is where code is built and tested, not a supported platform.
- App licence is Apache 2.0. Every `package.json` has `"license": "Apache-2.0"` and `"private": true`; every crate has `license.workspace = true` and `publish = false`.
- HyperFrames packages are pinned to exactly `0.10.80`. Remotion packages are pinned to exactly `4.0.552` and appear only under `spikes/sync-test`.
- Node is pinned to `22.24.0`; pnpm to `10.28.0` through `packageManager`. Both lockfiles are committed.
- Time is whole frames, `u32` in Rust. A project has one frame rate, 30 by default.
- JSON field names are camelCase, in files and in messages.
- The helper's standard output carries only protocol messages; logs go to standard error.
- Graphics run in a frame with `sandbox="allow-scripts"` and never `allow-same-origin`, with no network access.
- No tracking. Set `HYPERFRAMES_NO_TELEMETRY=1` and `DO_NOT_TRACK=1` for every process that loads HyperFrames.
- No console window may appear on Windows when the app starts another program.
- Text the user sees is plain English with no code names.
- Tests are written first. Commits are small and carry no AI model names.

## Review Focus

1. **The helper dies or never answers** (antivirus, missing file): the app says so in plain words and offers a retry, and does not hang. Pinned in Task 2 and Task 3.
2. **The app is installed under a path with spaces or non-English letters** (`C:\Users\Zoë Smith\...`): the helper still starts. Pinned in Task 2.
3. **A project file from a newer MotionWright, or a damaged one**: opening it is refused with a reason, and the file is never changed. Pinned in Task 4.
4. **A project file naming media outside its folder** (`../../secrets.txt`, `C:\...`): refused. Pinned in Task 4.
5. **The sync test runs on a screen that is not 60 Hz, or its window is hidden or minimised part-way**: the result says the run is not valid and does not report a false pass or fail. Pinned in Task 7.

## How the work is split

| Track | Tasks | Owns |
| --- | --- | --- |
| Base | 1 | Root files, `.github/workflows/ci.yml`, empty packages |
| A. Skeleton | 2, 3 | `crates/mw-runtime`, `packages/helper`, `apps/desktop`, `.github/workflows/windows-app.yml` |
| B. Project format | 4 | `crates/mw-project`, `docs/agreements/project-format.md` |
| C. Engine interface | 5 | `packages/engine-api`, `docs/agreements/engine-interface.md` |
| D. Sync test | 6, 7, 8 | `spikes/sync-test`, `.github/workflows/sync-test.yml` |
| Join | 9 | Merge, `docs/agreements/commands.md`, hands-on checklist |

Track D shares no file with any other task, so it starts alongside Task 1. Tracks A, B and C start when Task 1 is merged. Each track has its own git worktree and local branch, and no track edits another's folders. Only the controller pushes, and only to `update/keen-maxwell-re6jf3`. Lockfile conflicts at the join are settled by regenerating the lockfile, not by hand.

---

### Task 1: Repository base

**Files:**
- Create: `LICENSE` (Apache 2.0 text), `README.md`, `.gitignore`, `.editorconfig`, `.gitattributes` (`* text=auto eol=lf`), `.node-version`, `rust-toolchain.toml` (channel `1.100.1`, components `rustfmt`, `clippy`)
- Create: `Cargo.toml` (workspace; members `crates/*`; exclude `spikes`), `package.json`, `pnpm-workspace.yaml` (`apps/*`, `packages/*`), `tsconfig.base.json`, `biome.json` (ignores `spikes`, `dist`, `target`, generated files)
- Create: `crates/mw-project/{Cargo.toml,src/lib.rs}`, `crates/mw-runtime/{Cargo.toml,src/lib.rs}` (empty libraries with a doc comment)
- Create: `packages/helper/{package.json,tsconfig.json,src/index.ts}` (`@motionwright/helper`), `packages/engine-api/{package.json,tsconfig.json,src/index.ts}` (`@motionwright/engine-api`)
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Produces root scripts used by every later task: `pnpm lint` (Biome check), `pnpm typecheck` (`pnpm -r typecheck`), `pnpm test` (`pnpm -r test`). Every package defines `typecheck` and `test`.
- Produces Cargo workspace dependencies `serde` (derive), `serde_json`, `thiserror`, `tokio`, `uuid` (v4, serde), and `[workspace.package]` with edition 2024 and licence.

- [ ] **Step 1: Create the files above.** The README says what MotionWright is in three sentences taken from the PRD's summary, that it is not usable yet, and how to run the four checks below.
- [ ] **Step 2: Write `ci.yml`.** Runs on every push and pull request. Two jobs, `ubuntu-24.04` and `windows-2025` through a matrix, `fail-fast: false`. Steps: checkout; Rust from `rust-toolchain.toml` with a Cargo cache; pnpm and Node 22.24.0 with a pnpm cache; `pnpm install --frozen-lockfile`; `pnpm lint`; `pnpm typecheck`; `pnpm test`; `cargo fmt --all --check`; `cargo clippy --workspace --all-targets -- -D warnings`; `cargo test --workspace`. `permissions: contents: read`.
- [ ] **Step 3: Run every CI command locally.** Expected: all exit 0.
- [ ] **Step 4: Commit** as `Set up the Rust and TypeScript workspaces`.

---

### Task 2: Node helper and the Rust crate that runs it

**Files:**
- Create: `packages/helper/src/{protocol.ts,server.ts,main.ts}`, `packages/helper/build.mjs` (esbuild, one file `dist/helper.mjs`, platform node, format esm)
- Test: `packages/helper/test/server.test.ts`
- Create: `crates/mw-runtime/src/{lib.rs,protocol.rs,helper.rs}`
- Test: `crates/mw-runtime/tests/helper.rs`, `crates/mw-runtime/tests/fixtures/*.mjs`

**Interfaces:**
- The protocol is JSON-RPC 2.0, one message per line, UTF-8, on standard input and output.
  - Request `helper/hello` with `{ protocol: 1 }` returns `{ protocol: 1, helperVersion: string, nodeVersion: string }`.
  - Notification `job/cancel` with `{ requestId }`. The cancelled request answers with error code `-32001`, message `cancelled`.
  - Notification from helper `job/progress` with `{ requestId, done, total, message? }`.
  - An unknown method answers `-32601`; an unreadable line answers `-32700` with `id: null`.
  - The helper exits with code 0 when its standard input closes.
- TypeScript: `createServer(options: { input: Readable; output: Writable; handlers: Record<string, Handler> }): { closed: Promise<void> }` with `type Handler = (params: unknown, job: { signal: AbortSignal; progress(done: number, total: number, message?: string): void }) => Promise<unknown>`.
- Rust, consumed by Task 3:

```rust
pub struct HelperConfig { pub node: PathBuf, pub script: PathBuf, pub env: Vec<(String, String)>, pub start_timeout: Duration }
pub struct HelperInfo { pub protocol: u32, pub helper_version: String, pub node_version: String }
pub enum HelperError { CannotStart(String), TimedOut, Stopped { code: Option<i32>, last_log: String }, WrongProtocol { expected: u32, found: u32 }, Remote { code: i64, message: String }, Cancelled }
impl Helper {
    pub async fn start(config: HelperConfig) -> Result<Helper, HelperError>; // says hello before returning
    pub fn info(&self) -> &HelperInfo;
    pub async fn request(&self, method: &str, params: serde_json::Value) -> Result<serde_json::Value, HelperError>;
    pub async fn stopped(&self); // resolves when the process ends
    pub async fn stop(self);     // closes stdin, waits 2 s, then kills
}
```

- [ ] **Step 1: Write failing helper tests** in `server.test.ts`: hello returns protocol 1 and `process.version`; two requests on one chunk both answer; a message split across chunks (including inside a multi-byte character) is read whole; unknown method gives `-32601`; a bad line gives `-32700` and the next request still works; cancel aborts the signal and answers `-32001`; a throwing handler answers with an error and the server keeps running; closing input resolves `closed`.
- [ ] **Step 2: Run** `pnpm --filter @motionwright/helper test`. Expected: FAIL.
- [ ] **Step 3: Implement** the three files and the build. `main.ts` redirects `console.log` to standard error before anything else loads.
- [ ] **Step 4: Run** the tests and `pnpm --filter @motionwright/helper build && node packages/helper/dist/helper.mjs < /dev/null; echo $?`. Expected: PASS, then `0`.
- [ ] **Step 5: Write failing Rust tests**, using small `.mjs` fixtures run by the `node` on PATH so no build order is needed: `start_reads_hello`; `missing_node_is_cannot_start`; `silent_helper_times_out` (timeout 300 ms, the process is dead afterwards); `crash_reports_last_log` (fixture writes `boom` to standard error, exits 3; pending requests also fail with `Stopped { code: Some(3), last_log }` containing `boom`); `wrong_protocol_is_refused`; `path_with_spaces_and_accents` (script copied under a temp folder named `Zoë Smith`); `answers_match_requests_out_of_order`; `dropping_helper_ends_process`; `stray_stdout_line_is_ignored`.
- [ ] **Step 6: Run** `cargo test -p mw-runtime`. Expected: FAIL.
- [ ] **Step 7: Implement** `helper.rs` with `tokio::process`, `kill_on_drop(true)`, and on Windows the `CREATE_NO_WINDOW` flag (`0x0800_0000`). Keep the last 20 lines of standard error for `last_log`.
- [ ] **Step 8: Run** `cargo test -p mw-runtime`, clippy and the pnpm checks. Expected: PASS.
- [ ] **Step 9: Commit** in two commits, helper then crate.

---

### Task 3: Desktop app and Windows installer

**Files:**
- Create: `apps/desktop/{package.json,index.html,vite.config.ts,tsconfig.json}`, `apps/desktop/src/{main.tsx,App.tsx,styles.css}`, `apps/desktop/src/generated/bindings.ts` (generated, committed)
- Test: `apps/desktop/src/App.test.tsx`
- Create: `apps/desktop/src-tauri/{Cargo.toml,build.rs,tauri.conf.json,capabilities/default.json,icons/*}`, `apps/desktop/src-tauri/src/{main.rs,lib.rs,commands.rs,helper_host.rs}`
- Create: `apps/desktop/scripts/prepare-runtime.mjs`
- Modify: `Cargo.toml` (add member `apps/desktop/src-tauri`), `.github/workflows/ci.yml` (Linux WebKit packages)
- Create: `.github/workflows/windows-app.yml`

**Interfaces:**
- Consumes `mw_runtime::{Helper, HelperConfig, HelperError}` from Task 2.
- Produces the pattern later phases follow for commands. In `commands.rs`, with `specta::Type`:

```rust
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum HelperStatus { Starting, Ready { helper_version: String, node_version: String }, Failed { reason: String } }
pub struct AppStatus { pub app_version: String, pub helper: HelperStatus }
#[tauri::command] async fn app_status(..) -> AppStatus;
#[tauri::command] async fn retry_helper(..) -> AppStatus;
pub struct HelperStatusChanged(pub HelperStatus); // event
```

- [ ] **Step 1: Write failing screen tests** in `App.test.tsx` (Testing Library, generated bindings mocked): `Starting` shows "Getting MotionWright ready…"; `Ready` shows "MotionWright is ready" with the app version; `Failed` shows "MotionWright couldn't start its video engine", the reason, and a "Try again" button that calls `retryHelper`; an event changes the screen without a reload.
- [ ] **Step 2: Implement the shell.** Identifier `org.motionwright.desktop` (not ending in `.app`, which clashes with macOS bundles), product name `MotionWright`, window 1280×800, minimum 1024×640. `helper_host.rs` owns the helper, starts it in the background after the window opens with a 15-second limit, emits `HelperStatusChanged`, notices when it stops, restarts it once by itself, then reports `Failed`. `reason` is a plain sentence made from `HelperError`, with the last log line after it.
- [ ] **Step 3: Generate the types** with `tauri-specta`, versions pinned exactly (`=2.0.0-rc.30`, `specta =2.0.0-rc.29`, `specta-typescript =0.0.16`). A Rust test `bindings_are_up_to_date` exports to a temp file and compares it with `src/generated/bindings.ts`, so a stale file fails CI.
- [ ] **Step 4: Write `prepare-runtime.mjs`.** Builds the helper and fills `src-tauri/resources/runtime/` (git-ignored) with `helper.mjs` and Node. For Windows it downloads `https://nodejs.org/dist/v22.24.0/win-x64/node.exe` and checks SHA-256 `f691be7921d1e32d13307f3ed4ef16958d2ea36b69586c5a51043cbd220ca825`; elsewhere it copies the running Node. Tauri's `beforeBuildCommand` and `beforeDevCommand` run it. The resources ship through `bundle.resources`.
- [ ] **Step 5: Lock the window down.** A content security policy allowing only the app's own origin and Tauri's messages; `capabilities/default.json` grants only core events and the app's commands.
- [ ] **Step 6: Run the real app here.** `pnpm --filter @motionwright/desktop tauri build --debug --no-bundle`, then a test script `apps/desktop/scripts/smoke.mjs` that starts the built app through `tauri-driver` (2.2.0) and waits up to 30 seconds for the text "MotionWright is ready". Run it under `xvfb-run`. Expected: PASS. Take a screenshot and look at it.
- [ ] **Step 7: Write `windows-app.yml`.** On every push, on `windows-2025`: build with `tauri build --bundles nsis` (`installMode: currentUser`), run `smoke.mjs` against the built program with the matching Edge driver, install silently into a folder and check that the installed program also reaches "ready", then upload the installer as artifact `MotionWright-Windows-installer`.
- [ ] **Step 8: Run all checks and commit.**

---

### Task 4: Project format and edits

**Files:**
- Create: `crates/mw-project/src/{lib.rs,project.rs,graphic.rs,edit.rs,load.rs,validate.rs}`
- Test: `crates/mw-project/tests/{format.rs,validate.rs,edit.rs}`, `crates/mw-project/tests/fixtures/launch-video/` (a complete example project folder)
- Create: `docs/agreements/project-format.md`

**Interfaces:** (all types derive `Debug, Clone, PartialEq, Serialize, Deserialize`; also `specta::Type` behind a `specta` feature pinned to `=2.0.0-rc.29`; ids are UUID strings in newtypes `ProjectId`, `TrackId`, `ClipId`, `MediaId`, `GraphicId`)

```rust
pub const FORMAT_VERSION: u32 = 1;
pub type Frames = u32;
pub struct Project { format_version: u32, id: ProjectId, name: String, frame_rate: FrameRate, sizes: Vec<OutputSize>, tracks: Vec<Track>, media: Vec<MediaItem> }
pub struct FrameRate { num: u32, den: u32 }                     // default 30/1
pub struct OutputSize { id: String, width: u32, height: u32 }   // "16x9" 1920×1080, "9x16" 1080×1920, "1x1" 1080×1080
pub struct Track { id: TrackId, kind: TrackKind, name: String, muted: bool, hidden: bool, clips: Vec<Clip> } // first track is at the back
pub enum TrackKind { Graphics, Footage, Sound }
pub struct Clip { id: ClipId, source: ClipSource, start: Frames, length: Frames, trim_start: Frames, speed_percent: u32, volume_percent: u32, fade_in: Frames, fade_out: Frames, fit: Fit, transition_in: Option<Transition> }
pub enum ClipSource { Graphic { graphic_id: GraphicId }, Media { media_id: MediaId } } // tagged by "type"
pub enum Fit { Cover, Contain }
pub struct Transition { matte: GraphicId, length: Frames }
pub struct MediaItem { id: MediaId, file: String, kind: MediaKind, length: Option<Frames>, width: Option<u32>, height: Option<u32>, has_audio: bool }
pub enum MediaKind { Video, Audio, Image }

pub struct Graphic { format_version: u32, id: GraphicId, name: String, engine: EngineRef, length: Frames, settings: Vec<Setting>, values: BTreeMap<String, SettingValue>, edited_by_hand: BTreeSet<String> }
pub struct EngineRef { id: String, version: String }
pub struct Setting { id: String, label: String, group: SettingGroup, kind: SettingKind } // group: Text, Colour, Font, Timing, Other
pub enum SettingKind { Text { default: String, max_length: Option<u32> }, Number { default: f64, min: Option<f64>, max: Option<f64>, step: Option<f64> }, Colour { default: String }, Toggle { default: bool }, Choice { default: String, options: Vec<ChoiceOption> }, Font { default: String }, Image { default: Option<String> } }
pub enum SettingValue { Text(String), Number(f64), Toggle(bool) } // untagged
impl Graphic { pub fn value(&self, setting_id: &str) -> Option<SettingValue>; } // the stored value, else the default

pub enum Edit { // tagged by "type"
  RenameProject { name }, SetSizes { sizes },
  AddTrack { index: u32, track }, RemoveTrack { track_id }, MoveTrack { track_id, index: u32 }, UpdateTrack { track_id, name: Option, muted: Option, hidden: Option },
  AddMedia { item }, RemoveMedia { media_id },
  AddClip { track_id, clip }, RemoveClip { clip_id }, MoveClip { clip_id, track_id, start }, TrimClip { clip_id, start, length, trim_start }, SplitClip { clip_id, at, new_clip_id },
  UpdateClip { clip_id, speed_percent: Option, volume_percent: Option, fade_in: Option, fade_out: Option, fit: Option }, SetTransition { clip_id, transition: Option<Transition> },
  SetGraphicValue { graphic_id, setting_id, value }, ResetGraphicValue { graphic_id, setting_id },
}
pub struct EditRequest { label: String, edits: Vec<Edit> } // one undo step

pub fn parse_project(json: &str) -> Result<Project, LoadError>;
pub fn parse_graphic(json: &str) -> Result<Graphic, LoadError>;
pub enum LoadError { Damaged { detail: String }, TooNew { found: u32, supported: u32 }, Invalid { problems: Vec<Problem> } }
pub fn validate_project(project: &Project) -> Vec<Problem>;
pub fn validate_graphic(graphic: &Graphic) -> Vec<Problem>;
pub struct Problem { path: String, message: String } // path like "tracks[0].clips[2].length"
```

This task defines and checks shapes. Applying edits, undo and saving belong to Phase 1.

- [ ] **Step 1: Write failing format tests:** the fixture project and its two graphics parse and serialise back to the same JSON value; missing optional fields take these defaults: `trimStart` 0, `speedPercent` 100, `volumePercent` 100, fades 0, `fit` `cover`, `transitionIn` null, `muted` and `hidden` false; `formatVersion: 2` gives `TooNew { found: 2, supported: 1 }` even when other fields are unknown; cut-off JSON gives `Damaged`; every `Edit` variant round-trips and has the tag shown in the document, for example `{"type":"moveClip","clipId":…,"trackId":…,"start":30}`.
- [ ] **Step 2: Write failing validation tests**, each asserting the problem's `path`: zero-length clip; overlapping clips on one track, except by exactly the later clip's `transitionIn.length`; `transitionIn` with nothing touching before it; clip whose media is missing; sound track holding a graphic; fades longer than the clip; `start + length` past `u32::MAX`; frame rate with a zero; odd or zero output width or height (H.264 needs even); duplicate ids; `speedPercent` outside 10 to 1000; `volumePercent` over 200; media `file` that is absolute, contains `..`, a backslash, a drive letter, or does not start with `media/`; a graphic value whose type does not fit its setting, a choice not among its options, a number outside its range, a colour that is not `#RRGGBB` or `#RRGGBBAA`; `editedByHand` naming an unknown setting; and a valid project giving no problems.
- [ ] **Step 3: Run** `cargo test -p mw-project`. Expected: FAIL.
- [ ] **Step 4: Implement.** Read `formatVersion` on its own first, then the rest.
- [ ] **Step 5: Run** the tests with and without `--features specta`, plus clippy. Expected: PASS.
- [ ] **Step 6: Write `project-format.md`:** the folder layout from the spec, both files field by field, the rules validation enforces, the edit list with one JSON example each, how hand edits survive chat edits, and how a future version upgrades old files. A test reads the document's JSON examples marked `motionwright.json`, `graphic.json` and `edit`, and parses each, so the document cannot drift.
- [ ] **Step 7: Commit** as types, then validation, then document.

---

### Task 5: Engine interface and its tests

**Files:**
- Create: `packages/engine-api/src/{index.ts,types.ts,follow-page.ts,follow-host.ts,conformance.ts}`
- Test: `packages/engine-api/test/{follow.test.ts,conformance.test.ts}`, `packages/engine-api/test/plain-engine/` (a tiny test-only engine: one HTML file with `window.showFrame(n)`, rendered with `puppeteer-core` and FFmpeg)
- Create: `docs/agreements/engine-interface.md`

**Interfaces:**

```ts
export const ENGINE_API_VERSION = 1;
export interface EngineManifest { id: string; name: string; version: string; apiVersion: 1; license: string }
export interface EngineContext { chromePath: string; ffmpegPath: string; ffprobePath: string; workDir: string; log(message: string): void }
export interface FrameRate { num: number; den: number }
export interface Size { width: number; height: number }
export type SettingValue = string | number | boolean;
export type Values = Record<string, SettingValue>;
export type Setting = /* same JSON shape as mw_project::Setting */;
export interface GraphicProblem { severity: "error" | "warning"; message: string; file?: string; line?: number }
export interface GraphicDescription { length: number; settings: Setting[]; problems: GraphicProblem[] }
export interface GraphicTarget { folder: string; values: Values; size: Size; frameRate: FrameRate }
export type RenderFormat = "prores4444" | "webm-alpha" | "png-sequence";
export interface Engine {
  manifest: EngineManifest;
  create(ctx: EngineContext, request: { folder: string; length: number; frameRate: FrameRate; template?: string }): Promise<void>;
  describe(ctx: EngineContext, request: { folder: string; frameRate: FrameRate }): Promise<GraphicDescription>;
  preparePreview(ctx: EngineContext, target: GraphicTarget): Promise<{ root: string; entry: string }>; // a folder to serve; loads nothing from outside it
  render(ctx: EngineContext, request: GraphicTarget & { from: number; to: number; format: RenderFormat; output: string }, job: { signal: AbortSignal; progress(done: number, total: number): void }): Promise<{ frames: number }>; // to is not included
  still(ctx: EngineContext, request: GraphicTarget & { frame: number; output: string }, job: { signal: AbortSignal }): Promise<void>; // transparent PNG
  guide(): Promise<string>;
}
export class RenderCancelled extends Error {}

// Messages between editor and preview page
type ToPage = { mw: 1; type: "show"; frame: number };
type FromPage = { mw: 1; type: "ready"; length: number } | { mw: 1; type: "shown"; frame: number } | { mw: 1; type: "problem"; message: string };
export function followHost(options: { length: number; showFrame(frame: number): void | Promise<void> }): void; // follow-page.ts, runs in the graphic
export function connectPreview(frame: HTMLIFrameElement, handlers: { onReady(length: number): void; onShown(frame: number): void; onProblem(message: string): void }): { show(frame: number): void; close(): void };
export function defineEngineTests(name: string, setup: () => Promise<{ engine: Engine; ctx: EngineContext }>): void; // conformance.ts
```

Rules the document states and the tests hold: `shown` is sent only after the frame has been painted: after `showFrame` settles, wait for one `requestAnimationFrame`, and send `shown` from a `MessageChannel` task posted inside it. Sending from inside the animation frame itself is too early, because layout and paint come after it. If several `show` messages arrive while one is being drawn, only the newest is drawn next. The host accepts messages only from its own iframe's window. A frame past the end shows the last frame.

- [ ] **Step 1: Write failing follow tests** with jsdom or a real Chrome page: ready then shown order; newest frame wins; messages from another window ignored; malformed messages ignored; a throwing `showFrame` sends `problem` and later frames still work; frames clamp to the length.
- [ ] **Step 2: Implement** the two follow files. Expected: `pnpm --filter @motionwright/engine-api test` passes those.
- [ ] **Step 3: Write `defineEngineTests`**, a Vitest suite covering: manifest is complete and `apiVersion` is 1; `create` then `describe` gives the asked length and no errors; a broken source gives a problem and no crash; the preview page, opened in Chrome inside `sandbox="allow-scripts"` with all other network requests blocked, sends `ready` and answers `show 10` with `shown 10`; showing 20 then 10 gives the same picture as showing 10 directly; `still` is the asked size and has transparent pixels; `render` of frames 5 to 15 gives exactly 10 frames, at the asked size, with alpha, whose first frame matches `still` 5; progress never goes down and ends at the total; aborting rejects with `RenderCancelled` within 5 seconds and leaves no output file; changing a text value changes the still; two sizes (1920×1080 and 1080×1920) both work; a folder path with spaces and accents works; `guide` is not empty.
- [ ] **Step 4: Write the plain test engine** until `defineEngineTests("plain", …)` passes against real Chrome and FFmpeg. Chrome and FFmpeg come from `MW_CHROME_PATH` and `MW_FFMPEG_PATH`, else the usual system places. If either is missing the suite fails and says which; it never skips silently.
- [ ] **Step 5: Prove the tests can fail:** three deliberately broken copies of the engine (opaque background, off-by-one range, ignores cancel) must each fail the matching test.
- [ ] **Step 6: Write `engine-interface.md`:** each ability, the message rules, the sandbox rules, and how a new engine runs the tests.
- [ ] **Step 7: Make CI able to run it** by documenting in your report what `ci.yml` must install (Chrome is on GitHub's images; FFmpeg may not be). Task 9 applies it.
- [ ] **Step 8: Commit** as follow messages, tests and plain engine, document.

---

### Task 6: Sync test material

**Files:** all under `spikes/sync-test/`, using npm with its own `package-lock.json`
- Create: `README.md` (says it is throwaway and what it proves), `package.json`
- Create: `graphics/hyperframes/index.html`, `graphics/remotion/src/{index.ts,Root.tsx,Clip.tsx}`, `graphics/shared/marker.js`
- Create: `tools/{make-footage.mjs,make-sound.mjs,render-hyperframes.mjs,render-remotion.mjs,bundle-preview.mjs,export.mjs,build-material.mjs,check-material.mjs}`
- Test: `tools/marker.test.mjs`

**Interfaces:**
- `node tools/build-material.mjs --seconds 60 --out app/public/material` writes everything Task 7 needs:
  - `footage.mp4` (H.264, 1920×1080, 30 fps, a keyframe at least every 30 frames), `sound.wav` (48 kHz, a click at each whole second over a quiet tone)
  - `preview/hyperframes/index.html`, `preview/remotion/index.html`: self-contained follow pages that speak `{mw:1,type:"show"|"ready"|"shown"|"problem"}` as in the spec, with transparent backgrounds
  - `hyperframes.webm`, `remotion.webm` (VP9 with alpha), made from ProRes 4444 masters kept outside `out`
  - `export.mp4` (footage, then HyperFrames, then Remotion, with sound; H.264, tagged BT.709), `export-frames/<frame>.png` at frames 0, 45, 299, 450, 899, 1200, 1500, 1799 (only those under the length)
  - `manifest.json`: `{ seconds, fps: 30, frames, width: 1920, height: 1080, markers: { footage: Rect, hyperframes: Rect, remotion: Rect }, sampleFrames: number[] }`
- **Marker:** each layer draws its own frame number as 12 black or white squares, 24 px each, highest bit first, between one white and one black guard square, on its own strip. `encodeMarker(frame): boolean[]` and `readMarker(imageData, rect): number | null` (null when the guards are wrong or a square is not clearly black or white).

- [ ] **Step 1: Write failing marker tests:** every value 0 to 4095 round-trips; a blurred strip still reads; a missing layer reads null.
- [ ] **Step 2: Build the graphics.** Each has real moving content that would show a fault: large animated text, a soft shadow and a half-transparent panel over the footage, plus its marker and its frame number in large digits. The HyperFrames one is a real composition with a paused GSAP timeline registered on `window.__timelines`; the Remotion one uses `useCurrentFrame`. They cover different parts of the picture and do not hide each other's markers. Fonts are bundled files, not system fonts.
- [ ] **Step 3: Build the preview pages.** HyperFrames: the composition with GSAP and `@hyperframes/core`'s runtime copied in beside it, and a small script that calls the runtime's own seek with `frame / 30`. No player element, so there is one frame and one message hop. Remotion: `@remotion/player` with controls off, driven by `seekTo`. Check first that both work inside `sandbox="allow-scripts"` with the network blocked.
- [ ] **Step 4: Render** with `executeRenderJob` (`format: "mov"`) and Remotion's `renderMedia` (`codec: "prores"`, `proresProfile: "4444"`, `imageFormat: "png"`, `pixelFormat: "yuva444p10le"`). Both use Chrome from `MW_CHROME_PATH` and FFmpeg from `MW_FFMPEG_PATH`, else the system. Note that FFmpeg only reads VP9 alpha through the `libvpx-vp9` decoder; the export uses the ProRes masters.
- [ ] **Step 5: Write `check-material.mjs`:** frame counts exact; every layer's marker reads correctly in the export on every 50th frame and on the last; the webm files keep their alpha; sound is as long as the picture within one frame and each click starts within 5 ms of its second. Exit 1 with a plain list when anything is wrong.
- [ ] **Step 6: Run** with `--seconds 4`, then once with `--seconds 60`. Expected: `check-material` passes both. Look at three export frames.
- [ ] **Step 7: Commit** the code, not the generated material.

If something in HyperFrames or Remotion does not work as the spec says, record exactly what happened in the report: that is one of the results this test exists to find.

---

### Task 7: Sync test app

**Files:** under `spikes/sync-test/`
- Create: `app/{index.html,vite.config.ts}`, `app/src/{main.ts,clock.ts,layers.ts,measure.ts,compare.ts,run.ts,report.ts,styles.css}`
- Test: `app/src/{clock.test.ts,measure.test.ts,compare.test.ts,report.test.ts}`, `app/e2e/run.mjs` (Playwright)
- Create: `src-tauri/` (its own Cargo project with an empty `[workspace]` table)

**Interfaces:**
- Consumes Task 6's `manifest.json` and files exactly as listed there.
- Tauri commands: `machine_info() -> { cpu, gpu, memoryGb, os, webview }`, `capture() -> png bytes` (Windows: WebView2 `CapturePreview`; elsewhere returns "not available"), `save_report(json) -> path`, `finish(code)`. The page uses them through one small interface so Playwright can supply its own.
- Graphics are served from their own address by a Tauri URI scheme `graphic`, which serves only the `preview` folder, with a policy that blocks all other network access.
- Report JSON: `{ version: 1, machine, refreshHz, valid: boolean, invalidReasons: string[], runs: { live: RunResult, swapped: RunResult }, verdict: "pass" | "pass-prerendered-only" | "fail" | "not-valid" }`, where `RunResult = { samples, worstGapFrames: { footage, hyperframes, remotion }, samplesOverOneFrame, framesShown, framesExpected, soundDriftMs, pictureChecks: [{ frame, markers, differentShare }], playingChecks: [{ markers, spread }], pass }`.

**How it measures:**
- The clock is the audio output's time (`AudioContext.getOutputTimestamp`, else `currentTime` less `outputLatency`). Footage and swapped-in videos are played and nudged: `playbackRate` within ±5% when off by half a frame or more, a seek when off by more than 3.
- On every screen refresh, for 60 seconds, it records the clock's frame against the last frame each layer confirmed: `shown` for live pages, `requestVideoFrameCallback`'s `mediaTime` for videos.
- After each run, 15 more seconds play while the window is captured about twice a second. Each capture is one real picture of the screen, so reading the three markers in it gives the true spread between layers, whatever the layers claim.
- Then, paused at each of `sampleFrames`, the capture is compared with the export's frame: markers equal, and `differentShare` (pixels, after shrinking 4×, whose largest channel difference is over 48 of 255) at most 0.01.
- A run passes if no sample and no playing check is over one frame, and picture checks pass. For the live run picture differences are listed but do not fail it. `verdict` is `pass` when both pass, `pass-prerendered-only` when only the swapped run passes, else `fail`.
- The run is not valid, whatever the numbers, if the page was hidden, minimised, resized or lost sound during it, or the refresh rate measured under 50 Hz. Rates such as 75, 120 and 144 Hz are valid.

- [ ] **Step 1: Write failing unit tests** for the clock maths, the gap maths, the validity rules above (each one), `differentShare`, and each verdict.
- [ ] **Step 2: Implement** the page. The screen has one large "Start the test" button, a line saying it takes about three minutes and to leave the window alone, a progress bar, then a result in plain words with "Copy result" and "Save result".
- [ ] **Step 3: Write `e2e/run.mjs`:** serves the built page with 4-second material to Chrome through Playwright, with Playwright's screenshot as `capture`, runs both passes and checks the report is complete, markers were read in every capture, and picture checks pass in the swapped run. Prove it can fail: delaying one layer by 3 frames must give `fail` with that layer's gap at 2 or more.
- [ ] **Step 4: Write the Tauri side.** `--auto <report path>` runs the test with no clicks, writes the report and exits 0 when a report was written, whatever its verdict, and 1 when none could be.
- [ ] **Step 5: Run** unit tests, the end-to-end script, and `cargo build` with clippy here. Then a full 60-second run in Chrome here, reporting the numbers as a first look, not a verdict.
- [ ] **Step 6: Commit.**

---

### Task 8: Sync test on Windows

**Files:**
- Create: `.github/workflows/sync-test.yml`

- [ ] **Step 1: Write the workflow** on `windows-2025`, for pushes that change `spikes/sync-test/**` or this file, and by hand. It installs FFmpeg and uses the image's Chrome; makes 60 seconds of material on Windows, which proves rendering and export there; runs `check-material`; builds the installer (`MotionWright Sync Test`, identifier `org.motionwright.synctest`); runs the built program with `--auto` and a 10-minute limit; writes the report's main numbers to the job summary; uploads the installer as `MotionWright-Sync-Test-installer` and the report as `sync-test-report`. A bad verdict on this machine is shown, not failed, because GitHub's machines have no graphics card. A missing report fails.
- [ ] **Step 2: The controller merges the track** into `update/keen-maxwell-re6jf3`, pushes it, and follows the run through `gh api repos/hossanatito/motionwright/actions/runs`. Fixes go back to the track and are merged again until the job passes.
- [ ] **Step 3: Download the report** and record its numbers.

---

### Task 9: Join and hand over

**Files:**
- Create: `docs/agreements/commands.md`, `docs/checklists/phase-0.md`
- Modify: `.github/workflows/ci.yml` (FFmpeg for Task 5, WebKit for Task 3), `README.md`

- [ ] **Step 1: Merge** tracks A, B, C and D into `update/keen-maxwell-re6jf3`, regenerating lockfiles where they conflict.
- [ ] **Step 2: Hold the two setting shapes together.** A Vitest test in `packages/engine-api` reads `crates/mw-project/tests/fixtures/launch-video/graphics/*/graphic.json` and checks its settings against the TypeScript `Setting` type at run time.
- [ ] **Step 3: Write `commands.md`:** the command groups from the spec, the pattern in `apps/desktop/src-tauri/src/commands.rs`, how types are generated, and which phase adds each group.
- [ ] **Step 4: Write `phase-0.md`,** the owner's checklist: where to download the two installers, what Windows' warning looks like and what to press, what to expect in each app, how to send back the sync result, and how to remove both apps.
- [ ] **Step 5: Run every check, push, and follow all three workflows** until they pass.
- [ ] **Step 6: Whole-branch review,** then hand over to the owner.

**Phase 0 is finished when** the sync test's verdict on the owner's PC is `pass`, or `pass-prerendered-only` with the editor's preview changed to match; the empty app installs from a GitHub build and says it is ready; and the agreements are on `main` through a pull request the owner approves.
