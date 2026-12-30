//! Making, opening and saving projects on a real disk, also when the program or the disk gives
//! out half-way.

mod common;

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::ThreadId;
use std::time::{Duration, Instant};

use common::*;
use mw_project::*;
use serde_json::{Value, json};
use tempfile::TempDir;
use uuid::Uuid;

const PROJECT: &str = "motionwright.json";
const TITLE_FILE: &str = "graphics/title-a1b2/graphic.json";
const WIPE_FILE: &str = "graphics/wipe-c3d4/graphic.json";
const JOURNAL: &str = ".motionwright/history/journal.jsonl";
const UNUSED: &str = ".motionwright/history/journal-unused.jsonl";

/// How long something may take that comes sooner or later. Only a test that fails waits this
/// long: a virus scan has kept a disk busy for 40 seconds.
const SLOW: Duration = Duration::from_secs(120);

fn wide() -> OutputSize {
    OutputSize {
        id: "16x9".into(),
        width: 1920,
        height: 1080,
    }
}

fn copy_folder(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let to = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_folder(&entry.path(), &to);
        } else {
            fs::copy(entry.path(), to).unwrap();
        }
    }
}

/// A copy of the example project, in a folder that is deleted at the end.
fn example_folder() -> (TempDir, PathBuf) {
    let temporary = tempfile::tempdir().unwrap();
    let folder = temporary.path().join("My launch video");
    copy_folder(
        &root().join("crates/mw-project/tests/fixtures/launch-video"),
        &folder,
    );
    (temporary, folder)
}

fn open(folder: &Path) -> OpenProject {
    OpenProject::open(folder, |_| {}).unwrap()
}

/// Lets only the thread that made it swap files in. So what is opened on it saves nothing by
/// itself, however long the test takes, and dropping it is a crash before the save.
struct OnlyThisThread(ThreadId);

impl Disk for OnlyThisThread {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        if std::thread::current().id() != self.0 {
            return Err(io::ErrorKind::StorageFull.into());
        }
        fs::rename(from, to)
    }
}

fn open_to_crash(folder: &Path) -> OpenProject {
    let disk = OnlyThisThread(std::thread::current().id());
    OpenProject::open_on(Arc::new(disk), folder, |_| {}).unwrap()
}

/// The project, and what it says about the saving.
fn open_and_listen(folder: &Path) -> (OpenProject, Receiver<SaveStatus>) {
    let (tell, told) = channel();
    let project = OpenProject::open(folder, move |status| {
        // The test may have stopped listening.
        let _ = tell.send(status);
    });
    (project.unwrap(), told)
}

fn next(told: &Receiver<SaveStatus>) -> SaveStatus {
    told.recv_timeout(SLOW).unwrap()
}

/// Whether `work` comes to its end while something else hangs, such as the disk. If it does not,
/// `go_on` has to free it, so that the test can end.
fn ends_meanwhile(work: impl FnOnce() + Send, go_on: impl FnOnce()) -> bool {
    std::thread::scope(|threads| {
        let (tell, done) = channel();
        threads.spawn(move || {
            work();
            let _ = tell.send(());
        });
        let ended = done.recv_timeout(SLOW).is_ok();
        if !ended {
            go_on();
        }
        ended
    })
}

/// Closes a project that may be impossible to save. A store that took a failed save for a success
/// would try for ever, and no test would be named.
fn close(project: &OpenProject) -> Result<(), SaveError> {
    let mut closed = None;
    let ended = ends_meanwhile(
        || closed = Some(project.close()),
        || project.close_without_saving(),
    );
    assert!(ended, "closing neither worked nor failed");
    closed.unwrap()
}

fn read(folder: &Path, file: &str) -> String {
    fs::read_to_string(folder.join(file)).unwrap()
}

fn rename(name: &str) -> EditRequest {
    request(json!([{ "type": "renameProject", "name": name }]))
}

fn set_headline(value: &str) -> Value {
    json!({
        "type": "setGraphicValue", "graphicId": TITLE, "settingId": "headline", "value": value,
    })
}

/// A request that changes two files.
fn rename_and_set_headline(text: &str) -> EditRequest {
    request(json!([{ "type": "renameProject", "name": text }, set_headline(text)]))
}

fn messages(project: &OpenProject) -> Vec<(String, String)> {
    let problems = project.view().problems.into_iter();
    problems.map(|p| (p.path, p.message)).collect()
}

#[track_caller]
fn assert_message(messages: &[(String, String)], path: &str, message: &str) {
    let found = messages.iter().any(|(p, m)| p == path && m == message);
    assert!(found, "no {path}: {message} in {messages:#?}");
}

// Making a project.

#[test]
fn a_new_project_has_four_empty_tracks_and_a_whole_folder() {
    let parent = tempfile::tempdir().unwrap();
    // The folder for projects does not have to be there yet.
    let parent = parent.path().join("MotionWright");
    let project = OpenProject::create(&parent, "  Spring launch ", wide(), |_| {}).unwrap();
    let folder = parent.join("Spring launch");
    assert_eq!(project.folder(), folder);
    for inside in [
        "media",
        "graphics",
        ".motionwright/history",
        ".motionwright/cache",
    ] {
        assert!(folder.join(inside).is_dir(), "{inside}");
    }
    let document = project.document();
    let made = &document.project;
    assert_eq!(parse_project(&read(&folder, PROJECT)).unwrap(), *made);
    assert_eq!(made.name, "Spring launch");
    assert_eq!(made.frame_rate, FrameRate { num: 30, den: 1 });
    assert_eq!(made.sizes, [wide()]);
    let tracks: Vec<_> = made
        .tracks
        .iter()
        .map(|track| (track.kind, track.name.as_str(), track.clips.len()))
        .collect();
    assert_eq!(
        tracks,
        [
            (TrackKind::Sound, "Music", 0),
            (TrackKind::Sound, "Voice", 0),
            (TrackKind::Footage, "Footage", 0),
            (TrackKind::Graphics, "Graphics", 0),
        ]
    );
    let view = project.view();
    assert!(view.problems.is_empty());
    assert_eq!((view.undo, view.redo), (None, None));
}

#[test]
fn every_name_makes_a_folder_that_windows_accepts() {
    let long = "Our very long film ".repeat(20);
    let cases = [
        ("Zoë's film", "Zoë's film"),
        ("春の動画 🎬", "春の動画 🎬"),
        ("a/b", "a-b"),
        (r#"a\b:c*d?e"f<g>h|i"#, "a-b-c-d-e-f-g-h-i"),
        ("one\ntwo\0three", "one-two-three"),
        ("CON", "_CON"),
        ("nul.txt", "_nul.txt"),
        ("Com1 .final", "_Com1 .final"),
        ("Console", "Console"),
        ("the end...", "the end"),
        ("dots. . .", "dots"),
        ("..", "Untitled"),
        ("", "Untitled"),
        (" \t", "Untitled"),
        (".hidden", ".hidden"),
        // Cut to 60 letters, which leaves a space at the end, and that goes too.
        (
            &long,
            "Our very long film Our very long film Our very long film Our",
        ),
    ];
    for (name, expected) in cases {
        let parent = tempfile::tempdir().unwrap();
        let project = OpenProject::create(parent.path(), name, wide(), |_| {}).unwrap();
        let folder = project.folder().file_name().unwrap().to_str().unwrap();
        assert_eq!(folder, expected, "{name:?}");
        assert!(folder.chars().count() <= 60);
        // The project keeps the name as it was typed.
        let typed = match name.trim() {
            "" => "Untitled",
            typed => typed,
        };
        assert_eq!(project.document().project.name, typed);
        let made: Vec<_> = fs::read_dir(parent.path()).unwrap().collect();
        assert_eq!(made.len(), 1);
        assert_eq!(made[0].as_ref().unwrap().file_name(), expected);
    }
}

#[test]
fn a_taken_name_gets_a_number() {
    let parent = tempfile::tempdir().unwrap();
    let folder = |name: &str| {
        let project = OpenProject::create(parent.path(), name, wide(), |_| {}).unwrap();
        assert_eq!(project.document().project.name, name);
        project.folder().file_name().unwrap().to_owned()
    };
    assert_eq!(folder("Film"), "Film");
    assert_eq!(folder("Film"), "Film 2");
    assert_eq!(folder("Film"), "Film 3");
    if cfg!(windows) {
        // Windows takes these for the same name.
        assert_eq!(folder("FILM"), "FILM 4");
    }
    // A file of that name is in the way too, and stays as it is.
    fs::write(parent.path().join("Notes"), "mine").unwrap();
    assert_eq!(folder("Notes"), "Notes 2");
    assert_eq!(read(parent.path(), "Notes"), "mine");
}

#[test]
fn a_project_that_cannot_be_made_leaves_nothing() {
    let parent = tempfile::tempdir().unwrap();
    // A file is where the folder for projects should be.
    let parent = parent.path().join("MotionWright");
    fs::write(&parent, "mine").unwrap();
    let refused = OpenProject::create(&parent, "Film", wide(), |_| {}).err();
    let refused = refused.unwrap().to_string();
    assert!(
        refused.starts_with("The project could not be made. "),
        "{refused}"
    );
    assert_eq!(fs::read_to_string(&parent).unwrap(), "mine");
}

// Opening a project.

#[test]
fn a_folder_without_a_project_is_refused_and_left_alone() {
    let folder = tempfile::tempdir().unwrap();
    let refused = |folder: &Path| OpenProject::open(folder, |_| {}).err().unwrap().to_string();
    let sentence = "There is no project in this folder.";
    assert_eq!(refused(folder.path()), sentence);
    assert_eq!(refused(&folder.path().join("missing")), sentence);
    assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 0);
}

