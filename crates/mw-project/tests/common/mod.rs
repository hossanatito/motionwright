//! The example project of `docs/agreements/project-format.md`, which is also the fixture
//! `launch-video`.

#![allow(dead_code, reason = "no test file uses all of it")]

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use mw_project::*;
use serde_json::{Value, json};

pub const FOOTAGE: &str = "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f01";
pub const GRAPHICS: &str = "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f02";
pub const MUSIC: &str = "2c7a1d63-4b1f-4e5c-8a68-1a5a4dab2f03";
/// Frames 0 to 90 of the footage track, then `LOGO` from 75 to 150, with a transition of 15.
pub const FILM: &str = "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a01";
pub const LOGO: &str = "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a02";
pub const TITLE_CLIP: &str = "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a03";
pub const SONG: &str = "3d8b2e74-5c2a-4f6d-9b79-2b6b5ebc3a04";
pub const FILM_FILE: &str = "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c01";
pub const SONG_FILE: &str = "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c02";
pub const LOGO_FILE: &str = "5faf4a96-7e4c-418f-9d9b-4d8d7ade5c03";
pub const TITLE: &str = "6ab05ba7-8f5d-4290-8eac-5e9e8bef6d01";
pub const WIPE: &str = "6ab05ba7-8f5d-4290-8eac-5e9e8bef6d02";

pub fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

pub fn read_example(folder: &Path) -> Document {
    let read = |path: PathBuf| std::fs::read_to_string(path).unwrap();
    let graphics = ["title-a1b2", "wipe-c3d4"].map(|name| {
        let graphic = parse_graphic(&read(folder.join(format!("graphics/{name}/graphic.json"))));
        let graphic = graphic.unwrap();
        (graphic.id, graphic)
    });
    Document {
        project: parse_project(&read(folder.join("motionwright.json"))).unwrap(),
        graphics: BTreeMap::from(graphics),
    }
}

pub fn example() -> Document {
    read_example(&root().join("crates/mw-project/tests/fixtures/launch-video"))
}

pub fn request(edits: Value) -> EditRequest {
    serde_json::from_value(json!({ "label": "Test", "edits": edits })).unwrap()
}
