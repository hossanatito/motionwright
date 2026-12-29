# MotionWright: build design

28 December 2026 · companion to [the product requirements](../../product-requirements.md)

The product requirements (PRD) say what MotionWright is and why. This document says how it gets built: the shape of the code, the three agreements every part depends on, and the phases, split so that several sub-agents can work at once.

Where this document and the PRD disagree, the PRD wins on what the product does, and this document wins on how it is built.

## Intent

MotionWright is a free, open-source desktop app that turns a written brief into a motion graphics video, which the user then edits by hand or by chat, with no IDE or terminal. It is for developers who already pay for an AI coding plan. It exists because the closest rival's app is closed: MotionWright competes on being fully open, on community plugins, and on running HyperFrames and Remotion side by side on one timeline.

The owner wants it built in phases whose parts can be built in parallel by sub-agents, with a round of questions to the owner before each phase starts.

## Goals, non-goals and anti-goals

**Goals.** Everything under "First release" in the PRD, reached through the PRD's eight stages. Each phase ends with something that works on Windows.

**Non-goals.** Everything under "Not in this release" in the PRD. Linux is a place where code is built and tested, not a supported platform.

**Anti-goals.** These make the app a failure even if everything else works:

- A user has to open a terminal.
- A chat edit wipes out changes made by hand.
- One AI company changing its rules stops the whole app working.
- The app reads, copies or stores a Claude login, or pretends to be another app.
- AI-written code can reach the user's files or the internet.

## Constraints

- **Where the work happens.** Code is written and tested in a Linux cloud session. That session has Rust, Node 22, Chrome and FFmpeg, so the Rust core, the Node helper, both engines, rendering and export can all be run and tested there. It cannot open the Windows app.
- **Windows is checked by GitHub and by the owner.** GitHub Actions builds the Windows app on every push, runs the automated tests on Windows, and attaches an installer. The owner downloads it and does the hands-on checks on their own Windows PC. The repository is public, so these builds are free.
- **Installers are unsigned until Phase 6.** Windows will show a SmartScreen warning on each test build until then.
- **One developer, no deadline.** Every phase must leave `main` working.
- **Licences.** The app is Apache 2.0. HyperFrames (Apache 2.0) ships inside it. Remotion is not open source, so it is downloaded only when the user turns it on. FFmpeg and Chrome are downloaded as separate programs on first launch, never linked into the app.
- **Remotion goes ahead before its makers are asked.** The owner is the only user until release, and will confirm with Remotion before then that an open-source app may offer it as an add-on. No release that offers Remotion ships without that answer. If the answer is no, Phase 5's Remotion part is dropped; nothing in Phases 1 to 4 depends on it.
- **The test machine** is the owner's Windows 11 laptop with an 11th-generation Intel Core i7, 16 GB of memory and Intel's built-in graphics. It is somewhat faster than the PRD's "ordinary laptop", so a pass on it leaves slower PCs to be tried before release.
- **Pinned versions.** HyperFrames is locked to one tested version (0.10.80 at the time of writing) and upgraded on purpose.

## Approaches

Three ways of splitting the work were considered.

| Approach | Gains | Costs |
| --- | --- | --- |
| **Agreements first, then parallel parts inside each PRD stage (chosen)** | Several sub-agents work at once without colliding; the PRD's order and its early sync test are kept; `main` always works | A short foundation phase that is not parallel; each phase needs a merge step at the end |
| Strictly one stage after another, one part at a time | Simplest to follow; no merging | Slow; wastes the sub-agents |
| Build every stage at once against stand-ins | Most parallel | The sync test may still overturn the shell (Tauri or Electron), so much of the work could be thrown away; stand-ins drift from the real thing |

The owner chose the first on 28 December 2026. It keeps the sync test first, because that test decides whether Tauri stays, and it fixes the shared agreements before anything is built on them.

## How the parts fit

