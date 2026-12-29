//! Bringing footage, sounds and pictures into a project, and getting them ready to show.
//!
//! Everything made here lies in the project's `.motionwright/cache/media/` and can be deleted at
//! any time. FFmpeg does the work; `ffmpeg.rs` says how much of it goes on at once.

mod cache;
mod colour;
mod disk;
mod editing_copy;
mod error;
mod ffmpeg;
mod import;
mod peaks;
mod probe;
mod serve;
mod sound;
mod strip;
mod view;

use std::path::Path;

pub use colour::Colour;
pub use error::MediaError;
pub use ffmpeg::{PictureFormat, input_arguments};
#[doc(hidden)]
pub use import::import_with;
pub use import::{Library, Step, import};
pub use probe::{Probe, Sound, Video, original, probe};
pub use serve::{SCHEME, address_of, answer};
pub use sound::sound_at_speed;
#[doc(hidden)]
pub use view::cache_folder;
pub use view::{Strip, View, Views};

/// Deletes what a crash has left half written in a project's cache. The project has to be open in
/// this app, so that no other one writes there.
pub fn clean_up(project: &Path) {
    cache::clean_up(project);
}