#[test]
fn a_file_that_cannot_be_opened_is_not_changed() {
    let whole = read(&example_folder().1, PROJECT);
    let newer = whole.replacen("\"formatVersion\": 1", "\"formatVersion\": 2", 1);
    let damaged = "The project in the folder “My launch video” is damaged and cannot be opened. \
                   If you have a copy of that folder, open the copy. If not, keep the folder, and \
                   send us the file motionwright.json in it.";
    let cases = [
        (&whole.as_bytes()[..whole.len() / 2], damaged),
        (b"\xff\xfe{}", damaged),
        (
            newer.as_bytes(),
            "This project was made with a newer MotionWright. Update the app to open it.",
        ),
        (
            &whole.replacen("\"num\": 30", "\"num\": 0", 1).into_bytes(),
            "The project in the folder “My launch video” has mistakes in it and cannot be opened. \
             If you have a copy of that folder, open the copy. If not, keep the folder, and send \
             us the file motionwright.json in it.",
        ),
    ];
    for (bytes, sentence) in cases {
        let (_temporary, folder) = example_folder();
        fs::write(folder.join(PROJECT), bytes).unwrap();
        for _ in 0..2 {
            let refused = OpenProject::open(&folder, |_| {}).err().unwrap();
            assert_eq!(refused.to_string(), sentence);
        }
        assert_eq!(fs::read(folder.join(PROJECT)).unwrap(), bytes);
    }
}

/// The log that a user sends to us may hold the names of files, but nothing that is in them.
#[test]
fn what_is_logged_of_a_failure_says_nothing_out_of_the_project() {
    let whole = read(&example_folder().1, PROJECT);
    let cases = [
        whole.replacen("\"kind\": \"footage\"", "\"kind\": \"secret\"", 1),
        whole.replacen("\"media/clip.mp4\"", "\"secret/clip.mp4\"", 1),
    ];
    for (text, kind) in cases.iter().zip(["damaged", "mistakes"]) {
        let (_temporary, folder) = example_folder();
        fs::write(folder.join(PROJECT), text).unwrap();
        let refused = OpenProject::open(&folder, |_| {}).err().unwrap();
        // What is wrong with a damaged file quotes the word.
        let detail = format!("{refused:?}");
        assert!(kind != "damaged" || detail.contains("secret"), "{detail}");
        let line = refused.for_log();
        assert!(line.contains(PROJECT) && line.contains(kind), "{line}");
        assert!(!line.contains("secret"), "{line}");
    }

    // What the system says can hold a path. Its code says enough.
    let gone = io::Error::from_raw_os_error(2);
    let line = OpenError::Disk(gone).for_log();
    assert!(line.contains("NotFound, code 2"), "{line}");
    let secret = io::Error::other("secret");
    let line = OpenError::NotMade(secret).for_log();
    assert!(line.contains("Other") && !line.contains("secret"), "{line}");
}

#[test]
fn opening_and_closing_changes_no_file_of_the_project() {
    let (_temporary, folder) = example_folder();
    // As another program might write it.
    let text = format!("\u{feff}{}", read(&folder, PROJECT).replace('\n', "\r\n"));
    fs::write(folder.join(PROJECT), &text).unwrap();
    let title = read(&folder, TITLE_FILE);
    let project = open(&folder);
    assert_eq!(*project.document(), example());
    assert!(project.view().problems.is_empty());
    project.close().unwrap();
    assert_eq!(read(&folder, PROJECT), text);
    assert_eq!(read(&folder, TITLE_FILE), title);
}

#[test]
fn a_project_is_open_once_at_a_time() {
    let (_temporary, folder) = example_folder();
    let first = open(&folder);
    let refused = OpenProject::open(&folder, |_| {}).err().unwrap();
    assert_eq!(
        refused.to_string(),
        "This project is already open in another window."
    );
    // Closing lets go of it, also while something still holds the closed project.
    first.close().unwrap();
    let second = open(&folder);
    // So does dropping it, as a crash does.
    drop(second);
    open(&folder);
}

// Saving.

#[test]
fn an_edit_is_saved_within_two_seconds_and_touches_only_its_files() {
    // The computer may be busy with something else for a while, so one project in time is
    // enough. Each is opened anew, because the first save after that has to be in time too.
    let start = Instant::now();
    let (_temporary, folder, project, told, title, wipe) = loop {
        let (temporary, folder) = example_folder();
        let (project, told) = open_and_listen(&folder);
        let (title, wipe) = (read(&folder, TITLE_FILE), read(&folder, WIPE_FILE));
        let edited = Instant::now();
        project.apply(&rename("Renamed")).unwrap();
        assert!(matches!(next(&told), SaveStatus::Saving));
        assert!(matches!(next(&told), SaveStatus::Saved));
        let took = edited.elapsed();
        if took < Duration::from_secs(2) {
            break (temporary, folder, project, told, title, wipe);
        }
        assert!(start.elapsed() < SLOW, "no save in time, the last {took:?}");
    };
    let saved = parse_project(&read(&folder, PROJECT)).unwrap();
    assert_eq!(saved, project.document().project);
    assert_eq!(saved.name, "Renamed");
    // Byte for byte: it was not written again in another form.
    assert_eq!(read(&folder, TITLE_FILE), title);
    assert_eq!(read(&folder, JOURNAL), "", "all of it is saved");

    let project_text = read(&folder, PROJECT);
    project
        .apply(&request(json!([set_headline("New")])))
        .unwrap();
    assert!(matches!(next(&told), SaveStatus::Saving));
    assert!(matches!(next(&told), SaveStatus::Saved));
    let saved = parse_graphic(&read(&folder, TITLE_FILE)).unwrap();
    assert_eq!(Some(&saved), project.document().graphics.get(&saved.id));
    assert!(saved.edited_by_hand.contains("headline"));
    assert_eq!(read(&folder, PROJECT), project_text);
    assert_eq!(read(&folder, WIPE_FILE), wipe);
    assert_eq!(left_over(&folder), Vec::<PathBuf>::new());
}

/// Tells when a save puts a file in place, and its text.
struct ToldSwaps(Sender<(Instant, String)>);

impl Disk for ToldSwaps {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::rename(from, to)?;
        let swapped = Instant::now();
        // The test may have stopped listening.
        let _ = self.0.send((swapped, fs::read_to_string(to)?));
        Ok(())
    }
}

/// Edits that keep coming do not put off the save.
#[test]
fn a_long_row_of_edits_is_saved_on_the_way() {
    let (_temporary, folder) = example_folder();
    let (tell, told) = channel();
    let (tell_swap, swapped) = channel();
    let on_save = move |status| {
        let _ = tell.send(status);
    };
    let disk = Arc::new(ToldSwaps(tell_swap));
    let project = OpenProject::open_on(disk, &folder, on_save).unwrap();
    let start = Instant::now();
    // When each edit was made. Its number is its name, and the first is 1.
    let mut edits = Vec::new();
    let mut last_saved = 0;
    let mut waits = Vec::new();
    let in_time = |waits: &[Duration]| {
        let short = waits.iter().filter(|&&wait| wait < Duration::from_secs(2));
        short.count()
    };
    // The row goes on until two saves have come in time in the middle of it. The computer may
    // be too busy for others.
    while in_time(&waits) < 2 {
        assert!(
            start.elapsed() < SLOW,
            "{} edits, and the oldest in each save had waited for {waits:?}",
            edits.len()
        );
        edits.push(Instant::now());
        project.apply(&rename(&edits.len().to_string())).unwrap();
        std::thread::sleep(Duration::from_millis(20));
        for (swapped, text) in swapped.try_iter() {
            let name = parse_project(&text).unwrap().name;
            let saved: usize = name.parse().unwrap();
            assert!(saved > last_saved, "{saved} after {last_saved}");
            waits.push(swapped - edits[last_saved]);
            last_saved = saved;
        }
    }
    project.close().unwrap();
    assert!(matches!(told.try_iter().last(), Some(SaveStatus::Saved)));
    let saved = parse_project(&read(&folder, PROJECT)).unwrap().name;
    assert_eq!(saved, edits.len().to_string());
}

#[test]
fn undo_and_redo_are_saved_too() {
    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    project.apply(&rename_and_set_headline("New")).unwrap();
    assert_eq!(project.view().undo.as_deref(), Some("Test"));
    project.close().unwrap();

    let project = open(&folder);
    let after = project.document();
    assert_eq!(after.project.name, "New");
    // Undo lasts until the project is closed.
    assert_eq!(project.view().undo, None);
    assert!(!project.undo().unwrap());
    project.apply(&rename_and_set_headline("Newer")).unwrap();
    assert!(project.undo().unwrap());
    assert_eq!(project.view().redo.as_deref(), Some("Test"));
    project.close().unwrap();
    assert_eq!(open(&folder).document(), after);
}

#[test]
fn a_closed_project_takes_no_more_edits() {
    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    project.close().unwrap();
    let refused = project.apply(&rename("Late")).unwrap_err();
    assert_eq!(refused, EditError::Closed);
    assert_eq!(project.undo(), Err(EditError::Closed));
    // Closing it again is harmless.
    project.close().unwrap();
    assert_eq!(*open(&folder).document(), example());
}

