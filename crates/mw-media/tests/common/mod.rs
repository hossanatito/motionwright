//! What the tests share: FFmpeg, files made with it, and a project to put them in.
#![allow(dead_code, reason = "not every test file uses all of it")]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mw_media::{Library, MediaError, Step, View, Views, cache_folder, import};
use mw_project::{
    Document, Edit, EditRequest, FrameRate, MediaId, MediaItem, OpenProject, OutputSize,
};
use mw_runtime::Tools;
use tempfile::TempDir;
use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
use tokio_util::sync::CancellationToken;

/// Far longer than anything here should take, even on a slow machine.
pub const PATIENCE: Duration = Duration::from_secs(300);

/// The programs that `MW_FFMPEG_PATH` and `MW_FFPROBE_PATH` name, or those on the path.
pub fn tools() -> Tools {
    let named = |name| std::env::var_os(name).map(PathBuf::from);
    let ffmpeg = named("MW_FFMPEG_PATH");
    // On GitHub only the first is named. The other lies beside it.
    let beside = ffmpeg.as_ref().map(|ffmpeg| {
        let name = if cfg!(windows) {
            "ffprobe.exe"
        } else {
            "ffprobe"
        };
        ffmpeg.with_file_name(name)
    });
    Tools {
        chrome: "chrome".into(),
        ffmpeg: ffmpeg.unwrap_or("ffmpeg".into()),
        ffprobe: named("MW_FFPROBE_PATH")
            .or(beside)
            .unwrap_or("ffprobe".into()),
    }
}

/// Runs FFmpeg with these arguments, separated by spaces, and the file to make at the end.
pub fn ffmpeg(arguments: &str, to: &Path) {
    ffmpeg_with(&arguments.split_whitespace().collect::<Vec<_>>(), to);
}