```
+------------------------------------------------------------------+
| Tauri window (TypeScript and React)                              |
|   Editor screens · timeline · preview clock · chat               |
|   Graphics play in sandboxed frames; footage in video elements   |
+---------------------------^--------------------------------------+
                            | commands and events (types generated from Rust)
+---------------------------v--------------------------------------+
| Rust core                                                        |
|   Project files, edits, undo, autosave · media import and        |
|   streaming · downloads · password store · starts and stops      |
|   every other program                                            |
+-------+----------------------+----------------------+------------+
        | JSON messages        | runs                 | runs
+-------v---------+   +--------v--------+   +---------v-----------+
| Node helper     |   | FFmpeg          |   | AI tools            |
|  engine plugins |   |  combine, probe |   |  Claude Code, Codex,|
|  HyperFrames    |   +-----------------+   |  OpenCode, API key  |
|  Remotion       |                         +---------------------+
|  drives Chrome  |
+-----------------+
```

**Rust owns the truth.** The open project lives in the Rust core. The screens hold a copy and never change it directly: every change, by hand or by AI, is an edit sent to Rust, which applies it, records how to undo it, saves, and tells the screens. This is what makes "every action can be undone, including AI changes" and "a crash loses a few seconds" true in one place.

**The Node helper is a servant.** It loads engine plugins, prepares previews and renders frames when Rust asks. It holds no project state, so Rust can restart it at any time.

### Repository layout

```
apps/desktop/           The app: src/ (React screens), src-tauri/ (thin Rust shell)
crates/mw-project/      Project folder format, timeline, edits, undo, autosave, versions
crates/mw-media/        Import, probing, thumbnails, waveforms, streaming in pieces
crates/mw-runtime/      First-run downloads; starting, watching and stopping programs
crates/mw-export/       Export plan, render reuse, FFmpeg combining
crates/mw-agents/       AI tool connections (from Phase 2)
packages/engine-api/    The engine plugin interface, with tests any engine must pass
packages/engine-hyperframes/
packages/engine-remotion/   (from Phase 5; not shipped in the installer)
packages/helper/        The Node helper process
packages/preview-clock/ The clock and clip scheduling, with no screen code
packages/timeline-ui/   The timeline screen
spikes/sync-test/       The throwaway sync test (Phase 0)
```

It is one repository with a Cargo workspace for Rust and a pnpm workspace for TypeScript. Rust code that does real work lives in `crates/`, not in the Tauri shell, so it can be tested on Linux without a window. Each parallel part owns its own folders, which is what keeps sub-agents out of each other's way.

## The three shared agreements

The PRD leaves these to the builder. Everything else depends on them, so Phase 0 fixes them as written documents and as code types before any parallel work starts. What follows is the starting point for each; Phase 0 may refine the details, but not the shape.

### 1. The project folder

A project is an ordinary folder:

```
My launch video/
  motionwright.json        The timeline and project settings
  media/                   Imported footage, sounds and images
  graphics/
    title-a1b2/
      graphic.json         Engine, length, settings and their values
      src/                 The graphic's source code, in its engine's own form
  .motionwright/
    history/               Undo record and saved versions of graphics
    cache/                 Rendered graphics, thumbnails, waveforms (safe to delete)
```

- **Time is counted in whole frames.** A project has one frame rate, set when it is created (30 by default). Every start, length and trim is a whole number of frames, so nothing can drift by rounding.
- **One project, several sizes.** `motionwright.json` lists the sizes the project exports (16:9, 9:16, 1:1). A graphic has one source whose layout adapts to its width and height. The engine plugin prepares a copy at each size, because HyperFrames reads a graphic's size from its source and cannot be told a size at render time.
- **The timeline.** Tracks hold clips. A clip points at a graphic or a media file and carries its start, length, trim, speed, volume, fades and layer. All clips are the same shape to the editor, whichever engine made them.
- **Settings are data, not code.** Each graphic declares its editable settings (text, colours, fonts, timing) with a type and a default. Their current values sit in `graphic.json`. A hand edit changes a value and nothing else, so it never calls the AI.
- **Hand edits are remembered.** `graphic.json` records which values the user changed by hand. A chat edit keeps those values unless the user asks to replace them.
- **Versions.** Before any AI change to a graphic, its folder is saved under `history/`. Undo of an AI change restores that saved folder.
- **Saving.** `motionwright.json` is replaced whole, by writing a new file and swapping it in, so a crash never leaves half a file. Edits are also written to the undo record within about two seconds.
- **A format number.** Every file carries a format version, and the app upgrades older projects when it opens them.

### 2. The engine interface

