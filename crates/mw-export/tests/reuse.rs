//! Graphics are rendered again only if they look different.

mod common;

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use common::*;
use mw_export::{ExportError, Progress};
use mw_project::*;
use mw_runtime::Helper;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

struct Studio {
    film: Film,
    helper: Helper,
    /// The file where the stand-in for the engine writes down each render.
    log: PathBuf,
    seen: usize,
}

impl Studio {
    async fn new(film: Film) -> Studio {
        let mut film = film;
        let log = film.folder().join("renders");
        Studio {
            helper: helper(&[("RENDERS", &log)]).await,
            film,
            log,
            seen: 0,
        }
    }

    /// Exports, and tells what was rendered for it.
    async fn renders(&mut self, scale: u32) -> Vec<Value> {
        let cancel = CancellationToken::new();
        let mut has_drawn = false;
        let export = self.film.export_as(scale, &self.helper, cancel, |now| {
            has_drawn |= matches!(now, Progress::Rendering(share) if share > 0.0);
        });
        export.await.unwrap();
        let log = fs::read_to_string(&self.log).unwrap();
        let all = log.lines().map(|line| serde_json::from_str(line).unwrap());
        let new = Vec::from_iter(all.skip(self.seen));
        self.seen += new.len();
        // The window tells from this whether its bar needs room for the drawing.
        assert_eq!(has_drawn, !new.is_empty());
        new
    }
}

fn number(band: usize) -> Value {
    json!({ "kind": "number", "band": band })
}

fn id_of(source: ClipSource) -> GraphicId {
    match source {
        ClipSource::Graphic { graphic_id } => graphic_id,
        ClipSource::Media { .. } => panic!("it should be a graphic"),
    }
}

/// Gives a graphic the settings of a headline and a logo.
fn with_settings(film: &mut Film, id: GraphicId) {
    let graphic = film.document.graphics.get_mut(&id).unwrap();
    let setting = |id: &str, group, kind| Setting {
        id: id.into(),
        label: id.into(),
        group,
        kind,
    };
    graphic.settings = vec![
        setting(
            "headline",
            SettingGroup::Text,
            SettingKind::Text {
                default: "Hello".into(),
                max_length: None,
            },
        ),
        setting(
            "logo",
            SettingGroup::Other,
            SettingKind::Image {
                default: Some("media/logo.png".into()),
            },
        ),
    ];
}

#[tokio::test]
async fn a_second_export_renders_nothing_and_a_new_headline_renders_one() {
    let mut film = Film::new();
    let titles = [0, 1, 2].map(|band| film.drawn(number(band), 12));
    let clips = titles.map(|title| clip(title, 0, 12));
    let ids = titles.map(id_of);
    for id in ids {
        with_settings(&mut film, id);
    }
    // One is used twice, once trimmed, and one is not seen.
    let trimmed = Clip {
        trim_start: 4,
        ..clip(titles[0], 12, 8)
    };
    let hidden = film.drawn(number(3), 12);
    let [first, second, third] = clips;
    film.track(TrackKind::Graphics, vec![first, trimmed]);
    film.track(TrackKind::Graphics, vec![second]);
    film.track(TrackKind::Graphics, vec![third]);
    film.track(TrackKind::Graphics, vec![clip(hidden, 0, 12)]);
    film.document.project.tracks[3].hidden = true;
    fs::write(film.folder().join("media/logo.png"), "a logo").unwrap();
    let mut studio = Studio::new(film).await;

    let first = studio.renders(1).await;
    let folders = first.iter().map(|request| {
        let folder = Path::new(request["folder"].as_str().unwrap());
        folder.file_name().unwrap().to_str().unwrap().to_owned()
    });
    let expected = BTreeSet::from_iter(ids.map(|id| id.0.to_string()));
    assert_eq!(first.len(), 3);
    assert_eq!(BTreeSet::from_iter(folders), expected);
    for request in &first {
        // The whole of it, and nothing past its end.
        assert_eq!((&request["from"], &request["to"]), (&json!(0), &json!(12)));
        assert_eq!(request["scale"], 1);
        assert_eq!(request["format"], "prores4444");
    }

    assert_eq!(studio.renders(1).await, Vec::<Value>::new());

    // What does not change how a graphic looks.
    let project = &mut studio.film.document.project;
    project.name = "Another name".into();
    project.tracks[0].clips[1].trim_start = 2;
    project.tracks[1].clips[0].fade_in = 5;
    let graphic = studio.film.document.graphics.get_mut(&ids[1]).unwrap();
    graphic.name = "Another title".into();
    graphic.edited_by_hand.insert("headline".into());
    assert_eq!(studio.renders(1).await, Vec::<Value>::new());

    let graphic = studio.film.document.graphics.get_mut(&ids[1]).unwrap();
    let headline = SettingValue::Text("Goodbye".into());
    graphic.values.insert("headline".into(), headline);
    let changed = studio.renders(1).await;
    assert_eq!(changed.len(), 1);
    assert_eq!(changed[0]["values"], json!({ "headline": "Goodbye" }));
    // The first headline is still there.
    let graphic = studio.film.document.graphics.get_mut(&ids[1]).unwrap();
    graphic.values.clear();
    assert_eq!(studio.renders(1).await.len(), 0);
}