pub fn ffmpeg_with(arguments: &[&str], to: &Path) {
    let output = Command::new(tools().ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"])
        .args(arguments)
        .arg(to)
        .output()
        .expect("FFmpeg should be there");
    let log = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{arguments:?}: {log}");
}

/// The bytes that FFmpeg gives for a file.
pub fn decoded(file: &Path, arguments: &str) -> Vec<u8> {
    let folder = tempfile::tempdir().unwrap();
    let to = folder.path().join("raw");
    let mut all = vec!["-i", file.to_str().unwrap()];
    all.extend(arguments.split_whitespace());
    ffmpeg_with(&all, &to);
    std::fs::read(to).unwrap()
}

/// What FFprobe says of the first video stream: one value for each field, in its own order.
pub fn asked(file: &Path, entries: &str) -> String {
    let output = Command::new(tools().ffprobe)
        .args(["-v", "error", "-select_streams", "v:0"])
        .args(["-show_entries", entries, "-of", "compact=p=0:nk=0"])
        .arg(file)
        .output()
        .expect("FFprobe should be there");
    String::from_utf8(output.stdout).unwrap()
}

/// The open project in a folder that is deleted at the end.
#[derive(Clone)]
pub struct Film {
    open: Arc<OpenProject>,
    closed: CancellationToken,
}

impl Library for Film {
    fn folder(&self) -> &Path {
        self.open.folder()
    }

    fn document(&self) -> Arc<Document> {
        self.open.document()
    }

    fn closed(&self) -> CancellationToken {
        self.closed.clone()
    }

    fn add(&self, name: &str, item: MediaItem) -> Result<(), String> {
        self.edit(Edit::AddMedia { item }, name)
    }
}

impl Film {
    pub fn new() -> (TempDir, Film) {
        Self::named("My film")
    }

    pub fn named(name: &str) -> (TempDir, Film) {
        let folder = tempfile::tempdir().unwrap();
        let size = OutputSize {
            id: "16x9".into(),
            width: 1920,
            height: 1080,
        };
        let open = OpenProject::create(folder.path(), name, size, |_| {}).unwrap();
        (folder, Self::of(open))
    }

    /// A project with another frame rate, which the app does not make yet.
    pub fn at(rate: FrameRate) -> (TempDir, Film) {
        let (folder, film) = Self::new();
        let place = film.folder().to_owned();
        film.close();
        drop(film);
        let file = place.join("motionwright.json");
        let mut project: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        project["frameRate"] = serde_json::to_value(rate).unwrap();
        std::fs::write(&file, project.to_string()).unwrap();
        let open = OpenProject::open(&place, |_| {}).unwrap();
        (folder, Self::of(open))
    }

    fn of(open: OpenProject) -> Film {
        Film {
            open: Arc::new(open),
            closed: CancellationToken::new(),
        }
    }

    pub fn close(&self) {
        self.open.close().unwrap();
        self.closed.cancel();
    }

    pub fn edit(&self, edit: Edit, label: &str) -> Result<(), String> {
        let request = EditRequest {
            label: label.into(),
            edits: vec![edit],
        };
        let done = self.open.apply(&request);
        done.map(|_| ()).map_err(|error| error.to_string())
    }

    pub fn undo(&self) {
        assert!(self.open.undo().unwrap());
    }

    pub fn item(&self, id: MediaId) -> MediaItem {
        let document = self.document();
        let mut items = document.project.media.iter();
        items.find(|item| item.id == id).unwrap().clone()
    }

    pub async fn import(&self, file: &Path) -> Result<MediaItem, MediaError> {
        let tools = tools();
        let id = in_time(import(self, &tools, file, |_| {})).await?;
        Ok(self.item(id))
    }

    /// The view of an item once nothing more is being made of it.
    pub async fn view(&self, id: MediaId) -> View {
        let (views, mut told) = views(self);
        settled(&views, &mut told, id).await
    }

    /// The names in `media/`, sorted.
    pub fn media(&self) -> Vec<String> {
        names(&self.folder().join("media"))
    }

    /// The names in the cache, sorted, but for the notes of what a file holds.
    pub fn cache(&self) -> Vec<String> {
        let mut names = names(&cache_folder(self.folder()));
        names.retain(|name| !name.ends_with(".content"));
        names
    }

    /// The file in the cache whose name ends like this.
    pub fn cached(&self, ending: &str) -> PathBuf {
        let mut names = self.cache().into_iter();
        let name = names.find(|name| name.ends_with(ending));
        let name = name.unwrap_or_else(|| panic!("no {ending} in {:?}", self.cache()));
        cache_folder(self.folder()).join(name)
    }
}

pub fn names(folder: &Path) -> Vec<String> {
    let Ok(files) = std::fs::read_dir(folder) else {
        return Vec::new();
    };
    let mut names: Vec<_> = files
        .map(|file| file.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}

/// Makes a folder that is really another one.
#[cfg(windows)]
pub fn junction(link: &Path, to: &Path) {
    // `mklink` takes `/` for an option.
    let path = |path: &Path| path.to_str().unwrap().replace('/', "\\");
    let mut command = Command::new("cmd");
    command.args(["/C", "mklink", "/J", &path(link), &path(to)]);
    assert!(command.output().unwrap().status.success());
}

pub async fn in_time<T>(work: impl Future<Output = T>) -> T {
    let done = tokio::time::timeout(PATIENCE, work).await;
    done.expect("this should not take so long")
}

/// Which items the window was told of.
pub type Told = UnboundedReceiver<MediaId>;

pub fn views(film: &Film) -> (Arc<Views<Film>>, Told) {
    let (tell, told) = unbounded_channel();
    let changed = move |id| {
        // The test may have what it needs.
        let _ = tell.send(id);
    };
    (Views::new(film.clone(), changed), told)
}

/// Asks for a view as the window does: again each time that it is told to, until nothing more
/// is being made.
pub async fn settled(views: &Arc<Views<Film>>, told: &mut Told, id: MediaId) -> View {
    in_time(async {
        loop {
            let view = views.view(id, Some(tools())).unwrap();
            if !view.preparing {
                return view;
            }
            assert_eq!(told.recv().await, Some(id));
        }
    })
    .await
}

/// Where the steps of an import are kept.
#[derive(Clone, Default)]
pub struct Steps(Arc<Mutex<Vec<Step>>>);

impl Steps {
    pub fn hear(&self) -> impl Fn(Step) + Send + Sync + 'static {
        let steps = self.0.clone();
        move |step| steps.lock().unwrap().push(step)
    }

    pub fn all(&self) -> Vec<Step> {
        self.0.lock().unwrap().clone()
    }
}
