//! The MotionWright project folder: its format, timeline and edits.
//!
//! This crate says what the files look like, checks them and applies edits to
//! them. The files are described in `docs/agreements/project-format.md`.

mod apply;
mod edit;
mod graphic;
mod history;
mod load;
mod project;
mod validate;

pub use apply::{Document, EditError, apply};
pub use edit::{Edit, EditRequest};
pub use graphic::{
    ChoiceOption, EngineRef, Graphic, Setting, SettingGroup, SettingKind, SettingValue,
};
pub use history::History;
pub use load::{LoadError, parse_graphic, parse_project};
pub use project::{
    Clip, ClipId, ClipSource, FORMAT_VERSION, Fit, FrameRate, Frames, GraphicId, MediaId,
    MediaItem, MediaKind, OutputSize, Project, ProjectId, Track, TrackId, TrackKind, Transition,
};
pub use validate::{Problem, validate_graphic, validate_project};