HyperFrames and Remotion both connect through one plugin interface, which later opens to the community. An engine plugin is a Node module with a short description file. It must be able to:

| Ability | What it does |
| --- | --- |
| Start a graphic | Create a new graphic's source from a starting template |
| Describe a graphic | Report its length, its editable settings and any problems in its source |
| Prepare a preview | Produce a web page for the graphic that shows whichever frame it is told to |
| Render | Render a range of frames at a given size and frame rate, with a transparent background, reporting progress and stopping when asked |
| Take a still | Render one frame as a picture, for thumbnails and for the AI's self-check |
| Guide the AI | Supply the instructions the AI needs to write good graphics for this engine |

`packages/engine-api` holds this interface and a set of tests that any engine must pass. The HyperFrames plugin is the first to pass them; Remotion must pass the same tests in Phase 5 with no change to the editor.

**The preview page follows; it never leads.** A graphic's preview page does not play by itself. The editor sends it "show frame N" and the page answers "frame N is showing". Each engine plugin wraps its own player in a small page that speaks these two messages. This is the rule that lets two engines, footage and sound stay together.

### What HyperFrames 0.10.80 gives the plugin

These were read from the published packages on 28 December 2026, not run. The sync test is where they are first proved.

| Need | What HyperFrames provides | What the plugin adds |
| --- | --- | --- |
| A graphic on disk | A folder with `index.html`; length comes from a paused GSAP timeline the page registers | One such folder per graphic, with a background left unpainted so it is transparent |
| Editable settings | A built-in list of variables on the graphic (text, number, colour, yes/no, choice, font, image), bound to text, pictures and CSS | Maps MotionWright settings straight onto it. Values are fixed when the page loads, so a hand edit reloads the preview page |
| Preview that follows a clock | A page runtime with `seek(seconds)`. There is also a ready-made player element, whose default mode is not isolated | The "show frame N" page, which loads the runtime directly in one sandboxed frame and converts frames to seconds. Skipping the player element saves a message hop |
| Rendering | `executeRenderJob` renders a time range with progress and cancelling, to transparent WebM, ProRes 4444 or a PNG sequence | Passes the app's own Chrome and FFmpeg; converts frames to seconds |
| Size | Taken from the graphic's source; rescaling only to fixed presets of the same shape | Prepares a copy of the graphic at each project size |
| Working offline | The player and templates fetch their runtime and GSAP from the internet if these are missing | Ships both inside the app, since graphics have no network access |
| Privacy | Tracking exists only in HyperFrames' own command-line tool and Studio app, which MotionWright does not use | Also sets the opt-out switches for the helper, as a second guard |

Two things differ from the PRD's assumptions:

- **HyperFrames' timeline cannot be reused.** It is tied to HyperFrames' own player state and to elements inside one HyperFrames page, so it cannot hold footage, sound or Remotion clips. MotionWright's timeline is built from scratch, as the PRD already expected for Remotion's editor kit. The smaller parts (the settings helpers, the timeline reader) remain usable.
- **Footage stays on MotionWright's timeline.** HyperFrames can hold video and sound inside a graphic. MotionWright graphics do not, apart from pictures such as a logo, so that every clip can be moved and trimmed in one place.

**Rust and the helper** talk in JSON messages over the helper's standard input and output. Rust starts the helper, restarts it if it dies, and can cancel any job.

### 3. Commands between Rust and the screens

The screens call Rust through Tauri commands and hear back through events. The TypeScript types for both are generated from the Rust code, so the two sides cannot disagree. The groups are:

- **Project:** create, open, close, recent projects.
- **Edits:** one `apply edit` command that takes any timeline or settings change, plus undo and redo. Rust answers with the new state.
- **Media:** import, list, thumbnails, waveforms.
- **Preview:** prepare a graphic's preview, ask for its exact rendered version.
- **Export:** start, progress, cancel.
- **Set-up:** find AI tools, download Chrome and FFmpeg, report progress.
- **AI (from Phase 2):** start a task, stream its progress, stop it.

## Preview

One clock, in the editor screens, drives everything.

