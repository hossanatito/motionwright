//! What the window can ask the app to do, and what the app tells the window. Each group has a
//! file of its own. `docs/agreements/commands.md` says what the commands promise.
//!
//! To add a command: write it in its group's file, add it to `api` in `lib.rs`, name it in
//! `build.rs`, allow it in `capabilities/default.json`, then write the TypeScript side again
//! with `cargo test -p motionwright-desktop -- --ignored write_bindings`.

use tauri::Wry;

pub mod app;
pub mod edits;
pub mod engines;
pub mod export;
pub mod graphics;
pub mod media;
pub mod preview;
pub mod project;
pub mod quit;
pub mod setup;

/// Adds what the groups need before the window opens: their state, plugins and schemes. A group
/// that must also do something when the app starts or ends does it in a plugin of its own.
pub fn prepare(mut builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    // The project comes first, because it has to notice a second start of the app before
    // anything else begins. The set-up comes next, because it starts the log.
    for group in [
        project::prepare,
        setup::prepare,
        quit::prepare,
        engines::prepare,
        graphics::prepare,
        media::prepare,
        preview::prepare,
        export::prepare,
    ] {
        builder = group(builder);
    }
    builder
}

/// The answer of a command that is only a stand-in.
fn not_built<T>() -> Result<T, String> {
    Err("This part is not built yet.".into())
}