#[tokio::test]
async fn whatever_changes_the_look_renders_again() {
    let mut film = Film::new();
    let title = film.drawn(number(1), 10);
    let id = id_of(title);
    with_settings(&mut film, id);
    film.track(TrackKind::Graphics, vec![clip(title, 0, 10)]);
    let folder = film.folder();
    fs::write(folder.join("media/logo.png"), "a logo").unwrap();
    let src = film.graphic_folder(id).join("src");
    let mut studio = Studio::new(film).await;
    assert_eq!(studio.renders(1).await.len(), 1);

    fs::write(src.join("look.json"), number(2).to_string()).unwrap();
    assert_eq!(studio.renders(1).await.len(), 1, "its source");
    let pictures = Pictures::of(&studio.film.target());
    assert_eq!(pictures.number(7, 2), 7);

    fs::write(src.join("style.css"), "").unwrap();
    assert_eq!(studio.renders(1).await.len(), 1, "a new file");
    fs::rename(src.join("style.css"), src.join("other.css")).unwrap();
    assert_eq!(studio.renders(1).await.len(), 1, "a file's name");
    fs::write(folder.join("media/logo.png"), "another logo").unwrap();
    assert_eq!(studio.renders(1).await.len(), 1, "a picture");

    // A save that is under way leaves these beside the file, which is no change to the look.
    for name in ["graphic.json.new", "graphic.json.newer"] {
        fs::write(src.parent().unwrap().join(name), "half").unwrap();
        assert_eq!(studio.renders(1).await.len(), 0, "{name}");
        fs::write(src.join(name), "whole").unwrap();
        assert_eq!(studio.renders(1).await.len(), 1, "{name} of its own");
    }

    let twice = studio.renders(2).await;
    assert_eq!((twice.len(), &twice[0]["scale"]), (1, &json!(2)), "scale");
    let size = &mut studio.film.document.project.sizes[0];
    size.width = 200;
    assert_eq!(studio.renders(1).await.len(), 1, "size");
    studio.film.document.project.frame_rate = FrameRate { num: 25, den: 1 };
    assert_eq!(studio.renders(1).await.len(), 1, "frame rate");
    studio.film.document.graphics.get_mut(&id).unwrap().length = 9;
    assert_eq!(studio.renders(1).await.len(), 1, "length");

    let version = Path::new("2");
    let env = [("RENDERS", &*studio.log), ("ENGINE_VERSION", version)];
    studio.helper = helper(&env).await;
    assert_eq!(studio.renders(1).await.len(), 1, "the engine's version");
    assert_eq!(studio.renders(1).await.len(), 0, "nothing");
}

