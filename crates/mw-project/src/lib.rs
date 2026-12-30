//! The MotionWright project folder: its format, timeline and edits.
//!
//! This crate says what the files look like, checks them, applies edits to them
//! and keeps them safe on the disk. The files are described in `docs/agreements/project-format.md`.

mod apply;
mod disk;
mod edit;
mod graphic;
mod history;
mod journal;
mod load;
mod lock;
mod names;
mod problems;
mod project;
mod recent;
mod recovery;
mod store;
mod validate;

pub use apply::{Document, EditError, apply};
#[doc(hidden)]
pub use disk::{Disk, disk_fault, patiently};
pub use edit::{Edit, EditRequest};
pub use graphic::{
    ChoiceOption, EngineRef, Graphic, Setting, SettingGroup, SettingKind, SettingValue,
};
pub use history::History;
pub use load::{LoadError, parse_graphic, parse_project};
pub use lock::FileLock;
pub use names::{is_same_file, safe_name};
pub use project::{
    Clip, ClipId, ClipSource, FORMAT_VERSION, Fit, FrameRate, Frames, GraphicId, MediaId,
    MediaItem, MediaKind, OutputSize, Project, ProjectId, Track, TrackId, TrackKind, Transition,
};
pub use recent::{RecentProject, RecentProjects};
pub use recovery::{GRAPHIC_FILE, is_graphic_file};
pub use store::{AddGraphicError, OpenError, OpenProject, SaveError, SaveStatus, Snapshot, View};
pub use validate::{Problem, validate_graphic, validate_project};
