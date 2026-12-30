//! Importing footage, sounds and pictures, and showing them.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use mw_media::{
    Library, News, SCHEME, Step, Views, address_of, answer, clean_up, import_all, sound_at_speed,
};
use mw_project::{Document, Edit, EditRequest, Frames, MediaId, MediaItem};
use mw_runtime::Tools;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, State, Wry};
use tauri_plugin_dialog::DialogExt;
use tauri_specta::Event;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::project::{CurrentProject, ProjectHandle, in_background};
use crate::programs::Programs;

/// How the import of one file is going.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ImportState {
    /// `share` goes from 0 to 1.
    Copying {
        #[specta(type = i32)]
        share: f64,
    },
    /// The file has been copied, and its editing copy and pictures are being made.
    Preparing {
        #[specta(type = i32)]
        share: f64,
    },
    /// The item is in the project, and `media_view` has what the window needs.
    Done { media_id: MediaId },
    /// `reason` is written for the user.
    Failed { reason: String },
    /// The project was closed first. Nothing of the file is left in it.
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct ImportChanged {
    /// Tells the imports apart, also when one file is imported twice.
    pub import_id: String,
    /// The full path of the file being imported.
    pub file: String,
    #[serde(flatten)]
    pub state: ImportState,
}

/// Where the window finds what it shows and plays of a media item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MediaView {
    /// Something is still being made. A field that is empty may then be filled later, and
    /// `MediaViewChanged` tells when to ask again. Otherwise the item has nothing for it.
    pub preparing: bool,
    /// A video to play in the preview: the file itself, or its editing copy.
    pub video_url: Option<String>,
    /// The picture of an image.
    pub picture_url: Option<String>,
    /// Small pictures of a video, for its clips on the timeline.
    pub strip: Option<Strip>,
    /// How loud a sound or a video is, for its clips on the timeline. The file holds one byte
    /// for each hundredth of a second: the loudest moment in it, from 0 to 255.
    pub peaks_url: Option<String>,
}

/// There is more to show of a media item than `media_view` said, or nothing more is coming.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct MediaViewChanged {
    pub media_id: MediaId,
}

/// One image that holds many small pictures of a video, from left to right and then from top to
/// bottom. As many stand in a row as fit in the image's width.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Strip {
    pub url: String,
    /// Picture `n` shows source frame `n` times this.
    pub every_frames: Frames,
    /// The size of one picture, in pixels.
    pub width: u32,
    pub height: u32,
}

/// How often the window hears how far an import is.
const TELL_EVERY: Duration = Duration::from_millis(100);

impl Library for ProjectHandle {
    fn folder(&self) -> &Path {
        self.folder()
    }

    fn document(&self) -> Arc<Document> {
        self.document()
    }

    fn closed(&self) -> CancellationToken {
        self.closed()
    }

    fn add(&self, name: &str, item: MediaItem) -> Result<(), String> {
        let request = EditRequest {
            label: format!("Import {name}"),
            edits: vec![Edit::AddMedia { item }],
        };
        self.apply(&request).map(|_| ())
    }
}

/// Hears of imports and views. The app's window, except in tests.
trait Window: Send + Sync {
    fn import_changed(&self, change: ImportChanged);
    fn view_changed(&self, media_id: MediaId);
}

impl Window for AppHandle {
    // Sending fails only when the window is gone.

    fn import_changed(&self, change: ImportChanged) {
        let _ = change.emit(self);
    }

    fn view_changed(&self, media_id: MediaId) {
        let _ = MediaViewChanged { media_id }.emit(self);
    }
}

/// What is known of the media of the project that is open. The app's state has one.
pub struct Media {
    window: Arc<dyn Window>,
    open: Mutex<Option<Opened>>,
}

#[derive(Clone)]
struct Opened {
    views: Arc<Views<ProjectHandle>>,
    /// Items that were asked for before the programs were there.
    waiting: Arc<Mutex<HashSet<MediaId>>>,
}