- **Sound leads.** While playing, the clock reads the audio output's own time, because ears notice drift before eyes do. With no sound, it reads the system's high-resolution timer.
- **Graphics follow.** On every screen refresh the clock works out the current frame and tells each graphic on screen to show it.
- **Footage is nudged.** Footage plays in ordinary video elements. The clock compares each one's reported frame with its own and corrects any that drift.
- **The exact version replaces the live one.** In the background, the helper renders each graphic in Chrome to a transparent video. When it is ready the editor swaps it in for the live page, so playback matches the export. After the swap a graphic is just another video, which is also the fallback if live graphics cannot be kept in sync.
- **Large footage** is streamed by Rust in pieces through its own address scheme, not Tauri's built-in file loading.

## Export

Each engine renders its own clips with transparent backgrounds at the target size. FFmpeg then layers them over the footage in track order, applies fades and transitions, mixes the sound and writes an H.264 MP4. A rendered graphic is kept and reused until its source, settings, size or frame rate change, so a second export is faster. Each chosen size is exported in turn.

## Transitions and effects

The PRD says a graphic can sit over footage but cannot distort it, and that transition and effect plugins run in the same sandbox as graphics. So neither kind ever touches footage pixels:

- **An effect is an overlay.** Film grain is a transparent graphic layered over the picture.
- **A transition is a matte.** A wipe is an animated black-and-white shape. The editor and FFmpeg use it to reveal one clip over another.

Both are rendered by an engine like any other graphic, so the clip shape and the export fixed in Phases 0 and 1 already carry them. Blurs, warps and colour changes of footage are outside the first release.

## Safety

- **Graphics are untrusted.** A graphic's preview page runs in a sandboxed frame on its own address, served by Rust from that graphic's folder and the project's media only. It has no network access and cannot reach the app's commands. Renders in Chrome run with the same limits.
- **The AI is fenced in.** An AI tool is started with the open project as its working folder and may only change files inside it.
- **Keys** go in the operating system's password store.

## AI tools

Detail is settled in the questions before Phase 2. The shape is fixed now so that no single company can stop the app:

- **One adapter interface.** Each AI tool is an adapter that can be found, started on a task, watched, and stopped. The rest of the app does not know which tool is running.
- **Claude Code** is the user's own unmodified installation, run as a separate program. Sign-in stays in Anthropic's own flow. The app never touches the login.
- **API key** is a direct connection and always exists.
- **Tasks are small and scoped:** propose a storyboard, build one graphic, check frames and fix, change one selected graphic. Each shows progress and can be stopped. Each saves a version first.

## Checking the work

| Check | Where it runs |
| --- | --- |
| Rust unit tests; TypeScript unit tests | Linux session and GitHub (Linux and Windows) |
| Engine tests: preview, render, stills with real Chrome and FFmpeg | Linux session and GitHub |
| Whole-app tests that drive the real window | GitHub, on Windows |
| Windows installer built and attached | GitHub, on every push |
| macOS build with screenshot comparison (reported, does not block a phase) | GitHub, from Phase 1 |
| Hands-on checklist for the phase | The owner, on their Windows PC |

Code is written test-first. A phase is finished only when its automated checks pass on GitHub and the owner has run its hands-on checklist.

**The Mac check is advisory until Phase 7.** From Phase 1 the Mac build must compile, and screenshots of the editor screens are compared with the same screens on Windows. Differences are listed for Phase 7, not fixed as they appear. Preview playback on the Mac is not required before Phase 7, where transparent video needs a different format because Safari's engine does not play transparent WebM.

## Phases

Phases follow the PRD's stages. Inside a phase the listed parts are built in parallel, each by its own sub-agent in its own folders.

| Phase | PRD stage | Parts built in parallel | Finished when |
| --- | --- | --- | --- |
| 0. Foundation | 1 | Sync test (throwaway) · app skeleton with GitHub builds · the three agreements as documents and types | The sync test passes on the owner's PC; an empty app installs from a GitHub build; the agreements are merged |
| 1. Editor | 2 | Project files, undo and autosave · media import and streaming · timeline screens · HyperFrames plugin and preview · export · first-run set-up | A user builds a video from a starter HyperFrames graphic, footage and sound, edits it, undoes it, and exports an MP4 |
| 2. AI | 3 | Claude Code and API key adapters · storyboard · build and self-check · chat edits with versions | A brief becomes an approved storyboard, then a checked video; a chat edit changes only the selected clip |
| 3. Creating | 4 | Brand kit · three style takes · website link | The PRD's "done when" for each; an early preview is shared |
| 4. Shorts and data | 5 | Every size · captions · data import | The PRD's "done when" for each |
| 5. More tools | 6 | Remotion with Auto · Codex · OpenCode | Remotion passes the engine tests; each AI tool completes a build |
| 6. Plugins and release | 7 | Template and graphics packs · transitions and effects · signed installer and updates | Three sample plugins install from a Git link; a signed installer updates itself; Remotion's makers have answered |
| 7. macOS beta | 8 | Volunteer testing and fixes | Volunteers export a video on their Macs |

