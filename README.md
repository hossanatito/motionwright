# MotionWright

MotionWright is a free, open-source desktop app that turns a written brief into a motion graphics video.
You edit the result by hand or by chat, with no IDE or terminal.
It is for developers who already have an AI coding plan, and it targets Windows 10 and 11 (64-bit) first.

**It is not usable yet.** The project is in its first phase and there is nothing to install.

## Checks

You need Node 22.24.0, pnpm 10.28.0 and Rust (the version is set in `rust-toolchain.toml`).
On Linux the Rust checks also need these packages (Ubuntu 24.04 names):

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev librsvg2-dev libayatana-appindicator3-dev libxdo-dev patchelf
```

Install the packages once with `pnpm install`, then run the checks (the engine tests also need Chrome and FFmpeg):

```sh
pnpm lint
pnpm typecheck
pnpm test
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## Documents

- [Product requirements](docs/product-requirements.md)
- [Build design](docs/superpowers/specs/2026-12-28-motionwright-design.md)
- Agreements: [project format](docs/agreements/project-format.md), [engine interface](docs/agreements/engine-interface.md), [commands](docs/agreements/commands.md)
- [Phase 0 checks on a PC](docs/checklists/phase-0.md)
- [What Phase 0 leaves for Phase 1](docs/notes/for-phase-1.md)

## Licence

[Apache 2.0](LICENSE)