/// A panic in one command must not take the media away from all the others.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Media {
    fn new(window: impl Window + 'static) -> Media {
        Media {
            window: Arc::new(window),
            open: Mutex::default(),
        }
    }

    /// What is known of this project's media. It reads a folder the first time.
    fn of(&self, project: &ProjectHandle) -> Opened {
        let mut open = lock(&self.open);
        // Of the projects that are not closed there is only one.
        if let Some(known) = &*open
            && !known.views.library().closed().is_cancelled()
        {
            return known.clone();
        }
        let window = self.window.clone();
        let changed = move |id| window.view_changed(id);
        let opened = Opened {
            views: Views::new(project.clone(), changed),
            waiting: Arc::default(),
        };
        // The project was closed while somebody still had its handle.
        if !project.closed().is_cancelled() {
            clean_up(project.folder());
            *open = Some(opened.clone());
        }
        opened
    }

    /// Imports files side by side, as far as `mw_media` lets them. It answers at once.
    fn import(&self, project: &ProjectHandle, tools: &Tools, files: Vec<PathBuf>) {
        static NUMBER: AtomicU64 = AtomicU64::new(1);
        // The window hears of all of them first, in their order.
        let imports: Vec<_> = files
            .iter()
            .map(|file| {
                let import = Import {
                    window: self.window.clone(),
                    id: NUMBER.fetch_add(1, Ordering::Relaxed).to_string(),
                    file: file.to_string_lossy().into_owned(),
                    told: Mutex::default(),
                };
                import.step(Step::Copying(0.0));
                (kind_of(file), import)
            })
            .collect();
        let hear = move |number: usize, news| {
            let (kind, import) = &imports[number];
            import.tell(match news {
                News::Step(step) => return import.step(step),
                News::Done(Ok(media_id)) => ImportState::Done { media_id },
                News::Done(Err(error)) if error.is_cancelled() => ImportState::Cancelled,
                News::Done(Err(error)) => {
                    log::warn!("An import failed ({kind}): {}", error.for_log());
                    let reason = error.to_string();
                    ImportState::Failed { reason }
                }
            });
        };
        let (project, tools) = (project.clone(), tools.clone());
        tauri::async_runtime::spawn(async move {
            import_all(&project, &tools, files, hear).await;
        });
    }
}

/// The kind of a file by its ending, for the log. An ending that is not a usual one may be a part
/// of the name, which must not get there.
fn kind_of(file: &Path) -> &'static str {
    let ending = file.extension().and_then(|ending| ending.to_str());
    let mut usual = VIDEOS.iter().chain(SOUNDS).chain(PICTURES);
    let usual = usual.find(|usual| ending.is_some_and(|ending| ending.eq_ignore_ascii_case(usual)));
    usual.copied().unwrap_or("another kind")
}

/// The import of one file, as the window hears of it.
struct Import {
    window: Arc<dyn Window>,
    id: String,
    file: String,
    told: Mutex<Option<(Step, Instant)>>,
}

impl Import {
    /// Tells how far it is, but not more often than somebody could see.
    fn step(&self, step: Step) {
        let mut told = lock(&self.told);
        if let Some((last, then)) = &*told {
            let is_same_part = matches!(
                (last, step),
                (Step::Copying(_), Step::Copying(_)) | (Step::Preparing(_), Step::Preparing(_))
            );
            if *last == step || (is_same_part && then.elapsed() < TELL_EVERY) {
                return;
            }
        }
        *told = Some((step, Instant::now()));
        self.tell(match step {
            Step::Copying(share) => ImportState::Copying { share },
            Step::Preparing(share) => ImportState::Preparing { share },
        });
    }

    fn tell(&self, state: ImportState) {
        self.window.import_changed(ImportChanged {
            import_id: self.id.clone(),
            file: self.file.clone(),
            state,
        });
    }
}

