//! Making the MP4.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use mw_export::{ExportError, Places, Progress, export, plan};
use mw_project::safe_name;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use tauri::{AppHandle, Manager, RunEvent, State, Wry};
use tauri_plugin_dialog::DialogExt;
use tauri_specta::Event;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::engines::Engines;
use super::project::{CurrentProject, ProjectHandle, in_background};
use crate::programs::Programs;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    /// 1 for the project's own size, or 2 for twice it. Nothing else is accepted.
    pub scale: u32,
}

/// How the export is going.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExportState {
    /// The graphics are being rendered. `share` goes from 0 to 1.
    Rendering {
        #[specta(type = i32)]
        share: f64,
    },
    /// Everything is being put together in the MP4. `share` starts from 0 again.
    Combining {
        #[specta(type = i32)]
        share: f64,
    },
    /// `file` is the full path of the MP4.
    Done { file: String },
    /// `reason` is written for the user.
    Failed { reason: String },
    /// Everything has stopped, and no file is left.
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type, Event)]
pub struct ExportChanged(pub ExportState);

impl From<Progress> for ExportState {
    fn from(progress: Progress) -> Self {
        match progress {
            Progress::Rendering(share) => Self::Rendering { share },
            Progress::Combining(share) => Self::Combining { share },
        }
    }
}

/// Hears how the export is going. The app's window, except in tests.
type Tell = dyn Fn(ExportState) + Send + Sync;

/// The export that is under way, of which there is one at most, and the last one that was
/// finished. The app's state has one, as `State<'_, Arc<Exports>>`.
pub struct Exports {
    tell: Box<Tell>,
    now: Mutex<Now>,
    /// Hears when an export has ended.
    ended: Condvar,
    last: Mutex<Option<PathBuf>>,
}

#[derive(Default)]
struct Now {
    export: Option<CancellationToken>,
    /// The user has chosen a place, so there are programs and files to clear away.
    is_working: bool,
    is_closing: bool,
}

impl Now {
    fn cancel(&self) {
        if let Some(export) = &self.export {
            export.cancel();
        }
    }
}

/// How long the app waits, when it closes, for an export to end its programs and to delete its
/// files. What is left then is deleted by the next export of the project.
const CLEANING: Duration = Duration::from_secs(5);

/// A panic in one export must not refuse all later ones.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// While this lives, no other export can begin.
struct Turn {
    exports: Arc<Exports>,
    cancel: CancellationToken,
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut now = lock(&self.exports.now);
        (now.export, now.is_working) = (None, false);
        self.exports.ended.notify_all();
    }
}

impl Exports {
    /// The app closes, so the export is cancelled, and no other one can begin. This waits until
    /// it has cleaned up, but not longer than `most`. The answer says whether it has.
    fn close(&self, most: Duration) -> bool {
        let mut now = lock(&self.now);
        // Both before anybody else can look, or one that begins in between goes on.
        now.is_closing = true;
        now.cancel();
        let waited = self
            .ended
            .wait_timeout_while(now, most, |now| now.is_working);
        !waited.unwrap_or_else(PoisonError::into_inner).0.is_working
    }

    fn new(tell: impl Fn(ExportState) + Send + Sync + 'static) -> Exports {
        Exports {
            tell: Box::new(tell),
            now: Mutex::default(),
            ended: Condvar::new(),
            last: Mutex::default(),
        }
    }

    /// `closed` is cancelled when the project is closed, which cancels the export too.
    fn begin(self: &Arc<Self>, closed: &CancellationToken) -> Result<Turn, String> {
        let mut now = lock(&self.now);
        if now.is_closing {
            return Err("MotionWright is closing.".into());
        }
        if now.export.is_some() {
            return Err("An export is already under way.".into());
        }
        let cancel = closed.child_token();
        now.export = Some(cancel.clone());
        Ok(Turn {
            exports: self.clone(),
            cancel,
        })
    }

    fn cancel(&self) {
        lock(&self.now).cancel();
    }

    /// The last finished export, if it is still there.
    fn last(&self) -> Result<PathBuf, String> {
        let last = lock(&self.last).clone();
        let last = last.ok_or("There is no finished export to show.")?;
        if !last.is_file() {
            return Err("The exported video is not where it was saved any more.".into());
        }
        Ok(last)
    }
}

impl Turn {
    /// Waits for the work and tells the window how it ended. The next export can begin before the
    /// window hears of that.
    fn finish(
        self,
        work: impl Future<Output = Result<PathBuf, ExportError>> + Send + 'static,
    ) -> impl Future<Output = ()> + Send {
        // From here on a closing app waits for it, also before anybody looks at the answer.
        lock(&self.exports.now).is_working = true;
        self.finish_work(work)
    }