#[test]
fn a_number_comes_back_exactly_as_it_was() {
    let (_temporary, folder) = example_folder();
    let id = GraphicId(Uuid::parse_str(TITLE).unwrap());
    let mut random = fastrand::Rng::with_seed(1);
    for _ in 0..50 {
        // Any bits at all, so also numbers with 17 digits.
        let number = f64::from_bits(random.u64(..));
        if !number.is_finite() {
            continue;
        }
        let project = open(&folder);
        let set = request(json!([{
            "type": "setGraphicValue", "graphicId": TITLE, "settingId": "spacing", "value": number,
        }]));
        project.apply(&set).unwrap();
        project.close().unwrap();
        let value = open(&folder).document().graphics[&id].values["spacing"].clone();
        assert_eq!(value, SettingValue::Number(number));
    }
}

// What a crash leaves.

#[test]
fn what_was_not_saved_comes_back_from_the_journal() {
    let (_temporary, folder) = example_folder();
    let before = read(&folder, PROJECT);
    let project = open_to_crash(&folder);
    project.apply(&rename("First")).unwrap();
    project.apply(&rename_and_set_headline("Second")).unwrap();
    project.apply(&rename("Third")).unwrap();
    project.undo().unwrap();
    let last = project.document();
    // Dropped and not closed, as in a crash.
    drop(project);
    assert_eq!(read(&folder, PROJECT), before, "nothing was saved");

    let (project, told) = open_and_listen(&folder);
    assert_eq!(project.document(), last);
    assert_eq!(last.project.name, "Second");
    // It is then saved without another edit.
    assert!(matches!(next(&told), SaveStatus::Saving));
    assert!(matches!(next(&told), SaveStatus::Saved));
    let saved = parse_project(&read(&folder, PROJECT)).unwrap();
    assert_eq!(saved, last.project);
    assert_eq!(read(&folder, JOURNAL), "");
}

#[test]
fn a_journal_with_a_torn_last_line_gives_back_the_rest() {
    let (_temporary, folder) = example_folder();
    let project = open_to_crash(&folder);
    project.apply(&rename_and_set_headline("First")).unwrap();
    let first = project.document();
    let whole = fs::read(folder.join(JOURNAL)).unwrap().len();
    project.apply(&rename_and_set_headline("Second")).unwrap();
    let second = project.document();
    drop(project);
    let journal = fs::read(folder.join(JOURNAL)).unwrap();
    assert!(journal.len() > whole + 100);

    let cuts = (whole..journal.len()).step_by(199);
    for cut in cuts.chain([journal.len() - 1, journal.len()]) {
        fs::write(folder.join(JOURNAL), &journal[..cut]).unwrap();
        let project = open_to_crash(&folder);
        let expected = if cut == journal.len() {
            &second
        } else {
            &first
        };
        assert_eq!(project.document(), *expected, "cut at {cut}");
        // The next line does not run into the torn one.
        project.apply(&rename("Third")).unwrap();
        let third = project.document();
        drop(project);
        assert_eq!(open_to_crash(&folder).document(), third, "cut at {cut}");
        assert!(unused_journals(&folder).is_empty());
    }
}

#[test]
fn a_journal_damaged_in_the_middle_gives_back_what_comes_before_and_is_kept() {
    let (_temporary, folder) = example_folder();
    let project = open_to_crash(&folder);
    project.apply(&rename("First")).unwrap();
    let first = project.document();
    let whole = fs::read(folder.join(JOURNAL)).unwrap().len();
    project.apply(&rename("Second")).unwrap();
    project.apply(&rename("Third")).unwrap();
    drop(project);
    let mut journal = fs::read(folder.join(JOURNAL)).unwrap();
    journal[whole + 5..whole + 50].fill(0);
    fs::write(folder.join(JOURNAL), &journal).unwrap();

    let project = open(&folder);
    assert_eq!(project.document(), first);
    assert_eq!(
        messages(&project),
        [(
            UNUSED.to_owned(),
            format!(
                "Some changes that were not saved could not be read, because their record is \
                 damaged. It was kept as {UNUSED}."
            )
        )]
    );
    // What could not be read does not get in the way of new lines.
    project.apply(&rename("Fourth")).unwrap();
    drop(project);
    assert_eq!(open(&folder).document().project.name, "Fourth");
    let kept = unused_journals(&folder);
    assert_eq!(kept.len(), 1);
    assert_eq!(fs::read(&kept[0]).unwrap(), journal);
}

/// Such as when a folder is kept in step between two computers, and the project was edited on
/// the other one after this one crashed. What belongs to the other file still comes back.
#[test]
fn only_the_file_that_was_changed_elsewhere_loses_its_unsaved_changes_and_that_is_said() {
    for changed in [PROJECT, TITLE_FILE] {
        let (_temporary, folder) = example_folder();
        let project = open_to_crash(&folder);
        project.apply(&rename_and_set_headline("Mine")).unwrap();
        let mine = project.document();
        drop(project);
        let elsewhere = read(&folder, changed).replacen("\"name\": \"", "\"name\": \"Other ", 1);
        fs::write(folder.join(changed), &elsewhere).unwrap();
        let journal = read(&folder, JOURNAL);

        let project = open(&folder);
        let mut expected = Document::clone(&mine);
        if changed == PROJECT {
            expected.project = parse_project(&elsewhere).unwrap();
        } else {
            let title = parse_graphic(&elsewhere).unwrap();
            expected.graphics.insert(title.id, title);
        }
        assert_eq!(*project.document(), expected, "{changed}");
        let kept = unused_journals(&folder);
        assert_eq!(kept.len(), 1);
        assert_eq!(fs::read_to_string(&kept[0]).unwrap(), journal);
        let found = messages(&project);
        assert_message(
            &found,
            UNUSED,
            &format!(
                "Some changes that were not saved could not be put back, because another program \
                 has changed {changed} since. They were kept as {UNUSED}."
            ),
        );
        assert_eq!(found.len(), 1);

        // What did come back is safe from the next crash too, before it is saved.
        drop(project);
        let project = open(&folder);
        assert_eq!(*project.document(), expected, "{changed}");
        project.close().unwrap();
        assert_eq!(read(&folder, changed), elsewhere);
        assert_eq!(unused_journals(&folder), kept);
        assert_eq!(messages(&open(&folder)), []);
    }
}

/// The clip was pointed at a copy of its graphic, and the copy's folder did not make it to this
/// computer. Half of that would leave a clip that shows nothing.
#[test]
fn unsaved_changes_that_only_fit_together_are_put_aside_together() {
    let (_temporary, folder) = example_folder();
    let project = open_to_crash(&folder);
    let id = Uuid::new_v4();
    write_graphic(&folder, "title-copy", id);
    project.add_graphic_folder("title-copy", None).unwrap();
    let mut set = set_headline("Only here");
    set["graphicId"] = json!(id);
    let point = json!({ "type": "setClipGraphic", "clipId": TITLE_CLIP, "graphicId": id });
    project.apply(&request(json!([point, set]))).unwrap();
    drop(project);
    fs::remove_dir_all(folder.join("graphics/title-copy")).unwrap();

    let project = open(&folder);
    assert_eq!(*project.document(), example());
    let found = messages(&project);
    assert_message(
        &found,
        UNUSED,
        &format!(
            "The changes that were not saved could not be put back, because \
             graphics/title-copy/graphic.json is gone or was changed by another program. \
             They were kept as {UNUSED}."
        ),
    );
    assert_eq!(found.len(), 1);
}

/// `.new` is what a save had written before its file was lost.
#[test]
fn a_lost_file_comes_back_from_the_copy_that_a_save_had_written() {
    let damages: [Option<&[u8]>; 4] = [None, Some(b""), Some(&[0; 500]), Some(b"{ \"forma")];
    for (file, damage) in [PROJECT, TITLE_FILE]
        .into_iter()
        .flat_map(|file| damages.map(|damage| (file, damage)))
    {
        let (_temporary, folder) = example_folder();
        let path = folder.join(file);
        fs::rename(&path, folder.join(format!("{file}.new"))).unwrap();
        if let Some(damage) = damage {
            fs::write(&path, damage).unwrap();
        }
        let project = open(&folder);
        assert_eq!(*project.document(), example(), "{file} {damage:?}");
        let found = messages(&project);
        assert_eq!(found.len(), 1);
        let (at, said) = &found[0];
        assert_eq!(at, file);
        match damage {
            Some(damage) if !damage.is_empty() => {
                let kept = kept_copies(&folder);
                assert_eq!(kept.len(), 1);
                assert_eq!(fs::read(folder.join(&kept[0])).unwrap(), damage);
                assert_eq!(
                    *said,
                    format!(
                        "{file} was damaged, and the last whole copy was put back. The damaged \
                         file was kept as {}.",
                        kept[0]
                    )
                );
            }
            Some(_) => assert_eq!(
                *said,
                format!("{file} was damaged, and the last whole copy was put back.")
            ),
            None => assert_eq!(
                *said,
                format!("{file} was missing, and the last whole copy was put back.")
            ),
        }
        project.close().unwrap();
        assert_eq!(left_over(&folder), Vec::<PathBuf>::new());
        assert_eq!(messages(&open(&folder)), []);
    }
}