/// The endings of the files that the dialog shows. What a file really is, the import finds out.
const VIDEOS: &[&str] = &[
    "mp4", "mov", "m4v", "mkv", "webm", "avi", "wmv", "mts", "m2ts", "ts", "mpg", "mpeg", "3gp",
    "flv", "ogv", "gif",
];
const SOUNDS: &[&str] = &[
    "mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "wma", "aif", "aiff",
];
const PICTURES: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp"];

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    let plugin = tauri::plugin::Builder::<Wry>::new("media").setup(|app, _| {
        app.manage(Media::new(app.clone()));
        Ok(())
    });
    builder
        .plugin(plugin.build())
        .register_asynchronous_uri_scheme_protocol(SCHEME, |context, request, responder| {
            let current = context.app_handle().try_state::<Arc<CurrentProject>>();
            let current = current.map(|current| current.inner().clone());
            // It reads from the disk, which would hold up the window's thread.
            tauri::async_runtime::spawn_blocking(move || {
                let open = current.and_then(|current| current.get().ok());
                let open = open.as_ref();
                let open = open.map(|open| (open.document().project.id, open.folder()));
                responder.respond(answer(open, &request));
            });
        })
}

/// Lets the user pick files, and imports them. It answers once they are picked; the rest is told
/// by `ImportChanged`.
#[tauri::command]
pub async fn choose_media(
    app: AppHandle,
    media: State<'_, Media>,
    current: State<'_, Arc<CurrentProject>>,
    programs: State<'_, Arc<Programs>>,
) -> Result<(), String> {
    // What is picked belongs to the project that is open now.
    let project = current.get()?;
    let tools = programs.tools()?;
    let all: Vec<_> = [VIDEOS, SOUNDS, PICTURES].concat();
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Import files")
        .add_filter("Videos, sounds and pictures", &all)
        .add_filter("Videos", VIDEOS)
        .add_filter("Sounds", SOUNDS)
        .add_filter("Pictures", PICTURES)
        .add_filter("All files", &["*"]);
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let (tell, picked) = oneshot::channel();
    dialog.pick_files(move |files| {
        // Nobody listens any more only when the app is closing.
        let _ = tell.send(files);
    });
    let files = picked.await.ok().flatten().unwrap_or_default();
    let files = files.into_iter().map(|file| {
        file.into_path().map_err(|error| {
            log::error!("A file from the dialog has no path: {error}");
            "This file cannot be opened.".to_owned()
        })
    });
    media.import(&project, &tools, files.collect::<Result<_, _>>()?);
    Ok(())
}

/// Imports the files at these full paths, such as those dropped on the window. It answers at
/// once; the rest is told by `ImportChanged`.
#[tauri::command]
pub async fn import_media(
    media: State<'_, Media>,
    current: State<'_, Arc<CurrentProject>>,
    programs: State<'_, Arc<Programs>>,
    files: Vec<String>,
) -> Result<(), String> {
    let project = current.get()?;
    let files = files.into_iter().map(PathBuf::from).collect();
    media.import(&project, &programs.tools()?, files);
    Ok(())
}

/// Answers at once with what there is, and starts to make what is missing, such as after the cache
/// was deleted.
#[tauri::command]
pub async fn media_view(app: AppHandle, media_id: MediaId) -> Result<MediaView, String> {
    in_background(move || {
        let project = app.state::<Arc<CurrentProject>>().get()?;
        let programs = app.state::<Arc<Programs>>();
        let media = app.state::<Media>();
        let tools = programs.tools().ok();
        if tools.is_none() {
            let opened = media.of(&project);
            let programs = programs.inner().clone();
            let ready = async move { drop(programs.tools_when_ready().await) };
            media.tell_when(ready, &opened, media_id);
        }
        media.view(&project, media_id, tools)
    })
    .await
}

impl Media {
    /// This looks at files, and has to be called within a Tokio runtime.
    fn view(
        &self,
        project: &ProjectHandle,
        id: MediaId,
        tools: Option<Tools>,
    ) -> Result<MediaView, String> {
        let view = self.of(project).views.view(id, tools)?;
        Ok(MediaView {
            preparing: view.preparing,
            video_url: view.video,
            picture_url: view.picture,
            strip: view.strip.map(|strip| Strip {
                url: strip.url,
                every_frames: strip.every_frames,
                width: strip.width,
                height: strip.height,
            }),
            peaks_url: view.peaks,
        })
    }