    async fn finish_work(
        self,
        work: impl Future<Output = Result<PathBuf, ExportError>> + Send + 'static,
    ) {
        // In a task of its own, so that the window also hears of a panic.
        let done = tauri::async_runtime::spawn(work).await;
        let state = match done {
            Ok(Ok(file)) => {
                log::info!("An export is finished.");
                let state = ExportState::Done {
                    file: file.display().to_string(),
                };
                *lock(&self.exports.last) = Some(file);
                state
            }
            Ok(Err(ExportError::Cancelled)) => {
                log::info!("An export was cancelled.");
                ExportState::Cancelled
            }
            Ok(Err(error)) => {
                log::error!("An export failed. {}", error.for_log());
                ExportState::Failed {
                    reason: error.to_string(),
                }
            }
            Err(_) => {
                log::error!("An export ended early.");
                ExportState::Failed {
                    reason: "Something went wrong in MotionWright. Export again.".into(),
                }
            }
        };
        let exports = self.exports.clone();
        drop(self);
        (exports.tell)(state);
    }
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder.plugin(
        tauri::plugin::Builder::<Wry>::new("exports")
            // Plugins are set up before the window exists, so no command comes too early.
            .setup(|app, _| {
                let window = app.clone();
                app.manage(Arc::new(Exports::new(move |state| {
                    // This fails only when the window is gone.
                    let _ = ExportChanged(state).emit(&window);
                })));
                Ok(())
            })
            // Plugins hear of the end before the app stops the helper, which the export still
            // needs to end a render.
            .on_event(|app, event| {
                if let RunEvent::Exit = event
                    && !app.state::<Arc<Exports>>().close(CLEANING)
                {
                    log::warn!("The app closes before an export has cleaned up.");
                }
            })
            .build(),
    )
}

/// Asks the user where to save, then starts. It answers once that is settled; the rest is told
/// by `ExportChanged`. If the user picks no place, that is `Cancelled`.
#[tauri::command]
pub async fn start_export(
    app: AppHandle,
    request: ExportRequest,
    exports: State<'_, Arc<Exports>>,
    current: State<'_, Arc<CurrentProject>>,
    programs: State<'_, Arc<Programs>>,
    engines: State<'_, Arc<Engines>>,
) -> Result<(), String> {
    // Whatever can be refused is refused before the user has to choose a place.
    let project = current.get()?;
    let look = plan(&project.document(), request.scale);
    if !matches!(request.scale, 1 | 2) {
        return Err(ExportError::Scale.to_string());
    }
    if look.length == 0 {
        return Err(ExportError::Empty.to_string());
    }
    programs.tools()?;
    programs.helper().await?;
    let turn = exports.begin(&project.closed())?;

    let name = project.document().project.name.clone();
    let before = lock(&exports.last).clone();
    let Some(chosen) = ask_where(&app, &name, before).await? else {
        drop(turn);
        (exports.tell)(ExportState::Cancelled);
        return Ok(());
    };
    let to = in_background(move || with_ending(chosen)).await?;

    // They can have changed while the user was choosing.
    let tools = programs.tools()?;
    let helper = programs.helper().await?;
    let engine_context = engines.context(&tools).await?;
    let (scale, cancel) = (request.scale, turn.cancel.clone());
    let exports = exports.inner().clone();
    let work = async move {
        let plan = plan(&project.document(), scale);
        log::info!(
            "An export of {} frames at scale {scale} begins.",
            plan.length
        );
        let places = places(&project, &plan, to, engine_context);
        let tell = move |now: Progress| (exports.tell)(now.into());
        export(plan, places, &tools, &helper, cancel, tell).await
    };
    tauri::async_runtime::spawn(turn.finish(work));
    Ok(())
}

/// Shows the last finished export in its folder.
#[tauri::command]
pub async fn show_export(exports: State<'_, Arc<Exports>>) -> Result<(), String> {
    let exports = exports.inner().clone();
    in_background(move || show_in_folder(&exports.last()?)).await
}

/// Asks the export to stop. `Cancelled` tells when it has.
#[tauri::command]
pub async fn cancel_export(exports: State<'_, Arc<Exports>>) -> Result<(), String> {
    exports.cancel();
    Ok(())
}

fn places(
    project: &ProjectHandle,
    plan: &mw_export::ExportPlan,
    to: PathBuf,
    engine_context: Value,
) -> Places {
    let graphics = plan.graphics.iter();
    let folders = graphics.filter_map(|graphic| {
        let folder = project.graphic_folder(graphic.id)?;
        Some((graphic.id, folder))
    });
    Places {
        project: project.folder().to_owned(),
        graphics: folders.collect(),
        to,
        engine_context,
    }
}