#[test]
fn a_lost_file_comes_back_from_the_journal() {
    for (file, damage) in [
        (PROJECT, None),
        (PROJECT, Some("")),
        (TITLE_FILE, None),
        (TITLE_FILE, Some("{")),
    ] {
        let (_temporary, folder) = example_folder();
        let project = open_to_crash(&folder);
        project.apply(&rename_and_set_headline("New")).unwrap();
        let last = project.document();
        drop(project);
        fs::remove_file(folder.join(file)).unwrap();
        if let Some(damage) = damage {
            fs::write(folder.join(file), damage).unwrap();
        }
        // An older copy than the journal has.
        let old = root().join("crates/mw-project/tests/fixtures/launch-video");
        fs::copy(old.join(file), folder.join(format!("{file}.new"))).unwrap();

        // Also if this program is cut off before it has saved.
        for _ in 0..2 {
            let project = open_to_crash(&folder);
            assert_eq!(project.document(), last, "{file} {damage:?}");
        }
        fs::remove_file(folder.join(file)).unwrap();
        let project = open(&folder);
        assert_eq!(project.document(), last, "{file} {damage:?}");
        assert_eq!(messages(&project).len(), 1);
        assert_message(
            &messages(&project),
            file,
            &format!("{file} was missing, and the last whole copy was put back."),
        );
        assert!(unused_journals(&folder).is_empty());
        project.close().unwrap();
        let project = open(&folder);
        assert_eq!(project.document(), last);
        assert_eq!(messages(&project), []);
    }
}

/// The disk had the copy, but no longer the end of the journal.
#[test]
fn a_copy_that_the_journal_does_not_know_is_the_newer_one() {
    let (_temporary, folder) = example_folder();
    let project = open_to_crash(&folder);
    project.apply(&rename("Older")).unwrap();
    drop(project);
    let newer = read(&folder, PROJECT).replacen("My launch video", "Newer", 1);
    fs::write(folder.join("motionwright.json.new"), newer).unwrap();
    fs::remove_file(folder.join(PROJECT)).unwrap();
    let project = open(&folder);
    assert_eq!(project.document().project.name, "Newer");
    assert_eq!(unused_journals(&folder).len(), 1);
    assert_eq!(messages(&project).len(), 2, "{:?}", messages(&project));
}

#[test]
fn a_copy_that_is_not_whole_or_not_needed_is_not_used() {
    let (_temporary, folder) = example_folder();
    let whole = read(&folder, PROJECT);
    let new = folder.join("motionwright.json.new");
    // The file is whole, so the copy is only what a save left behind.
    fs::write(&new, whole.replacen("My launch video", "Left over", 1)).unwrap();
    let project = open(&folder);
    assert_eq!(*project.document(), example());
    assert_eq!(messages(&project), []);
    drop(project);
    // A file from a newer app is not damaged.
    let newer = whole.replacen("\"formatVersion\": 1", "\"formatVersion\": 2", 1);
    fs::write(folder.join(PROJECT), &newer).unwrap();
    let refused = OpenProject::open(&folder, |_| {}).err().unwrap();
    assert!(refused.to_string().contains("newer MotionWright"));
    assert_eq!(read(&folder, PROJECT), newer);

    // Neither the file nor the copy can be used.
    fs::write(&new, &whole[..300]).unwrap();
    fs::remove_file(folder.join(PROJECT)).unwrap();
    let refused = OpenProject::open(&folder, |_| {}).err().unwrap();
    assert_eq!(refused.to_string(), "There is no project in this folder.");
    assert_eq!(read(&folder, "motionwright.json.new"), whole[..300]);
}

/// A save may not delete the only whole copy before there is another.
#[test]
fn a_failed_save_leaves_the_last_whole_copy_when_its_file_is_gone() {
    let (_temporary, folder) = example_folder();
    let disk = Arc::new(FullDisk::default());
    let project = OpenProject::open_on(disk.clone(), &folder, |_| {}).unwrap();
    let whole = read(&folder, PROJECT);
    fs::rename(folder.join(PROJECT), folder.join("motionwright.json.new")).unwrap();
    disk.fill(0);
    project.apply(&rename("New")).unwrap();
    close(&project).unwrap_err();
    assert_eq!(read(&folder, "motionwright.json.new"), whole);
    disk.full.store(false, Ordering::SeqCst);
    project.close().unwrap();
    assert_eq!(open(&folder).document().project.name, "New");
    assert_eq!(left_over(&folder), Vec::<PathBuf>::new());
}

/// What is in the project's history, by its path from the project's folder.
fn history(folder: &Path) -> Vec<String> {
    let Ok(history) = fs::read_dir(folder.join(".motionwright/history")) else {
        return Vec::new();
    };
    let names = history.map(|entry| entry.unwrap().file_name().into_string().unwrap());
    let mut files: Vec<_> = names
        .map(|name| format!(".motionwright/history/{name}"))
        .collect();
    files.sort();
    files
}

fn unused_journals(folder: &Path) -> Vec<PathBuf> {
    let files = history(folder).into_iter();
    let unused = files.filter(|file| file.contains("journal-unused"));
    unused.map(|file| folder.join(file)).collect()
}

/// The copies of single files.
fn kept_copies(folder: &Path) -> Vec<String> {
    let files = history(folder).into_iter();
    files.filter(|file| !file.contains("/journal")).collect()
}

/// The half-written files in the project.
fn left_over(folder: &Path) -> Vec<PathBuf> {
    let files = [PROJECT, TITLE_FILE, WIPE_FILE];
    let new = files.map(|file| folder.join(format!("{file}.new")));
    new.into_iter().filter(|file| file.exists()).collect()
}

/// Ends the program at one of the steps in which the disk is changed: before the step, or, if
/// it is a write, half-way through.
///
/// Only the steps of the thread that made it count. A slow program would otherwise save by itself
/// between its edits, and its steps would be others than in the next run.
struct DyingDisk {
    steps_left: AtomicUsize,
    thread: ThreadId,
}

/// Ends the program at once: nothing is tidied up, and no other thread goes on. A real crash
/// would do the same to the disk, but Windows takes a second to report each.
fn die() -> ! {
    std::process::exit(9)
}

impl DyingDisk {
    fn is_last(&self) -> io::Result<bool> {
        if std::thread::current().id() != self.thread {
            return Err(io::ErrorKind::StorageFull.into());
        }
        Ok(self.steps_left.fetch_sub(1, Ordering::SeqCst) == 0)
    }

    fn step(&self) -> io::Result<()> {
        if self.is_last()? {
            die();
        }
        Ok(())
    }
}

impl Disk for DyingDisk {
    fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        self.step()?;
        if self.is_last()? {
            file.write_all(&bytes[..bytes.len() / 2])?;
            die();
        }
        file.write_all(bytes)
    }

    fn flush(&self, file: &File) -> io::Result<()> {
        self.step()?;
        file.sync_all()
    }

    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.step()?;
        fs::rename(from, to)
    }

    fn cut(&self, file: &File, length: u64) -> io::Result<()> {
        self.step()?;
        file.set_len(length)
    }
}

const KILL_FOLDER: &str = "MW_TEST_KILL_FOLDER";
const KILL_AT: &str = "MW_TEST_KILL_AT";
const KILL_EDITS: &str = "MW_TEST_KILL_EDITS";

/// Not a test of its own: `a_program_killed_at_any_step_of_a_save` runs it as a program that
/// is to die. It makes two edits, each of two files, and saves after each.
#[test]
#[ignore = "another test runs it as a program of its own"]
fn a_program_that_dies() {
    let Ok(folder) = std::env::var(KILL_FOLDER) else {
        return;
    };
    let number = |name| std::env::var(name).unwrap().parse().unwrap();
    let disk = DyingDisk {
        steps_left: AtomicUsize::new(number(KILL_AT)),
        thread: std::thread::current().id(),
    };
    let project = OpenProject::open_on(Arc::new(disk), Path::new(&folder), |_| {}).unwrap();
    for edit in 1..=number(KILL_EDITS) {
        project
            .apply(&rename_and_set_headline(&format!("Edit {edit}")))
            .unwrap();
    }
    project.close().unwrap();
}

/// Whether the program came to its end before the step at which it was to die.
fn run_until(folder: &Path, step: usize, edits: usize) -> bool {
    let program = Command::new(std::env::current_exe().unwrap())
        .args(["--ignored", "--exact", "a_program_that_dies"])
        .env(KILL_FOLDER, folder)
        .env(KILL_AT, step.to_string())
        .env(KILL_EDITS, edits.to_string())
        .output()
        .unwrap();
    program.status.success()
}

/// The project after `edits` of the edits that the dying program makes.
fn after_edits(edits: usize) -> Document {
    let mut document = example();
    if edits > 0 {
        document = apply(
            &document,
            &rename_and_set_headline(&format!("Edit {edits}")),
        )
        .unwrap();
    }
    document
}

#[test]
fn a_program_killed_at_any_step_of_a_save_leaves_the_old_or_the_new_project() {
    let states: Vec<_> = (0..=2).map(after_edits).collect();
    let mut found = BTreeSet::new();
    let mut last = 0;
    for step in 0.. {
        assert!(step < 100, "the program should have come to its end");
        let (_temporary, folder) = example_folder();
        let ended = run_until(&folder, step, 2);
        // Whatever the journal says, the files by themselves are whole.
        parse_project(&read(&folder, PROJECT)).unwrap();
        parse_graphic(&read(&folder, TITLE_FILE)).unwrap();

        let project = open(&folder);
        let document = project.document();
        let state = states.iter().position(|state| *state == *document);
        let state = state.unwrap_or_else(|| panic!("a mixture after step {step}: {document:?}"));
        assert!(state >= last, "a later crash lost more, at step {step}");
        assert!(unused_journals(&folder).is_empty());
        found.insert(state);
        last = state;
        // It can be worked on and saved as before.
        project.apply(&rename("After the crash")).unwrap();
        let after = project.document();
        project.close().unwrap();
        assert_eq!(open(&folder).document(), after);
        assert!(
            left_over(&folder)
                .iter()
                .all(|file| !file.ends_with(PROJECT))
        );
        if ended {
            // Two lines in the journal, two files, and the journal emptied.
            assert!(step >= 14, "only {step} steps were tried");
            break;
        }
    }
    assert_eq!(found, BTreeSet::from([0, 1, 2]));
}

