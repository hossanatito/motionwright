# MotionWright

MotionWright is a free, open-source desktop app that turns a written brief into a motion graphics video.
You edit the result by hand or by chat, with no IDE or terminal.
It is for developers who already have an AI coding plan, and it targets Windows 10 and 11 (64-bit) first.

**There is no release yet.** What works today is the editor, for making a video by hand. The AI comes next.

## What it does today

- It fetches Chrome and FFmpeg by itself at the first start, about 244 MB.
- It imports videos, photos and sounds, and makes lighter copies for smooth editing.
- It has four graphics: an opening title, a name label, a call-out and an end card. You change their words, fonts and colours.
- It has a timeline with several tracks: cut, move, trim, fade, change the speed and the volume, undo and redo.
- It plays the video while you work and saves everything by itself.
- It exports an MP4, wide, tall or square, up to 3840×2160 for a wide one.

## What it can't do yet

- Make or change a graphic from a written brief or in a chat. No AI is connected.
- Move or resize a picture inside the frame, or blend one clip into the next.
- Use your own fonts, colours and logo in all projects, or make several shapes from one project.
- Read HEIC photos, as many iPhones make them.
- Run on macOS or Linux as an app for users. The code is checked on both, but there is no installer for them, and the app has never been started on [a Mac](docs/notes/mac.md).

The installers that GitHub makes for tests are not signed, so Windows warns about them.

## Build and test it

You need Node 22.24.0, pnpm 10.28.0 and Rust (the version is set in `rust-toolchain.toml`).
On Linux the Rust checks also need these packages (Ubuntu 24.04 names):

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev librsvg2-dev libayatana-appindicator3-dev libxdo-dev patchelf
```

Install the packages once with `pnpm install`. On Windows this makes the installer, in `target/release/bundle/nsis`:

```sh
pnpm --filter @motionwright/desktop tauri build --bundles nsis
```

The checks also need Chrome and FFmpeg. `MW_CHROME_PATH`, `MW_FFMPEG_PATH` and `MW_FFPROBE_PATH` name them if they are not in the usual places.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm --filter @motionwright/desktop e2e
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

`e2e` tries the screens in a browser, with a stand-in for the rest of the app. On Windows, GitHub also installs the real app and makes a whole video with it: `apps/desktop/e2e/windows/whole-app.ts`.

## Documents

- [Product requirements](docs/product-requirements.md)
- [Build design](docs/superpowers/specs/2026-12-28-motionwright-design.md) and the [plan for the editor](docs/superpowers/plans/2026-12-29-phase-1-editor.md)
- Agreements: [project format](docs/agreements/project-format.md), [engine interface](docs/agreements/engine-interface.md), [commands](docs/agreements/commands.md), [helper methods](docs/agreements/helper-methods.md)
- Checks on a PC: [Phase 0](docs/checklists/phase-0.md), [Phase 1](docs/checklists/phase-1.md)
- Notes: [what Phase 0 left for Phase 1](docs/notes/for-phase-1.md), [what Phase 1 leaves for Phase 2](docs/notes/for-phase-2.md), [the Mac](docs/notes/mac.md)

## Licence

[Apache 2.0](LICENSE)

The app comes with work by others: Rust crates, npm packages, fonts and Node. Their names and licences are in `THIRD-PARTY-NOTICES.txt`, which is made with every installer and is not kept here. In the app, **Licences** at the bottom of the first screen shows the file. `apps/desktop/scripts/notices.mjs` writes it, and stops the build if a licence is missing.