/// The system's own question, which also asks before a file is replaced. Nothing is the answer if
/// the user picks no place.
async fn ask_where(
    app: &AppHandle,
    name: &str,
    before: Option<PathBuf>,
) -> Result<Option<PathBuf>, String> {
    let name = safe_name(name).unwrap_or_else(|| "Video".into());
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Export the video")
        .set_file_name(format!("{name}.mp4"))
        .add_filter("MP4 video", &["mp4"]);
    let videos = || app.path().video_dir().ok();
    let folder = before.and_then(|file| file.parent().map(Path::to_owned));
    if let Some(folder) = folder.filter(|folder| folder.is_dir()).or_else(videos) {
        dialog = dialog.set_directory(folder);
    }
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let (tell, picked) = oneshot::channel();
    dialog.save_file(move |file| {
        // Nobody listens any more only when the app is closing.
        let _ = tell.send(file);
    });
    let Some(file) = picked.await.ok().flatten() else {
        return Ok(None);
    };
    file.into_path().map(Some).map_err(|error| {
        log::error!("The place from the dialog has no path: {error}");
        "The video cannot be saved there.".into()
    })
}

/// The file always ends with `.mp4`. If that has to be added, the user was not asked about a file
/// that already has the longer name, so it is not replaced.
fn with_ending(chosen: PathBuf) -> Result<PathBuf, String> {
    let is_mp4 = |end: &std::ffi::OsStr| end.eq_ignore_ascii_case("mp4");
    if chosen.extension().is_some_and(is_mp4) {
        return Ok(chosen);
    }
    let longer = chosen.with_added_extension("mp4");
    if longer.exists() {
        let name = longer.file_name().unwrap_or_default().to_string_lossy();
        return Err(format!(
            "There is already a file called “{name}”. Export again, and choose that name if you \
             want to replace it."
        ));
    }
    Ok(longer)
}

#[cfg(windows)]
fn show_in_folder(file: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let folder = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    // Explorer has its own way of reading what follows, and a name cannot hold a quotation mark.
    let mut argument = std::ffi::OsString::from("/select,\"");
    argument.push(file);
    argument.push("\"");
    let mut explorer = std::process::Command::new(Path::new(&folder).join("explorer.exe"));
    open_with(explorer.raw_arg(argument))
}

#[cfg(not(windows))]
fn show_in_folder(file: &Path) -> Result<(), String> {
    let folder = file.parent().unwrap_or(file);
    open_with(std::process::Command::new("xdg-open").arg(folder))
}