/// The save of what a crash left can itself be cut off.
#[test]
fn a_program_killed_while_it_recovers_loses_nothing() {
    let (_temporary, crashed) = example_folder();
    let project = open_to_crash(&crashed);
    project.apply(&rename_and_set_headline("Edit 1")).unwrap();
    drop(project);
    for step in 0.. {
        assert!(step < 100, "the program should have come to its end");
        let copy = tempfile::tempdir().unwrap();
        copy_folder(&crashed, copy.path());
        let ended = run_until(copy.path(), step, 0);
        assert_eq!(*open(copy.path()).document(), after_edits(1), "step {step}");
        if ended {
            assert!(step >= 10, "only {step} steps were tried");
            break;
        }
    }
}

/// The same with a file that another program changed, and one that is damaged.
#[test]
fn a_program_killed_while_it_puts_things_right_loses_nothing() {
    let (_temporary, crashed) = example_folder();
    let project = open_to_crash(&crashed);
    project.apply(&rename_and_set_headline("Edit 1")).unwrap();
    drop(project);
    let elsewhere = read(&crashed, PROJECT).replacen("My launch video", "Elsewhere", 1);
    fs::write(crashed.join(PROJECT), elsewhere).unwrap();
    let title = crashed.join(TITLE_FILE);
    fs::rename(&title, crashed.join(format!("{TITLE_FILE}.new"))).unwrap();
    fs::write(&title, "{ damaged").unwrap();
    let mut expected = after_edits(1);
    expected.project.name = "Elsewhere".into();

    for step in 0.. {
        assert!(step < 100, "the program should have come to its end");
        let copy = tempfile::tempdir().unwrap();
        copy_folder(&crashed, copy.path());
        let ended = run_until(copy.path(), step, 0);
        let project = open(copy.path());
        assert_eq!(*project.document(), expected, "step {step}");
        // Both are kept, once or, if it was cut off just then, twice.
        assert!(!unused_journals(copy.path()).is_empty(), "step {step}");
        let mut kept = kept_copies(copy.path()).into_iter();
        assert!(kept.any(|kept| read(copy.path(), &kept) == "{ damaged"));
        project.close().unwrap();
        assert_eq!(*open(copy.path()).document(), expected, "step {step}");
        if ended {
            assert!(step >= 14, "only {step} steps were tried");
            break;
        }
    }
}

// A disk that gives out.

/// Refuses to write from a chosen step on, as a full disk does, half-way through the write.
#[derive(Default)]
struct FullDisk {
    full: AtomicBool,
    steps_left: AtomicUsize,
}

impl FullDisk {
    fn fill(&self, after_steps: usize) {
        self.steps_left.store(after_steps, Ordering::SeqCst);
        self.full.store(true, Ordering::SeqCst);
    }

    fn step(&self) -> io::Result<()> {
        if !self.full.load(Ordering::SeqCst) {
            return Ok(());
        }
        let left = self.steps_left.load(Ordering::SeqCst);
        self.steps_left
            .store(left.saturating_sub(1), Ordering::SeqCst);
        if left == 0 {
            return Err(io::ErrorKind::StorageFull.into());
        }
        Ok(())
    }
}

impl Disk for FullDisk {
    fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
        let room = self.step();
        if room.is_err() {
            file.write_all(&bytes[..bytes.len() / 2])?;
            return room;
        }
        file.write_all(bytes)
    }

    fn flush(&self, file: &File) -> io::Result<()> {
        self.step()?;
        file.sync_all()
    }

    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.step()?;
        fs::rename(from, to)
    }
}

const DISK_FULL: &str = "The project could not be saved. The disk is full. Make some room on it.";

/// The sentence for a failure, with the files that were not saved.
fn disk_full(files: &str) -> String {
    format!("{DISK_FULL} Not saved: {files}.")
}

/// The steps are a line in the journal, then write, flush and swap for each of two files. They
/// run side by side, because each waits for the save and for its second try.
#[test]
fn a_full_disk_leaves_the_files_whole_and_the_save_is_tried_again() {
    std::thread::scope(|threads| {
        for step in 0..7 {
            threads.spawn(move || fill_the_disk_after(step));
        }
    });
}

fn fill_the_disk_after(step: usize) {
    let (_temporary, folder) = example_folder();
    let old = (read(&folder, PROJECT), read(&folder, TITLE_FILE));
    let disk = Arc::new(FullDisk::default());
    let (project, told, go_on) = {
        let (tell, told) = channel();
        let (go_on, wait) = channel::<()>();
        let wait = Mutex::new(wait);
        let on_save = move |status| {
            let failed = matches!(status, SaveStatus::Failed(_));
            // The test may have stopped listening.
            let _ = tell.send(status);
            if failed {
                // The next try waits until the test has looked at the files.
                let _ = wait.lock().unwrap().recv();
            }
        };
        let project = OpenProject::open_on(disk.clone(), &folder, on_save);
        (project.unwrap(), told, go_on)
    };
    disk.fill(step);
    project.apply(&rename_and_set_headline("New")).unwrap();
    assert!(matches!(next(&told), SaveStatus::Saving));
    let SaveStatus::Failed(error) = next(&told) else {
        panic!("a full disk has to be told, at step {step}");
    };
    let new = &project.document();
    let title = &new.graphics[&GraphicId(Uuid::parse_str(TITLE).unwrap())];
    // The title is written first, and is on the disk after four steps.
    let missing = match step {
        0..4 => "graphics/title-a1b2/graphic.json and 1 more",
        _ => "motionwright.json",
    };
    assert_eq!(error.to_string(), disk_full(missing), "step {step}");
    if read(&folder, PROJECT) != old.0 {
        assert_eq!(parse_project(&read(&folder, PROJECT)).unwrap(), new.project);
    }
    if read(&folder, TITLE_FILE) != old.1 {
        assert_eq!(parse_graphic(&read(&folder, TITLE_FILE)).unwrap(), *title);
    }
    assert_eq!(left_over(&folder), Vec::<PathBuf>::new());

    // The user goes on, and then makes room. Until then nothing says "saving" again.
    project.apply(&rename("Newer")).unwrap();
    disk.full.store(false, Ordering::SeqCst);
    drop(go_on);
    assert!(matches!(next(&told), SaveStatus::Saved), "step {step}");
    let last = project.document();
    drop(project);
    assert_eq!(open(&folder).document(), last);
    assert_eq!(read(&folder, JOURNAL), "");
}

#[test]
fn a_project_that_cannot_be_saved_stays_open() {
    let (_temporary, folder) = example_folder();
    let disk = Arc::new(FullDisk::default());
    let (tell, told) = channel();
    let tell = Mutex::new(tell);
    let on_save = move |status| {
        // The test may have stopped listening.
        let _ = tell.lock().unwrap().send(status);
    };
    let project = OpenProject::open_on(disk.clone(), &folder, on_save).unwrap();
    disk.fill(0);
    project.apply(&rename("New")).unwrap();
    let refused = close(&project).unwrap_err().to_string();
    assert_eq!(refused, disk_full("motionwright.json"));
    let mut statuses = vec![next(&told)];
    while !matches!(statuses.last(), Some(SaveStatus::Failed(_))) {
        statuses.push(next(&told));
    }
    // The next tries fail for the same reason, which is not told again.
    std::thread::sleep(Duration::from_millis(2500));
    assert!(told.try_iter().next().is_none());
    // Making room is enough: no other edit has to come.
    disk.full.store(false, Ordering::SeqCst);
    assert!(matches!(next(&told), SaveStatus::Saved));
    project.apply(&rename("Newer")).unwrap();
    project.close().unwrap();
    assert_eq!(open(&folder).document().project.name, "Newer");
}

/// Refuses to swap in one file, as when another program holds it.
struct HeldFile(&'static str);

impl Disk for HeldFile {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        if to.ends_with(self.0) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        fs::rename(from, to)
    }
}

#[test]
fn a_file_that_cannot_be_written_keeps_no_other_from_being_saved() {
    for (held, other) in [(TITLE_FILE, PROJECT), (PROJECT, TITLE_FILE)] {
        let (_temporary, folder) = example_folder();
        let old = read(&folder, held);
        let project = OpenProject::open_on(Arc::new(HeldFile(held)), &folder, |_| {}).unwrap();
        for name in ["First", "Second"] {
            project.apply(&rename_and_set_headline(name)).unwrap();
            assert_eq!(
                close(&project).unwrap_err().to_string(),
                format!(
                    "The project could not be saved. MotionWright may not change this folder, \
                     or another program is using it. Not saved: {held}."
                )
            );
            assert!(read(&folder, other).contains(name), "{other}");
        }
        assert_eq!(read(&folder, held), old);
        // What was not saved is in the journal.
        let last = project.document();
        drop(project);
        assert_eq!(open(&folder).document(), last);
    }
}