    /// Without the programs nothing can be made. This tells the window to ask again once they
    /// are there. Until then the view says that nothing is being prepared, because nobody knows
    /// whether the user will have them downloaded.
    fn tell_when(
        &self,
        ready: impl Future<Output = ()> + Send + 'static,
        opened: &Opened,
        id: MediaId,
    ) {
        let mut waiting = lock(&opened.waiting);
        waiting.insert(id);
        if waiting.len() > 1 {
            return;
        }
        let (window, waiting) = (self.window.clone(), opened.waiting.clone());
        let closed = opened.views.library().closed();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                () = closed.cancelled() => {}
                () = ready => {
                    let waiting = std::mem::take(&mut *lock(&waiting));
                    for id in waiting {
                        window.view_changed(id);
                    }
                }
            }
        });
    }
}

/// The address of an item's whole sound at a speed, with its pitch kept: a WAV file, 48 kHz
/// stereo. It is made first if need be, so the answer can take a while.
#[tauri::command]
pub async fn sound_url(
    current: State<'_, Arc<CurrentProject>>,
    programs: State<'_, Arc<Programs>>,
    media_id: MediaId,
    speed_percent: u32,
) -> Result<String, String> {
    let project = current.get()?;
    address_of_sound(&project, &programs.tools()?, media_id, speed_percent).await
}

async fn address_of_sound(
    project: &ProjectHandle,
    tools: &Tools,
    id: MediaId,
    speed_percent: u32,
) -> Result<String, String> {
    let document = project.document();
    let item = document.project.media.iter().find(|item| item.id == id);
    let item = item.ok_or("This file is no longer in the project.")?;
    let sound = sound_at_speed(
        tools,
        project.folder(),
        item,
        speed_percent,
        project.closed(),
    );
    let sound = sound.await.map_err(|error| {
        if !error.is_cancelled() {
            log::warn!("A sound at {speed_percent}% failed: {}", error.for_log());
        }
        error.to_string()
    })?;
    // It lies in the project's cache.
    let inside = sound.strip_prefix(project.folder()).unwrap_or(&sound);
    let parts: Vec<_> = inside.iter().map(|part| part.to_string_lossy()).collect();
    Ok(address_of(document.project.id, &parts.join("/"), None))
}

#[cfg(test)]
mod tests {
    use std::process::Command;