fn open_with(program: &mut std::process::Command) -> Result<(), String> {
    match program.spawn() {
        Ok(mut child) => {
            // Its answer says nothing, but somebody has to take it.
            std::thread::spawn(move || child.wait());
            Ok(())
        }
        Err(error) => {
            log::error!("The folder could not be shown: {:?}", error.kind());
            Err("The folder could not be shown.".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{Receiver, channel};
    use std::time::Duration;

    use super::*;

    /// The state of the app, and what the window hears.
    fn start() -> (Arc<Exports>, Receiver<ExportState>) {
        let (tell, told) = channel();
        let tell = Mutex::new(tell);
        let exports = Exports::new(move |state| {
            let _ = lock(&tell).send(state);
        });
        (Arc::new(exports), told)
    }

    fn heard(told: &Receiver<ExportState>) -> Vec<ExportState> {
        told.try_iter().collect()
    }

    #[tokio::test]
    async fn there_is_one_export_at_a_time() {
        let (exports, told) = start();
        let open = CancellationToken::new();
        let first = exports.begin(&open).unwrap();
        let refusal = exports.begin(&open).err().unwrap();
        assert_eq!(refusal, "An export is already under way.");
        first.finish(async { Err(ExportError::Cancelled) }).await;
        assert_eq!(heard(&told), [ExportState::Cancelled]);
        // One where the user picked no place.
        drop(exports.begin(&open).unwrap());
        exports.begin(&open).unwrap();
    }

    #[tokio::test]
    async fn a_cancel_and_a_closed_project_reach_the_export() {
        let (exports, _told) = start();
        // Without an export this does nothing.
        exports.cancel();
        let open = CancellationToken::new();
        let turn = exports.begin(&open).unwrap();
        assert!(!turn.cancel.is_cancelled());
        exports.cancel();
        assert!(turn.cancel.is_cancelled() && !open.is_cancelled());
        drop(turn);

        let turn = exports.begin(&open).unwrap();
        assert!(!turn.cancel.is_cancelled());
        open.cancel();
        assert!(turn.cancel.is_cancelled());
    }

    #[tokio::test]
    async fn the_window_hears_how_it_ended() {
        let (exports, told) = start();
        let open = CancellationToken::new();
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("My film.mp4");
        std::fs::write(&file, "a film").unwrap();
        assert_eq!(
            exports.last().unwrap_err(),
            "There is no finished export to show."
        );

        let made = file.clone();
        let turn = exports.begin(&open).unwrap();
        turn.finish(async move { Ok(made) }).await;
        let done = ExportState::Done {
            file: file.display().to_string(),
        };
        assert_eq!(heard(&told), [done]);
        assert_eq!(exports.last().unwrap(), file);

        let turn = exports.begin(&open).unwrap();
        turn.finish(async { Err(ExportError::TargetDiskFull) })
            .await;
        let turn = exports.begin(&open).unwrap();
        turn.finish(async { panic!("a mistake in the export") })
            .await;
        let reasons = [
            ExportError::TargetDiskFull.to_string(),
            "Something went wrong in MotionWright. Export again.".into(),
        ];
        let failed = reasons.map(|reason| ExportState::Failed { reason });
        assert_eq!(heard(&told), failed);
        // The last one that worked is still the last one.
        assert_eq!(exports.last().unwrap(), file);
        std::fs::remove_file(&file).unwrap();
        exports.last().unwrap_err();
        exports.begin(&open).unwrap();
    }

    #[tokio::test]
    async fn a_closing_app_waits_until_the_export_has_cleaned_up() {
        let (exports, _told) = start();
        let folder = tempfile::tempdir().unwrap();
        let part = folder.path().join("half a film");
        std::fs::write(&part, "half").unwrap();
        let turn = exports.begin(&CancellationToken::new()).unwrap();
        let (cancel, file) = (turn.cancel.clone(), part.clone());
        let ending = tokio::spawn(turn.finish(async move {
            cancel.cancelled().await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            std::fs::remove_file(file).unwrap();
            Err(ExportError::Cancelled)
        }));
        let closing = exports.clone();
        // As in the app, the thread that waits is not one that works.
        let close = move || closing.close(Duration::from_secs(60));
        assert!(tokio::task::spawn_blocking(close).await.unwrap());
        assert!(!part.exists());
        ending.await.unwrap();
        // Nothing begins any more.
        exports.begin(&CancellationToken::new()).err().unwrap();
    }

    #[tokio::test]
    async fn a_closing_app_waits_for_no_work_that_hangs_and_for_no_question() {
        let (exports, _told) = start();
        // The user is still asked where to save.
        let turn = exports.begin(&CancellationToken::new()).unwrap();
        assert!(exports.close(Duration::from_secs(60)));
        assert!(turn.cancel.is_cancelled());

        let (exports, _told) = start();
        let turn = exports.begin(&CancellationToken::new()).unwrap();
        let hanging = tokio::spawn(turn.finish(std::future::pending()));
        let close = move || exports.close(Duration::from_millis(100));
        assert!(!tokio::task::spawn_blocking(close).await.unwrap());
        hanging.abort();
    }

    /// Somebody may begin an export at the very moment the app closes.
    #[test]
    fn no_export_slips_past_a_closing_app() {
        for _ in 0..20_000 {
            let (exports, _told) = start();
            let other = exports.clone();
            let beginning = std::thread::spawn(move || {
                while let Ok(turn) = other.begin(&CancellationToken::new()) {
                    std::thread::yield_now();
                    drop(turn);
                }
            });
            exports.close(Duration::ZERO);
            let export = lock(&exports.now).export.clone();
            assert!(export.is_none_or(|export| export.is_cancelled()));
            beginning.join().unwrap();
        }
    }

    #[test]
    fn a_name_without_an_ending_gets_one_but_replaces_nothing() {
        let folder = tempfile::tempdir().unwrap();
        let place = |name: &str| folder.path().join(name);
        std::fs::write(place("taken.mp4"), "").unwrap();
        for (chosen, expected) in [
            // The system has asked about this one.
            ("taken.mp4", "taken.mp4"),
            ("new.MP4", "new.MP4"),
            ("new", "new.mp4"),
            ("Trip v1.2", "Trip v1.2.mp4"),
            ("clip.mov", "clip.mov.mp4"),
        ] {
            assert_eq!(with_ending(place(chosen)), Ok(place(expected)));
        }
        let refusal = with_ending(place("taken")).unwrap_err();
        assert!(refusal.contains("“taken.mp4”"), "{refusal}");
    }
}