### How every phase runs

1. **Questions.** The owner answers that phase's open questions before any of it is built.
2. **Plan.** A written plan for the phase, with each parallel part as its own set of tasks.
3. **Agreements for the phase.** One sub-agent adds the types and empty stand-ins the parts share, and that is merged first.
4. **Parallel build.** One sub-agent per part, each in its own copy of the repository, test-first, each reviewed when it finishes.
5. **Joining up.** The parts are merged, the whole-app tests run, and GitHub builds the installer.
6. **Hands-on check.** The owner installs the build and runs the phase's checklist.
7. **Main.** The phase reaches `main` through a pull request the owner approves.

### Phase 0 in detail

**Sync test.** A throwaway Tauri app plays one HyperFrames clip, one Remotion clip, footage and sound for 60 seconds. Every layer shows or reports its own frame number: the graphics draw it, the footage has it burned in, and the sound has a click each second. The app measures the widest gap between layers on every screen refresh and shows the result at the end. It also photographs its own window while playing, because one photograph shows what every layer really displayed at one moment. The rendered graphics and the export are made on GitHub's Windows machine when the app is built, so the owner's PC needs no Chrome or FFmpeg for this test; the app compares sampled frames of that export with what the owner's PC shows.

- It runs at 1080p and 30 frames a second, twice: once with the graphics as live pages, and once with their Chrome-rendered versions swapped in.
- It passes if, in both runs, every layer stays within one frame for the full 60 seconds and transparent graphics sit correctly over the footage, and if the export matches the swapped-in run.
- "Matches" means the same content in the same place on the same frame, within a small tolerance for how each web engine smooths edges. It does not mean identical pixels.
- The live run is also compared with the export. Differences there are reported, not failed, because the swap exists to hide them.
- If only the live run fails to stay in sync, Tauri stays and the editor plays pre-rendered graphics only.
- GitHub runs it automatically, but its Windows machines are slow and have no graphics card, so the result that counts is the one on the owner's PC.
- If the swapped-in run fails, work stops and Electron is revisited, as the PRD says.
- The result screen also records the processor, graphics chip, memory, screen refresh rate and Windows version, so a pass can be judged against an ordinary laptop.
- Remotion is installed only inside this throwaway folder, for this test.

**App skeleton.** The repository layout above, an empty Tauri window that starts the Node helper and shows that it answered, the Cargo and pnpm workspaces, formatting and lint rules, the Apache 2.0 licence, and GitHub workflows that test on Linux and Windows and attach a Windows installer.

**Agreements.** The three agreements written out in `docs/`, the project format and edit types in `crates/mw-project`, the engine interface and its tests in `packages/engine-api`, and the generated command types wired into the skeleton.

## Left to the builder

- The exact fields of `motionwright.json` and `graphic.json`, within the shape above.
- How the undo record is stored.
- The transparent video format for rendered graphics, in the editor and between the engines and FFmpeg.
- Which Chrome build, FFmpeg build and Whisper model to download.
- The library that generates TypeScript types from Rust.
- How whole-app tests drive the window on Windows.
- The look of the editor, within the PRD's sketch.

## Decisions made by the builder, not the owner

The owner chose the phase split, GitHub builds, pull requests into `main`, and going ahead with Remotion before asking its makers. Everything else in this document is the builder's call and is open to correction: the sync test's two runs and what counts as a match, the Mac check being advisory until Phase 7, transitions as mattes and effects as overlays, Rust owning the project state, whole-frame time, settings as data, the preview page that follows the clock, sound leading the clock, JSON messages to the helper, and the repository layout.
