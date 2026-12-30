//! Bringing footage, sounds and pictures into a project, and getting them ready to show.
//!
//! Everything made here lies in the project's `.motionwright/cache/media/` and can be deleted at
//! any time. FFmpeg does the work; `ffmpeg.rs` says how much of it goes on at once.

mod cache;
mod clock;
mod colour;
mod disk;
mod editing_copy;
mod error;
mod ffmpeg;
mod import;
mod peaks;
mod picture;
mod probe;
mod room;
mod serve;
mod sound;
mod strip;
mod view;

use std::path::Path;

pub use clock::{Clock, Jump};
pub use colour::Colour;
#[doc(hidden)]
pub use disk::pretend_free_space;
pub use error::MediaError;
pub use ffmpeg::{PictureFormat, input_arguments};
pub use import::{Library, News, Step, import, import_all};
pub use probe::{Probe, Sound, Video, original, probe};
pub use serve::{SCHEME, address_of, answer};
pub use sound::sound_at_speed;
#[doc(hidden)]
pub use view::cache_folder;
pub use view::{Strip, View, Views, probe_of};

/// Deletes what a crash has left half written in a project's cache. The project has to be open in
/// this app, so that no other one writes there.
pub fn clean_up(project: &Path) {
    cache::clean_up(project);
}
