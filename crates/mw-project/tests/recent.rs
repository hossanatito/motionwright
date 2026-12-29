//! The list of projects opened before.

use std::fs;
use std::path::{Path, PathBuf};

use mw_project::*;

fn project(folder: impl Into<PathBuf>, opened_at: u64) -> RecentProject {
    let folder = folder.into();
    RecentProject {
        name: folder.file_name().unwrap().to_str().unwrap().to_owned(),
        folder,
        opened_at,
    }
}

fn names(recent: &RecentProjects) -> Vec<String> {
    let list = recent.list().into_iter();
    list.map(|project| project.name).collect()
}

#[test]
fn the_latest_comes_first_and_each_is_there_once() {
    let folder = tempfile::tempdir().unwrap();
    // The app's own folder is not there at the first start.
    let recent = RecentProjects::new(folder.path().join("app/recent.json"));
    assert!(recent.list().is_empty());
    recent.opened(project("/films/A", 1)).unwrap();
    recent.opened(project("/films/B", 2)).unwrap();
    recent.opened(project("/films/A", 3)).unwrap();
    let list = recent.list();
    assert_eq!(list, [project("/films/A", 3), project("/films/B", 2)]);

    recent
        .renamed(Path::new("/films/B"), "Spring launch")
        .unwrap();
    recent
        .renamed(Path::new("/films/C"), "Not in the list")
        .unwrap();
    assert_eq!(names(&recent), ["A", "Spring launch"]);
    // Windows and macOS take these for the same folder.
    recent.opened(project("/films/a", 4)).unwrap();
    let is_same = cfg!(any(windows, target_os = "macos"));
    assert_eq!(recent.list().len(), if is_same { 2 } else { 3 });
}

#[test]
fn the_list_does_not_grow_without_end() {
    let folder = tempfile::tempdir().unwrap();
    let recent = RecentProjects::new(folder.path().join("recent.json"));
    for number in 0..40 {
        recent
            .opened(project(format!("/films/{number}"), number))
            .unwrap();
    }
    let names = names(&recent);
    assert_eq!(names.len(), 30);
    assert_eq!(names[0], "39");
}

#[test]
fn a_damaged_list_is_an_empty_one() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("recent.json");
    fs::write(&file, "[{").unwrap();
    let recent = RecentProjects::new(file);
    assert!(recent.list().is_empty());
    recent.opened(project("/films/A", 1)).unwrap();
    assert_eq!(names(&recent), ["A"]);
}

#[test]
fn a_project_that_was_deleted_or_moved_is_missing() {
    let folder = tempfile::tempdir().unwrap();
    let there = folder.path().join("There");
    fs::create_dir(&there).unwrap();
    assert!(
        project(&there, 1).is_missing(),
        "an empty folder is no project"
    );
    fs::write(there.join("motionwright.json"), "{}").unwrap();
    assert!(!project(&there, 1).is_missing());
    assert!(project(folder.path().join("Gone"), 1).is_missing());

    // Its file was lost, but opening it brings it back.
    let example = Path::new("tests/fixtures/launch-video/motionwright.json");
    fs::remove_file(there.join("motionwright.json")).unwrap();
    fs::write(there.join("motionwright.json.new"), "{").unwrap();
    assert!(project(&there, 1).is_missing());
    fs::copy(example, there.join("motionwright.json.new")).unwrap();
    assert!(!project(&there, 1).is_missing());
}
