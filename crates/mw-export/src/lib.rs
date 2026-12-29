//! Putting a project together as an MP4.
//!
//! `plan` says what is seen and heard at every frame, without looking at any file. `export` then
//! has the graphics rendered, or takes them from the cache, and has FFmpeg put it all together.

mod awake;
mod cache;
mod error;
mod files;
mod graph;
mod media;
mod plan;
mod run;
mod sound;
mod timing;
mod whole;

pub use error::ExportError;
pub use plan::{ExportPlan, Layer, Matte, Missing, Shown, Size, SoundPiece, Source, plan};
pub use run::{Places, Progress, export};