#[test]
fn a_file_that_another_program_changed_is_kept_before_it_is_replaced() {
    for (file, name) in [(PROJECT, "motionwright"), (TITLE_FILE, "title-a1b2")] {
        let (_temporary, folder) = example_folder();
        let project = open(&folder);
        let theirs = read(&folder, file).replacen("\"name\": \"", "\"name\": \"Their ", 1);
        fs::write(folder.join(file), &theirs).unwrap();
        let (tell, told) = channel();
        project.when_problems_change(move || tell.send(()).unwrap());
        project.apply(&rename_and_set_headline("Mine")).unwrap();
        told.recv_timeout(SLOW)
            .expect("the window has to hear of it");
        let kept = kept_copies(&folder);
        assert_eq!(kept.len(), 1);
        assert_eq!(read(&folder, &kept[0]), theirs);
        // Such as `motionwright 2026-12-29 14.05.33.json`.
        let stamp = kept[0]
            .strip_prefix(&format!(".motionwright/history/{name} "))
            .and_then(|rest| rest.strip_suffix(".json"))
            .unwrap();
        let shape: String = stamp
            .chars()
            .map(|c| if c.is_ascii_digit() { '0' } else { c })
            .collect();
        assert_eq!(shape, "0000-00-00 00.00.00");
        assert_eq!(
            messages(&project),
            [(
                file.to_owned(),
                format!(
                    "Another program changed {file} while the project was open. Your version \
                     stays, and the other one was kept as {}.",
                    kept[0]
                )
            )]
        );

        // Our own saves are no reason to keep another.
        project.apply(&rename_and_set_headline("Mine too")).unwrap();
        let mine = project.document();
        project.close().unwrap();
        assert_eq!(kept_copies(&folder), kept);
        assert!(told.try_recv().is_err(), "nothing else is new");
        assert_eq!(open(&folder).document(), mine);
    }
}

/// Not even once a try, while the save goes on failing.
#[test]
fn what_another_program_changed_is_kept_once_and_never_lost_on_a_full_disk() {
    let (_temporary, folder) = example_folder();
    let disk = Arc::new(FullDisk::default());
    let project = OpenProject::open_on(disk.clone(), &folder, |_| {}).unwrap();
    let theirs = read(&folder, PROJECT).replacen("My launch video", "Theirs", 1);
    fs::write(folder.join(PROJECT), &theirs).unwrap();
    // Room for the line in the journal, but not to keep the copy, so the file stays as it is.
    disk.fill(1);
    project.apply(&rename("Mine")).unwrap();
    close(&project).unwrap_err();
    assert_eq!(read(&folder, PROJECT), theirs);
    // The saver may just be trying again, and then deletes its half copy in a moment.
    let start = Instant::now();
    while !kept_copies(&folder).is_empty() {
        assert!(start.elapsed() < SLOW, "{:?}", kept_copies(&folder));
        std::thread::sleep(Duration::from_millis(5));
    }
    // Room for the copy, but not for the save.
    for _ in 0..3 {
        disk.fill(2);
        close(&project).unwrap_err();
        assert_eq!(read(&folder, PROJECT), theirs);
    }
    disk.full.store(false, Ordering::SeqCst);
    project.close().unwrap();
    let kept = kept_copies(&folder);
    assert_eq!(kept.len(), 1);
    assert_eq!(read(&folder, &kept[0]), theirs);
    assert_eq!(open(&folder).document().project.name, "Mine");
}

/// Waits at the first swap until it is told to go on, and refuses every later one after a while.
struct OneSwap {
    at_swap: Sender<()>,
    go_on: Mutex<Option<Receiver<()>>>,
}

impl Disk for OneSwap {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        let first = self.go_on.lock().unwrap().take();
        let Some(go_on) = first else {
            std::thread::sleep(Duration::from_millis(200));
            return Err(io::ErrorKind::StorageFull.into());
        };
        // The test may have stopped listening.
        let _ = self.at_swap.send(());
        // Once nobody can tell it any more, it goes on.
        let _ = go_on.recv();
        fs::rename(from, to)
    }
}

/// The saver waits for its turn while `close` saves. An edit that comes in just then must not
/// fall between the two.
#[test]
fn closing_never_says_that_an_edit_is_saved_which_is_not() {
    let (_temporary, folder) = example_folder();
    let (go_on, wait) = channel();
    let disk = OneSwap {
        at_swap: channel().0,
        go_on: Mutex::new(Some(wait)),
    };
    let project: Arc<OnceLock<Arc<OpenProject>>> = Arc::default();
    let edited = project.clone();
    let (tell, told) = channel();
    let on_save = move |status| {
        if let (SaveStatus::Saved, Some(project)) = (&status, edited.get()) {
            // From another thread, as the window's edits come.
            let project = project.clone();
            let edit = std::thread::spawn(move || project.apply(&rename("Second")).unwrap());
            edit.join().unwrap();
        }
        tell.send(status).unwrap();
    };
    let opened = OpenProject::open_on(Arc::new(disk), &folder, on_save).unwrap();
    assert!(project.set(Arc::new(opened)).is_ok());
    let project = project.get().unwrap();
    project.apply(&rename("First")).unwrap();
    assert!(matches!(next(&told), SaveStatus::Saving));
    let closing = std::thread::spawn({
        let project = project.clone();
        move || close(&project)
    });
    // By then the saver wants to save as well.
    std::thread::sleep(Duration::from_millis(1200));
    go_on.send(()).unwrap();
    let closed = closing.join().unwrap();
    assert!(
        matches!(next(&told), SaveStatus::Saved),
        "of the first edit"
    );
    assert!(read(&folder, PROJECT).contains("\"First\""));
    let refused = closed.expect_err("the second edit is not in the file");
    assert_eq!(refused.to_string(), disk_full("motionwright.json"));
    // It is still open.
    project.apply(&rename("Third")).unwrap();
}

#[derive(PartialEq, Debug)]
enum Event {
    Flush,
    Saved,
}

/// Each time it is to say that something is really on it, it waits until it is told to go on.
struct SlowFlush {
    tell: Sender<Event>,
    go_on: Mutex<Receiver<()>>,
}

impl Disk for SlowFlush {
    fn flush(&self, file: &File) -> io::Result<()> {
        let _ = self.tell.send(Event::Flush);
        // Once nobody can tell it any more, it goes on.
        let _ = self.go_on.lock().unwrap().recv();
        file.sync_all()
    }
}

#[test]
fn a_slow_disk_never_holds_up_the_editing() {
    let (_temporary, folder) = example_folder();
    let (project, events, go_on) = {
        let (tell, events) = channel();
        let (go_on, wait) = channel();
        let disk = SlowFlush {
            tell: tell.clone(),
            go_on: Mutex::new(wait),
        };
        let on_save = move |status| {
            if matches!(status, SaveStatus::Saved) {
                let _ = tell.send(Event::Saved);
            }
        };
        let project = OpenProject::open_on(Arc::new(disk), &folder, on_save);
        (project.unwrap(), events, go_on)
    };
    project.apply(&rename("New")).unwrap();
    let mut flushes = 0;
    while events.recv_timeout(SLOW).unwrap() == Event::Flush {
        flushes += 1;
        let ask = || {
            project.document();
        };
        assert!(
            ends_meanwhile(ask, || go_on.send(()).unwrap()),
            "flush {flushes} held it up"
        );
        go_on.send(()).unwrap();
    }
    assert_eq!(flushes, 2, "of the file, and of the emptied journal");
    assert!(read(&folder, PROJECT).contains("\"New\""));
    assert_eq!(read(&folder, JOURNAL), "");
}

#[test]
fn a_project_that_cannot_be_saved_can_be_closed_as_it_is() {
    let (_temporary, folder) = example_folder();
    let old = read(&folder, PROJECT);
    let disk = Arc::new(FullDisk::default());
    let project = OpenProject::open_on(disk.clone(), &folder, |_| {}).unwrap();
    // Room for the line in the journal only.
    disk.fill(1);
    project.apply(&rename("New")).unwrap();
    close(&project).unwrap_err();
    let journal = read(&folder, JOURNAL);
    project.close_without_saving();
    assert_eq!(project.apply(&rename("Late")), Err(EditError::Closed));
    // Closing it once more saves nothing either.
    disk.full.store(false, Ordering::SeqCst);
    project.close().unwrap();
    assert_eq!(read(&folder, PROJECT), old);
    assert_eq!(read(&folder, JOURNAL), journal);
    // The work is not lost.
    assert_eq!(open(&folder).document().project.name, "New");
}

/// As when a network drive stops answering.
#[test]
fn closing_without_saving_does_not_wait_for_a_save_that_hangs() {
    let (_temporary, folder) = example_folder();
    let (at_swap, swapping) = channel();
    let (go_on, wait) = channel();
    let disk = SlowDisk {
        at_swap: Mutex::new(at_swap),
        go_on: Mutex::new(wait),
    };
    let (tell, told) = channel();
    let tell = Mutex::new(tell);
    let on_save = move |status| tell.lock().unwrap().send(status).unwrap();
    let project = OpenProject::open_on(Arc::new(disk), &folder, on_save).unwrap();
    project.apply(&rename_and_set_headline("New")).unwrap();
    let last = project.document();
    swapping.recv_timeout(SLOW).unwrap();
    let mut go_on = Some(go_on);
    let close = || project.close_without_saving();
    assert!(ends_meanwhile(close, || drop(go_on.take())));
    // The save may still write, so nobody else can have the project yet.
    let refused = OpenProject::open(&folder, |_| {}).err().unwrap();
    assert!(matches!(refused, OpenError::AlreadyOpen));
    drop(go_on);
    drop(project);
    // It wrote no other file, and said nothing more.
    assert!(!read(&folder, PROJECT).contains("New"));
    assert!(matches!(next(&told), SaveStatus::Saving));
    assert!(told.try_recv().is_err());
    assert_eq!(open(&folder).document(), last);
}