    use tauri::http::Request;
    use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};

    use super::*;

    #[derive(Debug, PartialEq)]
    enum Told {
        Import(ImportChanged),
        View(MediaId),
    }

    impl Window for UnboundedSender<Told> {
        // A test may have heard enough.

        fn import_changed(&self, change: ImportChanged) {
            let _ = self.send(Told::Import(change));
        }

        fn view_changed(&self, media_id: MediaId) {
            let _ = self.send(Told::View(media_id));
        }
    }

    fn start() -> (Media, UnboundedReceiver<Told>) {
        let (tell, told) = unbounded_channel();
        (Media::new(tell), told)
    }

    /// The programs that `MW_FFMPEG_PATH` and `MW_FFPROBE_PATH` name, or those on the path.
    fn tools() -> Tools {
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

    fn make(file: &Path, arguments: &str) {
        let mut command = Command::new(tools().ffmpeg);
        command.args(["-loglevel", "error", "-nostdin", "-f", "lavfi", "-i"]);
        let made = command.args(arguments.split(' ')).arg(file).status();
        assert!(made.unwrap().success());
    }

    async fn next(told: &mut UnboundedReceiver<Told>) -> Told {
        let next = tokio::time::timeout(Duration::from_secs(120), told.recv());
        next.await
            .expect("the window should hear something")
            .unwrap()
    }

    fn is_last(state: &ImportState) -> bool {
        !matches!(
            state,
            ImportState::Copying { .. } | ImportState::Preparing { .. }
        )
    }

    /// What the window hears until so many imports are over.
    async fn heard(told: &mut UnboundedReceiver<Told>, imports: usize) -> Vec<ImportChanged> {
        let mut heard: Vec<ImportChanged> = Vec::new();
        while heard.iter().filter(|change| is_last(&change.state)).count() < imports {
            if let Told::Import(change) = next(told).await {
                heard.push(change);
            }
        }
        heard
    }

    #[tokio::test]
    async fn files_are_imported_and_each_tells_how_it_goes() {
        let folder = tempfile::tempdir().unwrap();
        let (_current, project) = CurrentProject::open_for_tests(folder.path());
        let file = |name: &str| folder.path().join(name);
        make(&file("song.wav"), "sine=d=1");
        make(&file("logo.png"), "testsrc2=s=64x36 -frames:v 1");
        std::fs::write(file("notes.mp4"), "no film").unwrap();
        let files = [
            file("song.wav"),
            file("notes.mp4"),
            file("logo.png"),
            file("logo.png"),
        ];
        let (media, mut told) = start();
        media.import(&project, &tools(), files.to_vec());
        let heard = heard(&mut told, 4).await;

        // Before anything else, each says that it begins, in its order.
        let begun = heard[..4].iter().map(|change| {
            assert_eq!(change.state, ImportState::Copying { share: 0.0 });
            PathBuf::from(&change.file)
        });
        assert_eq!(begun.collect::<Vec<_>>(), files);
        let ids: HashSet<_> = heard[..4].iter().map(|change| &change.import_id).collect();
        assert_eq!(ids.len(), 4);
        let end = |number: usize| {
            let mut own = heard.iter().rev();
            let own = own.find(|change| change.import_id == heard[number].import_id);
            own.unwrap().state.clone()
        };
        let ImportState::Done { media_id: song } = end(0) else {
            panic!("{:?}", end(0));
        };
        let reason = "MotionWright cannot read this kind of file.".into();
        assert_eq!(end(1), ImportState::Failed { reason });
        assert!(matches!(end(2), ImportState::Done { .. }));
        assert_eq!(end(3), end(2));
        for change in heard
            .iter()
            .filter(|change| change.import_id == heard[0].import_id)
        {
            assert_eq!(change.file, heard[0].file);
        }
        let mut names: Vec<_> = project
            .document()
            .project
            .media
            .iter()
            .map(|item| item.file.clone())
            .collect();
        names.sort();
        assert_eq!(names, ["media/logo.png", "media/song.wav"]);
        // Each is an undo step of its own.
        let undo = project.undo().unwrap();
        assert!(undo.redo.unwrap().starts_with("Import "));

        // The window gets what it needs from the addresses.
        let project = project.redo().map(|_| project).unwrap();
        let get = |address: &str| {
            // As the app gets it on Windows, where the window has it in another form.
            let address = address.replace("http://mwmedia.", "mwmedia://");
            let request = Request::get(address).body(Vec::new()).unwrap();
            answer(
                Some((project.document().project.id, project.folder())),
                &request,
            )
            .into_body()
        };
        let view = media.view(&project, song, None).unwrap();
        assert!(!view.preparing && view.video_url.is_none());
        assert_eq!(get(&view.peaks_url.unwrap()).len(), 100);
        let sound = address_of_sound(&project, &tools(), song, 200)
            .await
            .unwrap();
        assert_eq!(get(&sound).len(), 44 + 24_000 * 4);
        let refused = address_of_sound(&project, &tools(), MediaId(Default::default()), 100).await;
        assert_eq!(
            refused.unwrap_err(),
            "This file is no longer in the project."
        );
    }

    #[tokio::test]
    async fn closing_the_project_cancels_every_import_and_the_next_project_gets_nothing() {
        let folder = tempfile::tempdir().unwrap();
        let (current, project) = CurrentProject::open_for_tests(&folder.path().join("a"));
        let files: Vec<_> = (0..5)
            .map(|n| folder.path().join(format!("{n}.avi")))
            .collect();
        make(&files[0], "testsrc2=s=1280x720:r=24:d=20 -c:v mpeg4 -q:v 8");
        for file in &files[1..] {
            std::fs::copy(&files[0], file).unwrap();
        }
        let (media, mut told) = start();
        media.import(&project, &tools(), files);
        // Until the first is in the middle of its work.
        loop {
            if let Told::Import(change) = next(&mut told).await
                && matches!(change.state, ImportState::Preparing { share } if share > 0.0)
            {
                break;
            }
        }
        current.close().unwrap();
        let (_other, new) = CurrentProject::open_for_tests(&folder.path().join("b"));
        let heard = heard(&mut told, 5).await;
        let ends = heard.iter().filter(|change| is_last(&change.state));
        assert!(
            ends.clone()
                .all(|change| change.state == ImportState::Cancelled)
        );
        assert_eq!(ends.count(), 5);
        assert_eq!(
            std::fs::read_dir(project.folder().join("media"))
                .unwrap()
                .count(),
            0
        );
        assert_eq!(new.document().project.media, []);
        // Also with a handle that somebody still has, the closed project does not take the
        // place of the new one.
        media.of(&new);
        media.of(&project);
        assert_eq!(media.of(&new).views.library().folder(), new.folder());
    }

    /// A project can be opened before the programs have been downloaded.
    #[tokio::test]
    async fn the_window_asks_again_once_the_programs_are_there() {
        let folder = tempfile::tempdir().unwrap();
        let (_current, project) = CurrentProject::open_for_tests(folder.path());
        let file = folder.path().join("song.wav");
        make(&file, "sine=d=1");
        let (media, mut told) = start();
        media.import(&project, &tools(), vec![file]);
        heard(&mut told, 1).await;
        let id = project.document().project.media[0].id;
        std::fs::remove_dir_all(project.folder().join(".motionwright/cache")).unwrap();

        let view = media.view(&project, id, None).unwrap();
        assert!(!view.preparing && view.peaks_url.is_none());
        let (fetched, ready) = oneshot::channel::<()>();
        let opened = media.of(&project);
        let ready = async { ready.await.unwrap() };
        media.tell_when(ready, &opened, id);
        media.tell_when(std::future::pending(), &opened, id);
        assert!(told.is_empty());
        fetched.send(()).unwrap();
        assert_eq!(next(&mut told).await, Told::View(id));
        assert!(media.view(&project, id, Some(tools())).unwrap().preparing);
        loop {
            assert_eq!(next(&mut told).await, Told::View(id));
            if !media.view(&project, id, Some(tools())).unwrap().preparing {
                break;
            }
        }
        assert!(media.view(&project, id, None).unwrap().peaks_url.is_some());
    }

    #[test]
    fn the_window_is_not_told_more_often_than_it_can_show() {
        let (tell, mut told) = unbounded_channel();
        let import = Import {
            window: Arc::new(tell),
            id: "1".into(),
            file: "clip.mp4".into(),
            told: Mutex::default(),
        };
        let began = Instant::now();
        for share in 0..=10_000 {
            import.step(Step::Copying(f64::from(share) / 10_000.0));
        }
        import.step(Step::Preparing(0.0));
        let most = 2 + began.elapsed().as_millis() / TELL_EVERY.as_millis();
        let states = std::iter::from_fn(|| told.try_recv().ok()).collect::<Vec<_>>();
        assert!(states.len() as u128 <= most, "{}", states.len());
        let Some(Told::Import(last)) = states.last() else {
            panic!("nothing was told");
        };
        assert_eq!(last.state, ImportState::Preparing { share: 0.0 });
    }

    #[test]
    fn a_name_does_not_get_into_the_log() {
        assert_eq!(kind_of(Path::new("my film.MP4")), "mp4");
        assert_eq!(kind_of(Path::new("offer for Mrs. Miller")), "another kind");
        assert_eq!(kind_of(Path::new("clip")), "another kind");
    }
}