#[tokio::test]
async fn a_change_during_the_export_is_not_seen() {
    let mut film = Film::new();
    let titles = [1, 2].map(|band| film.drawn(number(band), 10));
    film.track(TrackKind::Graphics, vec![clip(titles[0], 0, 10)]);
    film.track(TrackKind::Graphics, vec![clip(titles[1], 0, 10)]);
    let folders = titles.map(|title| film.graphic_folder(id_of(title)));
    let mut studio = Studio::new(film).await;

    // Both change once one of them has been rendered, so before the other is.
    let cancel = CancellationToken::new();
    let mut changed = false;
    let export = studio.film.export_as(1, &studio.helper, cancel, |now| {
        if matches!(now, Progress::Rendering(share) if share >= 0.5) && !changed {
            changed = true;
            for folder in &folders {
                fs::write(folder.join("src/look.json"), number(3).to_string()).unwrap();
            }
        }
    });
    let made = export.await.unwrap();
    assert!(changed);
    let pictures = Pictures::of(&made);
    assert_eq!((pictures.number(6, 1), pictures.number(6, 2)), (6, 6));
    // The next one sees it. The two are now alike, so one is enough.
    studio.seen = 2;
    assert_eq!(studio.renders(1).await.len(), 1);
    let pictures = Pictures::of(&made);
    assert_eq!((pictures.number(6, 1), pictures.number(6, 3)), (0, 6));
}

#[tokio::test]
async fn half_a_render_never_counts() {
    let mut film = Film::new();
    let title = film.drawn(number(1), 10);
    let id = id_of(title);
    film.track(TrackKind::Graphics, vec![clip(title, 0, 10)]);
    let mut studio = Studio::new(film).await;
    // A crash in the middle of a render leaves such a file.
    let cache = studio.film.folder().join(".motionwright/cache/export");
    let work = cache.join("work-0");
    fs::create_dir_all(&work).unwrap();
    fs::write(work.join(format!("{}.mov", id.0)), "half").unwrap();
    assert_eq!(studio.renders(1).await.len(), 1);
    let made = studio.film.target();
    assert_eq!(Pictures::of(&made).number(6, 1), 6);
    assert_eq!(fs::read_dir(&cache).unwrap().count(), 1);
}

/// A disk can lose what was written, and somebody can cut a file short.
#[tokio::test]
async fn a_damaged_graphic_is_rendered_again() {
    let mut film = Film::new();
    let title = film.drawn(number(1), 10);
    film.track(TrackKind::Graphics, vec![clip(title, 0, 10)]);
    let mut studio = Studio::new(film).await;
    assert_eq!(studio.renders(1).await.len(), 1);
    let cache = studio.film.folder().join(".motionwright/cache/export");
    let kept = || {
        let entries = Vec::from_iter(fs::read_dir(&cache).unwrap());
        assert_eq!(entries.len(), 1);
        entries[0].as_ref().unwrap().path()
    };
    let whole = fs::read(kept()).unwrap();
    let mut holed = whole.clone();
    let middle = whole.len() / 2;
    holed[middle..middle + 512].fill(0);
    for damaged in [&whole[..middle], &holed, &[]] {
        fs::write(kept(), damaged).unwrap();
        assert_eq!(studio.renders(1).await.len(), 1);
        assert_eq!(Pictures::of(&studio.film.target()).number(6, 1), 6);
        assert_eq!(studio.renders(1).await.len(), 0);
    }
}

/// Looking into some kinds of files means to read them from start to end.
#[tokio::test]
async fn what_is_known_of_a_file_is_kept_for_the_next_export() {
    let mut film = Film::new();
    let source = film.numbered(
        "a.mkv",
        30,
        FrameRate { num: 30, den: 1 },
        "-c:v libx264 -pix_fmt yuv420p",
    );
    film.document.project.media[0].length = Some(30);
    film.track(TrackKind::Footage, vec![clip(source, 0, 30)]);
    let cache = film.folder().join(".motionwright/cache/media");
    let notes = || {
        let all = fs::read_dir(&cache).unwrap().map(|entry| entry.unwrap());
        let of_probe = |path: &PathBuf| path.to_string_lossy().ends_with("probe2.json");
        Vec::from_iter(all.map(|entry| entry.path()).filter(of_probe))
    };
    let helper = helper(&[]).await;
    film.export_with(&helper).await.unwrap();
    let [note] = &notes()[..] else {
        panic!("{:?}", notes());
    };
    // The next export goes by the note, also if that is wrong.
    let mut known: Value = serde_json::from_slice(&fs::read(note).unwrap()).unwrap();
    assert_eq!(known["seconds"], 1.0);
    known["seconds"] = 0.1.into();
    fs::write(note, known.to_string()).unwrap();
    let error = film.export_with(&helper).await.unwrap_err();
    assert!(matches!(error, ExportError::FileCut { .. }), "{error:?}");
}