/// The next line has to hold what the failed one did, or the journal would mix the two.
#[test]
fn an_edit_that_the_journal_had_no_room_for_is_in_its_next_line() {
    let (_temporary, folder) = example_folder();
    let disk = Arc::new(FullDisk::default());
    let project = OpenProject::open_on(disk.clone(), &folder, |_| {}).unwrap();
    disk.fill(0);
    project.apply(&rename_and_set_headline("New")).unwrap();
    disk.full.store(false, Ordering::SeqCst);
    project.apply(&rename("Newer")).unwrap();
    let last = project.document();
    drop(project);
    assert_eq!(open(&folder).document(), last);
}

/// Waits before it swaps a file in, until it is told to go on.
struct SlowDisk {
    at_swap: Mutex<Sender<()>>,
    go_on: Mutex<Receiver<()>>,
}

impl Disk for SlowDisk {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        // The test listens for the first only.
        let _ = self.at_swap.lock().unwrap().send(());
        // Once nobody can tell it any more, it goes on.
        let _ = self.go_on.lock().unwrap().recv();
        fs::rename(from, to)
    }
}

#[test]
fn an_edit_made_during_a_save_does_not_wait_and_is_not_lost() {
    let (_temporary, folder) = example_folder();
    let (project, told, swapping, go_on) = {
        let (tell, told) = channel();
        let (at_swap, swapping) = channel();
        let (go_on, wait) = channel();
        let disk = OneSwap {
            at_swap,
            go_on: Mutex::new(Some(wait)),
        };
        let on_save = move |status| {
            let _ = tell.send(status);
        };
        let project = OpenProject::open_on(Arc::new(disk), &folder, on_save);
        (project.unwrap(), told, swapping, go_on)
    };
    project.apply(&rename("First")).unwrap();
    swapping.recv_timeout(SLOW).unwrap();
    let edit = || {
        project.apply(&rename("Second")).unwrap();
    };
    assert!(ends_meanwhile(edit, || go_on.send(()).unwrap()));
    go_on.send(()).unwrap();
    // The crash comes after that save and before the next, which is refused.
    assert!(matches!(next(&told), SaveStatus::Saving));
    assert!(matches!(next(&told), SaveStatus::Failed(_)));
    assert!(read(&folder, PROJECT).contains("\"First\""));
    drop(project);
    assert_eq!(open(&folder).document().project.name, "Second");
}

// Graphics.

/// Puts a copy of the title in a folder of its own, with another id.
fn write_graphic(folder: &Path, name: &str, id: Uuid) {
    let graphic = folder.join("graphics").join(name);
    fs::create_dir_all(&graphic).unwrap();
    let mut value: Value = serde_json::from_str(&read(folder, TITLE_FILE)).unwrap();
    value["id"] = json!(id);
    fs::write(graphic.join("graphic.json"), value.to_string()).unwrap();
}

fn clip_of(graphic: Uuid) -> Value {
    json!([{
        "type": "addClip", "trackId": GRAPHICS,
        "clip": {
            "id": Uuid::new_v4(), "source": { "type": "graphic", "graphicId": graphic },
            "start": 1000, "length": 90,
        },
    }])
}

#[test]
fn a_new_graphic_and_its_clip_are_one_step_and_its_folder_outlasts_undo() {
    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    let id = Uuid::new_v4();
    write_graphic(&folder, "end-card", id);
    let written = read(&folder, "graphics/end-card/graphic.json");

    let mut add = request(clip_of(id));
    add.label = "Add end card".into();
    let added = project.add_graphic_folder("end-card", Some(&add)).unwrap();
    assert_eq!(added, GraphicId(id));
    let after = project.document();
    assert!(after.graphics.contains_key(&added));
    assert_eq!(after.project.tracks[1].clips.len(), 2);
    assert_eq!(project.view().undo.as_deref(), Some("Add end card"));
    let end_card = folder.join("graphics").join("end-card");
    assert_eq!(project.graphic_folder(added).as_ref(), Some(&end_card));

    // A crash just after it loses neither.
    drop(project);
    let project = open(&folder);
    assert_eq!(project.document(), after);
    drop(project);

    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    write_graphic(&folder, "end-card", id);
    project.add_graphic_folder("end-card", Some(&add)).unwrap();
    let after = project.document();
    project.undo().unwrap();
    assert_eq!(*project.document(), example());
    assert_eq!(project.view().undo, None);
    assert_eq!(read(&folder, "graphics/end-card/graphic.json"), written);
    project.redo().unwrap();
    assert_eq!(project.document(), after);

    // A value changed in it reaches its file, also after undo and redo.
    let set = |value: &str| {
        let mut set = set_headline(value);
        set["graphicId"] = json!(id);
        request(json!([set]))
    };
    project.apply(&set("Bye")).unwrap();
    project.undo().unwrap();
    project.undo().unwrap();
    project.redo().unwrap();
    project.redo().unwrap();
    let last = project.document();
    project.close().unwrap();
    assert_eq!(open(&folder).document(), last);
    assert!(read(&folder, "graphics/end-card/graphic.json").contains("Bye"));
}

#[test]
fn a_copied_graphic_is_no_step() {
    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    project.apply(&rename("A")).unwrap();
    let id = Uuid::new_v4();
    write_graphic(&folder, "title-copy", id);
    let copy = project.add_graphic_folder("title-copy", None).unwrap();
    assert_eq!(project.view().undo.as_deref(), Some("Test"));

    // The change to one of two clips, as the screens make it.
    let mut set = set_headline("Only here");
    set["graphicId"] = json!(id);
    let point = json!({ "type": "setClipGraphic", "clipId": TITLE_CLIP, "graphicId": id });
    project.apply(&request(json!([point, set]))).unwrap();
    project.undo().unwrap();
    project.undo().unwrap();
    let document = project.document();
    assert_eq!(document.project, example().project);
    assert!(document.graphics.contains_key(&copy));
}

/// The names of the graphics' folders that the project lists.
fn listed(project: &OpenProject) -> Vec<String> {
    let snapshot = project.snapshot();
    let folders = snapshot.graphics().map(|graphic| {
        let folder = project.graphic_folder(graphic.id).unwrap();
        folder.file_name().unwrap().to_str().unwrap().to_owned()
    });
    let mut folders: Vec<_> = folders.collect();
    folders.sort();
    folders
}

/// So that the project can move to Windows, where these are one folder.
#[test]
fn no_two_graphics_folders_differ_only_in_large_and_small_letters() {
    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    let names = ["Title", "title", "TITLE", "Title 2"].map(|name| {
        let made = project.new_graphic_folder(name).unwrap();
        made.file_name().unwrap().to_str().unwrap().to_owned()
    });
    assert_eq!(names, ["Title", "title 2", "TITLE 3", "Title 2 2"]);
}

#[test]
fn a_graphic_that_nothing_uses_is_kept_but_not_listed() {
    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    // The wipe is used by a transition only.
    assert_eq!(listed(&project), ["title-a1b2", "wipe-c3d4"]);
    let (card, copy) = (Uuid::new_v4(), Uuid::new_v4());
    write_graphic(&folder, "end-card", card);
    write_graphic(&folder, "title-copy", copy);
    project
        .add_graphic_folder("end-card", Some(&request(clip_of(card))))
        .unwrap();
    let all = ["end-card", "title-a1b2", "wipe-c3d4"];
    assert_eq!(listed(&project), all);
    project.undo().unwrap();
    assert_eq!(listed(&project), all[1..]);
    project.redo().unwrap();
    assert_eq!(listed(&project), all);
    project.undo().unwrap();

    // The window needs a copy before any clip shows it.
    project.add_graphic_folder("title-copy", None).unwrap();
    assert_eq!(listed(&project), ["title-a1b2", "title-copy", "wipe-c3d4"]);
    project.close().unwrap();

    let project = open(&folder);
    assert_eq!(listed(&project), ["title-a1b2", "wipe-c3d4"]);
    for name in ["end-card", "title-copy"] {
        assert!(
            folder
                .join(format!("graphics/{name}/graphic.json"))
                .exists()
        );
    }
}

#[test]
fn a_graphic_that_cannot_be_added_changes_nothing() {
    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    let id = Uuid::new_v4();
    write_graphic(&folder, "good", id);
    write_graphic(&folder, "taken", Uuid::parse_str(TITLE).unwrap());
    fs::create_dir(folder.join("graphics/empty")).unwrap();
    fs::create_dir(folder.join("graphics/broken")).unwrap();
    fs::write(folder.join("graphics/broken/graphic.json"), "{").unwrap();
    let refused = |name: &str, request: Option<&EditRequest>| {
        project
            .add_graphic_folder(name, request)
            .unwrap_err()
            .to_string()
    };
    for name in [
        "empty",
        "missing",
        "broken",
        "../media",
        "good/../good",
        "",
        "..",
    ] {
        assert_eq!(
            refused(name, None),
            "The graphic could not be read.",
            "{name}"
        );
    }
    assert_eq!(
        refused("taken", None),
        "This graphic is in the project already."
    );
    let nowhere = request(json!([{ "type": "removeClip", "clipId": Uuid::new_v4() }]));
    assert_eq!(
        refused("good", Some(&nowhere)),
        "What you tried to change is no longer there."
    );
    assert_eq!(*project.document(), example());
    assert_eq!(project.graphic_folder(GraphicId(id)), None);
    // It can still be added when the edits are right.
    project
        .add_graphic_folder("good", Some(&request(clip_of(id))))
        .unwrap();
}

// The project rules.

#[test]
fn what_is_missing_is_reported_on_its_clips_and_the_project_opens() {
    let (_temporary, folder) = example_folder();
    fs::remove_file(folder.join("media/clip.mp4")).unwrap();
    fs::remove_file(folder.join("media/logo.png")).unwrap();
    fs::remove_dir_all(folder.join("graphics/wipe-c3d4")).unwrap();
    let project = open(&folder);
    let found = messages(&project);
    let missing = |what: &str| format!("The {what} is missing.");
    let film = "tracks[0].clips[0]";
    let logo = "tracks[0].clips[1]";
    assert_message(
        &found,
        &format!("{film}.source"),
        &missing("video clip.mp4"),
    );
    assert_message(
        &found,
        &format!("{logo}.source"),
        &missing("picture logo.png"),
    );
    assert_message(
        &found,
        &format!("{logo}.transitionIn.matte"),
        &missing("graphic"),
    );
    // The title's logo setting names the picture as well.
    assert_message(
        &found,
        "tracks[1].clips[0].source",
        &missing("picture media/logo.png"),
    );
    assert_eq!(found.len(), 4);

    // It is looked for again after every change.
    fs::write(folder.join("media/clip.mp4"), "").unwrap();
    project.apply(&rename("Again")).unwrap();
    assert_eq!(messages(&project).len(), 3);
}

#[test]
fn a_graphic_that_cannot_be_used_is_reported_and_not_changed() {
    let whole = read(&example_folder().1, TITLE_FILE);
    let damaged = "This graphic is damaged and cannot be used.";
    let on_clip = "tracks[1].clips[0].source";
    let cases = [
        // With no id to be read, the clip only knows that its graphic is not there.
        (whole[..200].to_owned(), "The graphic is missing.", true),
        (
            whole.replacen("\"length\": 90", "\"length\": 0", 1),
            damaged,
            false,
        ),
        (
            whole.replacen("\"formatVersion\": 1", "\"formatVersion\": 7", 1),
            "This graphic was made with a newer MotionWright. Update the app to use it.",
            false,
        ),
    ];
    for (text, message, also_on_folder) in cases {
        let (_temporary, folder) = example_folder();
        assert_ne!(text, whole);
        fs::write(folder.join(TITLE_FILE), &text).unwrap();
        let project = open(&folder);
        let found = messages(&project);
        assert_message(&found, on_clip, message);
        if also_on_folder {
            assert_message(&found, "graphics/title-a1b2", damaged);
        }
        assert_eq!(found.len(), 1 + usize::from(also_on_folder), "{found:?}");
        project.apply(&rename("New")).unwrap();
        project.close().unwrap();
        assert_eq!(read(&folder, TITLE_FILE), text);
    }
}

#[test]
fn of_two_graphics_with_one_id_the_first_by_name_is_used() {
    let (_temporary, folder) = example_folder();
    write_graphic(&folder, "a-second-title", Uuid::parse_str(TITLE).unwrap());
    let project = open(&folder);
    let id = GraphicId(Uuid::parse_str(TITLE).unwrap());
    let used = folder.join("graphics").join("a-second-title");
    assert_eq!(project.graphic_folder(id), Some(used));
    assert_eq!(
        messages(&project),
        [(
            "graphics/title-a1b2".to_owned(),
            "This graphic has the same id as a-second-title, which is used instead.".to_owned()
        )]
    );
}

#[test]
fn a_clip_longer_than_its_graphic_and_a_missing_picture_of_its_own_are_reported() {
    let (_temporary, folder) = example_folder();
    let project = open(&folder);
    let set_logo = json!({
        "type": "setGraphicValue", "graphicId": TITLE, "settingId": "logo", "value": "mine.png",
    });
    let stretch = |speed: u32| json!([set_logo, { "type": "updateClip", "clipId": TITLE_CLIP, "speedPercent": speed }]);
    project.apply(&request(stretch(101))).unwrap();
    let found = messages(&project);
    assert_message(
        &found,
        "tracks[1].clips[0].length",
        "The clip is longer than its graphic, which holds its last frame.",
    );
    assert_message(
        &found,
        "tracks[1].clips[0].source",
        "The picture mine.png is missing.",
    );
    // The picture belongs in the graphic's own folder.
    fs::write(folder.join("graphics/title-a1b2/mine.png"), "").unwrap();
    project.apply(&request(stretch(100))).unwrap();
    assert_eq!(messages(&project), []);
}

#[cfg(unix)]
#[test]
fn a_link_out_of_the_project_is_not_followed() {
    use std::os::unix::fs::symlink;

    let (temporary, folder) = example_folder();
    let outside = temporary.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("clip.mp4"), "").unwrap();
    fs::remove_file(folder.join("media/clip.mp4")).unwrap();
    symlink(outside.join("clip.mp4"), folder.join("media/clip.mp4")).unwrap();
    // One may also lie where a save puts its new file.
    let precious = outside.join("precious");
    fs::write(&precious, "mine").unwrap();
    symlink(&precious, folder.join("motionwright.json.new")).unwrap();
    let project = open(&folder);
    assert_message(
        &messages(&project),
        "tracks[0].clips[0].source",
        "The video clip.mp4 is missing.",
    );
    project.apply(&rename("New")).unwrap();
    project.close().unwrap();
    assert_eq!(fs::read_to_string(&precious).unwrap(), "mine");

    fs::remove_dir_all(folder.join(".motionwright")).unwrap();
    symlink(&outside, folder.join(".motionwright")).unwrap();
    assert!(OpenProject::open(&folder, |_| {}).is_err());
}

// Windows.

#[cfg(windows)]
mod windows {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;

    use super::*;

    const SHARE_READ: u32 = 1;

    /// Opens a file as a virus scanner may: nobody else can write or replace it meanwhile.
    fn hold(file: &Path) -> File {
        let mut options = OpenOptions::new();
        options
            .read(true)
            .share_mode(SHARE_READ)
            .open(file)
            .unwrap()
    }

    /// A file that a virus scanner lets go of when a try to replace it is refused 0.3 seconds
    /// or more after the first was.
    #[derive(Default)]
    struct Scanned(Mutex<Option<(File, Option<Instant>)>>);

    impl Disk for Scanned {
        fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
            let renamed = fs::rename(from, to);
            let mut held = self.0.lock().unwrap();
            if let (Err(_), Some((_, first))) = (&renamed, &mut *held) {
                let first = first.get_or_insert_with(Instant::now);
                if first.elapsed() >= Duration::from_millis(300) {
                    *held = None;
                }
            }
            renamed
        }
    }

    #[test]
    fn a_file_that_a_virus_scanner_holds_for_a_moment_is_replaced_after_it() {
        let (_temporary, folder) = example_folder();
        let (tell, told) = channel();
        let on_save = move |status| {
            let _ = tell.send(status);
        };
        let disk = Arc::new(Scanned::default());
        let project = OpenProject::open_on(disk.clone(), &folder, on_save).unwrap();
        *disk.0.lock().unwrap() = Some((hold(&folder.join(PROJECT)), None));
        project.apply(&rename("New")).unwrap();
        assert!(matches!(next(&told), SaveStatus::Saving));
        assert!(matches!(next(&told), SaveStatus::Saved));
        assert!(disk.0.lock().unwrap().is_none(), "it was in the way");
        assert!(read(&folder, PROJECT).contains("\"New\""));
    }

    #[test]
    fn a_file_that_stays_held_fails_the_save_and_stays_whole() {
        let (_temporary, folder) = example_folder();
        let old = read(&folder, PROJECT);
        let project = open(&folder);
        let held = hold(&folder.join(PROJECT));
        project.apply(&rename("New")).unwrap();
        assert_eq!(
            close(&project).unwrap_err().to_string(),
            "The project could not be saved. MotionWright may not change this folder, or \
             another program is using it. Not saved: motionwright.json."
        );
        // The saver goes on trying, so what is left of a failed try shows only without it.
        drop(project);
        assert_eq!(read(&folder, PROJECT), old);
        assert_eq!(left_over(&folder), Vec::<PathBuf>::new());
        let project = open(&folder);
        close(&project).unwrap_err();
        drop(held);
        project.close().unwrap();
        assert_eq!(open(&folder).document().project.name, "New");
    }

    #[test]
    fn a_project_deep_down_a_long_path_is_saved() {
        let temporary = tempfile::tempdir().unwrap();
        let mut parent = temporary.path().to_owned();
        while parent.as_os_str().len() < 300 {
            parent.push("a folder with quite a long name");
        }
        let project = OpenProject::create(&parent, "Film", wide(), |_| {}).unwrap();
        project.apply(&rename("New")).unwrap();
        project.close().unwrap();
        assert_eq!(open(project.folder()).document().project.name, "New");
    }
}
