//! Creating, opening and closing a project, and hearing how it changes.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use mw_project::{
    Document, EditError, EditRequest, Graphic, GraphicId, OpenError, OpenProject, OutputSize,
    Problem, Project, RecentProjects, Snapshot, disk_fault,
};
use mw_runtime::files;
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_dialog::DialogExt;
use tauri_specta::Event;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// The shape of a new project's picture.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Shape {
    /// 1920×1080, with the size id `16x9`.
    Wide,
    /// 1080×1920, with the size id `9x16`.
    Tall,
    /// 1080×1080, with the size id `1x1`.
    Square,
}

impl Shape {
    fn size(self) -> OutputSize {
        let (id, width, height) = match self {
            Shape::Wide => ("16x9", 1920, 1080),
            Shape::Tall => ("9x16", 1080, 1920),
            Shape::Square => ("1x1", 1080, 1080),
        };
        let id = id.into();
        OutputSize { id, width, height }
    }
}

/// The open project, as the window shows it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ProjectState {
    /// Goes up with every change and every opening, for as long as the app runs, so of two
    /// states the one with the higher revision is the newer.
    // Specta refuses `u64`, because JavaScript is exact only up to 2^53. That is far enough.
    #[specta(type = u32)]
    pub revision: u64,
    /// The full path of the project's folder.
    pub folder: String,
    pub project: Project,
    /// The graphics that a clip or a transition uses, and those that `copy_graphic` has made since
    /// the project was opened. Others can be in its folder, such as one that was undone.
    pub graphics: Vec<Graphic>,
    /// What the project rules find now.
    pub problems: Vec<Problem>,
    /// The label of the step that undo would take back, if there is one.
    pub undo: Option<String>,
    /// The label of the step that redo would do again, if there is one.
    pub redo: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RecentProject {
    pub name: String,
    /// What `open_project` takes.
    pub folder: String,
    /// When it was last opened, in milliseconds since 1970, as JavaScript's `Date` counts.
    #[specta(type = u32)]
    pub opened_at: u64,
    /// The folder is no longer there.
    pub missing: bool,
}

/// Whether the project on disk is up to date.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SaveStatus {
    Saved,
    Saving,
    /// `reason` is written for the user. The app goes on trying.
    Failed {
        reason: String,
    },
}

/// Sent after every change to the open project, also one that a command has just answered with.
#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct ProjectChanged(pub ProjectState);

#[derive(Debug, Clone, Serialize, Deserialize, Type, Event)]
pub struct SaveChanged(pub SaveStatus);

impl From<mw_project::SaveStatus> for SaveStatus {
    fn from(status: mw_project::SaveStatus) -> Self {
        match status {
            mw_project::SaveStatus::Saved => Self::Saved,
            mw_project::SaveStatus::Saving => Self::Saving,
            mw_project::SaveStatus::Failed(error) => Self::Failed {
                reason: for_the_user(&error, &error.for_log()),
            },
        }
    }
}

/// The sentence for the user. What helps to find the fault goes to the log.
fn for_the_user(error: &impl std::error::Error, for_log: &str) -> String {
    log::error!("{for_log}");
    error.to_string()
}

/// A panic in one command must not take the project away from all the others.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Hears what changes without having asked. The app's window, except in tests.
trait Window: Send + Sync {
    fn project_changed(&self, state: ProjectState);
    fn save_changed(&self, status: SaveStatus);
}

impl Window for AppHandle {
    // Sending fails only when the window is gone.

    fn project_changed(&self, state: ProjectState) {
        let _ = ProjectChanged(state).emit(self);
    }

    fn save_changed(&self, status: SaveStatus) {
        let _ = SaveChanged(status).emit(self);
    }
}

/// The one project that is open, if there is one. In the app's state it is an
/// `Arc<CurrentProject>`.
///
/// Its methods, and those of `ProjectHandle`, may wait for the disk. Call them inside
/// `in_background`.
pub struct CurrentProject {
    window: Arc<dyn Window>,
    /// Where new projects go.
    projects: PathBuf,
    recent: RecentProjects,
    /// Held while a project is opened or closed, so that there is one at a time.
    switching: Mutex<()>,
    open: Mutex<Option<ProjectHandle>>,
    revisions: Arc<Revisions>,
    look: Look,
}

/// The revisions of all the projects that were open since the app started. Neither lock is held
/// while anything waits for the disk.
#[derive(Default)]
struct Revisions {
    /// The highest that any state has.
    given: Mutex<u64>,
    /// The highest that the window has heard of. Held while the window is told, so that it never
    /// hears of an older state after a newer one.
    told: Mutex<u64>,
}

/// Finds the problems of a project. Tests put one in its place that takes long.
type Look = Arc<dyn Fn(&Snapshot) -> Vec<Problem> + Send + Sync>;

impl CurrentProject {
    fn new(window: impl Window + 'static, projects: PathBuf, recent: PathBuf) -> Self {
        Self {
            window: Arc::new(window),
            projects,
            recent: RecentProjects::new(recent),
            switching: Mutex::default(),
            open: Mutex::default(),
            revisions: Arc::default(),
            look: Arc::new(Snapshot::problems),
        }
    }

    /// The open project. Work that goes on for a while keeps this handle: it goes on meaning
    /// the same project when another is opened, and then refuses changes.
    pub fn get(&self) -> Result<ProjectHandle, String> {
        lock(&self.open).clone().ok_or("No project is open.".into())
    }

    /// Closes the open project, then makes the new one. If it cannot be made, the first is
    /// opened again, without its undo steps.
    fn create(&self, name: &str, shape: Shape) -> Result<ProjectState, String> {
        let _switching = lock(&self.switching);
        let before = self.get().ok();
        self.close_open()?;
        let made =
            self.load(|on_save| OpenProject::create(&self.projects, name, shape.size(), on_save));
        match made {
            Ok(loaded) => Ok(self.show(loaded)),
            Err(refusal) => {
                if let Some(before) = before
                    // Why this one cannot be opened is in the log.
                    && let Ok(loaded) = self.load(|on_save| OpenProject::open(before.folder(), on_save))
                {
                    self.show(loaded);
                }
                Err(refusal)
            }
        }
    }

    /// Opens a project in the place of the one that is open. If either cannot be done, the open
    /// one stays.
    pub(super) fn open(&self, folder: &Path) -> Result<ProjectState, String> {
        let _switching = lock(&self.switching);
        if let Ok(open) = self.get()
            && is_same_folder(open.folder(), folder)
        {
            self.remember(&open);
            return Ok(open.changed());
        }
        let loaded = self.load(|on_save| OpenProject::open(folder, on_save))?;
        self.close_open()?;
        Ok(self.show(loaded))
    }

    /// Gets a project from the disk that the window does not show yet.
    fn load(
        &self,
        open: impl FnOnce(
            Box<dyn Fn(mw_project::SaveStatus) + Send + Sync>,
        ) -> Result<OpenProject, OpenError>,
    ) -> Result<(OpenProject, Arc<Saving>), String> {
        let saving = Arc::new(Saving::default());
        let (heard, window) = (saving.clone(), self.window.clone());
        let on_save = move |status: mw_project::SaveStatus| heard.changed(&*window, status.into());
        let project = open(Box::new(on_save));
        let project = project.map_err(|error| for_the_user(&error, &error.for_log()))?;
        Ok((project, saving))
    }

    fn show(&self, (project, saving): (OpenProject, Arc<Saving>)) -> ProjectState {
        let handle = ProjectHandle(Arc::new(Opened {
            project,
            closed: CancellationToken::new(),
            window: self.window.clone(),
            look: self.look.clone(),
            saving,
            revisions: self.revisions.clone(),
            revision: AtomicU64::new(0),
        }));
        let opened = Arc::downgrade(&handle.0);
        handle.0.project.when_problems_change(move || {
            if let Some(opened) = opened.upgrade() {
                ProjectHandle(opened).changed();
            }
        });
        *lock(&self.open) = Some(handle.clone());
        let state = handle.changed();
        handle.0.saving.show(&*self.window);
        self.remember(&handle);
        state
    }

    /// Closes the open project as it is. What is not saved comes back when it is opened again.
    /// This waits for nothing, also not for a save that hangs.
    fn discard(&self) {
        let Ok(open) = self.get() else { return };
        open.0.project.close_without_saving();
        self.let_go(&open);
        // The last handle waits for the save that is under way.
        std::thread::spawn(move || drop(open));
    }

    /// A new project below this folder that is open, for the tests of other commands. Its window
    /// hears nothing.
    #[cfg(test)]
    pub(super) fn open_for_tests(folder: &Path) -> (CurrentProject, ProjectHandle) {
        struct Nobody;
        impl Window for Nobody {
            fn project_changed(&self, _: ProjectState) {}
            fn save_changed(&self, _: SaveStatus) {}
        }
        let current = CurrentProject::new(Nobody, folder.to_owned(), folder.join("recent.json"));
        current.create("Film", Shape::Wide).unwrap();
        let project = current.get().unwrap();
        (current, project)
    }

    pub(super) fn close(&self) -> Result<(), String> {
        let _switching = lock(&self.switching);
        self.close_open()
    }

    fn close_open(&self) -> Result<(), String> {
        let Ok(open) = self.get() else { return Ok(()) };
        let closed = open.0.project.close();
        closed.map_err(|error| for_the_user(&error, &error.for_log()))?;
        self.let_go(&open);
        Ok(())
    }

    /// Forgets a project that has been closed.
    fn let_go(&self, open: &ProjectHandle) {
        {
            // From here on the window hears no more of it.
            let _telling = lock(&self.revisions.told);
            open.0.closed.cancel();
        }
        open.0.saving.hide();
        lock(&self.open).take_if(|current| Arc::ptr_eq(&current.0, &open.0));
        // It may have been renamed since it was opened.
        let name = &open.document().project.name;
        log_failure(self.recent.renamed(open.folder(), name));
    }

    fn remember(&self, open: &ProjectHandle) {
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        log_failure(self.recent.opened(mw_project::RecentProject {
            name: open.document().project.name.clone(),
            folder: open.folder().to_owned(),
            opened_at: now.map_or(0, |now| now.as_millis() as u64),
        }));
    }

    fn recent(&self) -> Vec<RecentProject> {
        let projects = self.recent.list().into_iter();
        projects
            .map(|project| RecentProject {
                missing: project.is_missing(),
                folder: project.folder.to_string_lossy().into_owned(),
                name: project.name,
                opened_at: project.opened_at,
            })
            .collect()
    }
}

/// For the tests of other groups.
#[cfg(test)]
impl CurrentProject {
    /// One in a test's own folder, with a new project of this frame rate open. Nobody hears of
    /// its changes.
    pub(super) fn open_for_test(folder: &Path, frame_rate: mw_project::FrameRate) -> Self {
        struct Nobody;
        impl Window for Nobody {
            fn project_changed(&self, _: ProjectState) {}
            fn save_changed(&self, _: SaveStatus) {}
        }
        let recent = folder.join("app").join("recent.json");
        let current = Self::new(Nobody, folder.join("MotionWright"), recent);
        let made = current.create("Film", Shape::Wide).unwrap();
        current.close().unwrap();
        let file = Path::new(&made.folder).join("motionwright.json");
        let mut project = mw_project::parse_project(&fs::read_to_string(&file).unwrap()).unwrap();
        project.frame_rate = frame_rate;
        fs::write(&file, serde_json::to_string(&project).unwrap()).unwrap();
        current.open(Path::new(&made.folder)).unwrap();
        current
    }
}

/// The list of recent projects is only a convenience, so nothing stops when it cannot be
/// written.
fn log_failure(written: std::io::Result<()>) {
    if let Err(error) = written {
        log::error!(
            "The list of recent projects could not be written ({})",
            disk_fault(&error)
        );
    }
}

fn is_same_folder(a: &Path, b: &Path) -> bool {
    a == b || matches!((fs::canonicalize(a), fs::canonicalize(b)), (Ok(a), Ok(b)) if a == b)
}

/// How the saving of a project goes. The window hears of it only once it shows the project.
#[derive(Default)]
struct Saving(Mutex<Shown>);

#[derive(Default)]
struct Shown {
    is_shown: bool,
    last: Option<SaveStatus>,
}

impl Saving {
    fn changed(&self, window: &dyn Window, status: SaveStatus) {
        let mut shown = lock(&self.0);
        if shown.is_shown {
            window.save_changed(status);
        } else {
            shown.last = Some(status);
        }
    }

    fn show(&self, window: &dyn Window) {
        let mut shown = lock(&self.0);
        shown.is_shown = true;
        if let Some(status) = shown.last.take() {
            window.save_changed(status);
        }
    }

    fn hide(&self) {
        lock(&self.0).is_shown = false;
    }
}

/// A project that is open, or was when the handle was given out.
#[derive(Clone)]
pub struct ProjectHandle(Arc<Opened>);

struct Opened {
    project: OpenProject,
    closed: CancellationToken,
    window: Arc<dyn Window>,
    look: Look,
    saving: Arc<Saving>,
    revisions: Arc<Revisions>,
    /// The revision of this project's last change.
    revision: AtomicU64,
}

impl ProjectHandle {
    /// The full path of the project's folder.
    pub fn folder(&self) -> &Path {
        self.0.project.folder()
    }

    /// The timeline and the graphics as they are now. Later changes do not show in it.
    ///
    /// The files on the disk can be older than this, by a second or so, or for as long as they
    /// cannot be saved. So whoever copies a graphic's folder writes the copy's `graphic.json`
    /// from the graphic in here, and not from the file in the folder.
    pub fn document(&self) -> Arc<Document> {
        self.0.project.document()
    }

    /// The full path of a graphic's folder. The `graphic.json` in it can be older than
    /// `document`.
    pub fn graphic_folder(&self, id: GraphicId) -> Option<PathBuf> {
        self.0.project.graphic_folder(id)
    }

    /// Is cancelled once the project has been closed, for work that has to stop with it.
    pub fn closed(&self) -> CancellationToken {
        self.0.closed.clone()
    }

    /// Makes the edits as one undo step, and tells the window. A request without edits changes
    /// nothing. `Err` means that nothing has changed.
    pub fn apply(&self, request: &EditRequest) -> Result<ProjectState, String> {
        self.after(self.0.project.apply(request))
    }

    pub fn undo(&self) -> Result<ProjectState, String> {
        self.after(self.0.project.undo())
    }

    pub fn redo(&self) -> Result<ProjectState, String> {
        self.after(self.0.project.redo())
    }

    /// Makes a folder for a new graphic, called as the graphic is.
    pub fn new_graphic(&self, name: &str) -> Result<NewGraphic, String> {
        if self.0.project.is_closed() {
            return Err(EditError::Closed.to_string());
        }
        let folder = self.0.project.new_graphic_folder(name);
        let folder = folder.map_err(|error| {
            log::error!(
                "No folder for a graphic could be made ({})",
                disk_fault(&error)
            );
            "The graphic's folder could not be made."
        })?;
        Ok(NewGraphic {
            project: self.clone(),
            folder,
            is_added: false,
        })
    }

    fn after(&self, changed: Result<bool, EditError>) -> Result<ProjectState, String> {
        // An edit that is refused is no fault, so it is not logged.
        if changed.map_err(|error| error.to_string())? {
            Ok(self.changed())
        } else {
            Ok(self.state())
        }
    }

    /// Gives the project a new revision and tells the window.
    fn changed(&self) -> ProjectState {
        let (revision, snapshot) = {
            let mut given = lock(&self.0.revisions.given);
            // If it was closed just now, the change was still saved with it, but the window may
            // show another project already.
            if !self.0.closed.is_cancelled() {
                *given += 1;
                self.0.revision.store(*given, Ordering::SeqCst);
            }
            let revision = self.0.revision.load(Ordering::SeqCst);
            (revision, self.0.project.snapshot())
        };
        let state = self.state_at(revision, snapshot);
        let mut told = lock(&self.0.revisions.told);
        // While the files were looked for, a newer state may have been told, which has this
        // change too.
        if !self.0.closed.is_cancelled() && revision > *told {
            *told = revision;
            self.0.window.project_changed(state.clone());
        }
        state
    }

    fn state(&self) -> ProjectState {
        // Read first, so that a change in between can only make the state newer than it says.
        let revision = self.0.revision.load(Ordering::SeqCst);
        self.state_at(revision, self.0.project.snapshot())
    }

    /// Looks for the project's files, so it can take a moment.
    fn state_at(&self, revision: u64, snapshot: Snapshot) -> ProjectState {
        ProjectState {
            revision,
            folder: self.folder().to_string_lossy().into_owned(),
            project: snapshot.document.project.clone(),
            graphics: snapshot.graphics().cloned().collect(),
            problems: (self.0.look)(&snapshot),
            undo: snapshot.undo,
            redo: snapshot.redo,
        }
    }
}

/// The folder of a graphic that is being made. Unless the graphic is added in the end, the
/// folder is deleted with everything in it, so nobody else has to delete it, or may.
pub struct NewGraphic {
    project: ProjectHandle,
    folder: PathBuf,
    is_added: bool,
}

impl NewGraphic {
    /// The full path of the folder.
    pub fn folder(&self) -> &Path {
        &self.folder
    }

    /// Adds the graphic once all its files are written, `graphic.json` with a new id too, and
    /// tells the window. With a request, such as one that adds its clip, the graphic and the
    /// edits are one undo step. Without one it is no undo step, as `copy_graphic` needs it.
    /// `Err` means that nothing has changed.
    pub fn add(mut self, request: Option<&EditRequest>) -> Result<ProjectState, String> {
        let name = self.folder.file_name().and_then(|name| name.to_str());
        let project = &self.project.0.project;
        let added = project.add_graphic_folder(name.unwrap_or_default(), request);
        added.map_err(|error| for_the_user(&error, &error.for_log()))?;
        self.is_added = true;
        Ok(self.project.changed())
    }
}

impl Drop for NewGraphic {
    fn drop(&mut self) {
        if !self.is_added
            && let Err(error) = files::remove_all(&self.folder)
        {
            // Nothing uses it, so it only takes up room.
            log::error!(
                "A graphic's folder could not be deleted ({})",
                disk_fault(&error)
            );
        }
    }
}

/// Runs work that may wait for the disk where it holds up nothing else.
pub async fn in_background<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let done = tauri::async_runtime::spawn_blocking(work).await;
    done.unwrap_or_else(|_| {
        // The error can quote what a fault said. The log has the place of that fault already.
        log::error!("A command ended early.");
        Err("Something went wrong in MotionWright.".into())
    })
}

/// Runs work on the app's `CurrentProject` in the background.
pub(super) async fn with_current<T: Send + 'static>(
    app: &AppHandle,
    work: impl FnOnce(&CurrentProject) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let current = app.state::<Arc<CurrentProject>>().inner().clone();
    in_background(move || work(&current)).await
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
        // This plugin has to be the first: a second start of the app ends here, before it has
        // begun anything else.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            bring_forward(app)
        }))
        // For choosing files and folders, from Rust only. The window has no permission for it.
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri::plugin::Builder::<Wry>::new("current-project")
                // Plugins are set up before the window exists, so no command comes too early.
                .setup(|app, _| {
                    let paths = app.path();
                    let documents = paths
                        .document_dir()
                        .or_else(|_| paths.home_dir().map(|home| home.join("Documents")))?;
                    let recent = paths.app_local_data_dir()?.join("recent-projects.json");
                    let projects = documents.join("MotionWright");
                    app.manage(Arc::new(CurrentProject::new(app.clone(), projects, recent)));
                    Ok(())
                })
                .build(),
        )
}

fn bring_forward(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // These fail only when the window is closing.
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Makes a project in the MotionWright folder in Documents, and opens it.
#[tauri::command]
pub async fn create_project(
    app: AppHandle,
    name: String,
    shape: Shape,
) -> Result<ProjectState, String> {
    with_current(&app, move |current| current.create(&name, shape)).await
}

#[tauri::command]
pub async fn open_project(app: AppHandle, folder: String) -> Result<ProjectState, String> {
    with_current(&app, move |current| current.open(Path::new(&folder))).await
}

/// Lets the user pick a project's folder, and opens it. The answer is empty if they pick none.
#[tauri::command]
pub async fn choose_project(app: AppHandle) -> Result<Option<ProjectState>, String> {
    let mut dialog = app.dialog().file().set_title("Open a project");
    let projects = &app.state::<Arc<CurrentProject>>().projects;
    if projects.is_dir() {
        dialog = dialog.set_directory(projects);
    }
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let (tell, picked) = oneshot::channel();
    dialog.pick_folder(move |folder| {
        // Nobody listens any more only when the app is closing.
        let _ = tell.send(folder);
    });
    let Some(folder) = picked.await.ok().flatten() else {
        return Ok(None);
    };
    let folder = folder.into_path().map_err(|error| {
        log::error!("The folder from the dialog has no path: {error}");
        "This folder cannot be opened."
    })?;
    let opened = with_current(&app, move |current| current.open(&folder)).await?;
    Ok(Some(opened))
}

/// Saves what is not saved yet, then closes the project. If it cannot be saved, it stays open.
/// With `discard` it closes at once, without saving; what is not saved comes back when the
/// project is opened again.
#[tauri::command]
pub async fn close_project(app: AppHandle, discard: bool) -> Result<(), String> {
    with_current(&app, move |current| {
        if discard {
            current.discard();
            Ok(())
        } else {
            current.close()
        }
    })
    .await
}

/// The projects opened before, the latest first.
#[tauri::command]
pub async fn recent_projects(app: AppHandle) -> Result<Vec<RecentProject>, String> {
    with_current(&app, |current| Ok(current.recent())).await
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::sync::mpsc::{Receiver, Sender, channel};
    use std::time::{Duration, Instant};

    use serde_json::{Value, json};
    use tempfile::TempDir;

    use super::*;

    #[derive(Debug, PartialEq)]
    enum Told {
        Project(Box<ProjectState>),
        Save(SaveStatus),
    }

    struct Listener(Mutex<Sender<Told>>);

    impl Window for Listener {
        // A test may stop listening before the project is closed.

        fn project_changed(&self, state: ProjectState) {
            let _ = lock(&self.0).send(Told::Project(Box::new(state)));
        }

        fn save_changed(&self, status: SaveStatus) {
            let _ = lock(&self.0).send(Told::Save(status));
        }
    }

    /// The app's state in a folder that is deleted at the end, and what the window hears.
    fn start() -> (TempDir, CurrentProject, Receiver<Told>) {
        let folder = tempfile::tempdir().unwrap();
        let (current, told) = start_in(folder.path());
        (folder, current, told)
    }

    fn start_in(folder: &Path) -> (CurrentProject, Receiver<Told>) {
        let (tell, told) = channel();
        let listener = Listener(Mutex::new(tell));
        let recent = folder.join("app").join("recent.json");
        let current = CurrentProject::new(listener, folder.join("MotionWright"), recent);
        (current, told)
    }

    /// The states that the window heard of so far.
    fn states(told: &Receiver<Told>) -> Vec<ProjectState> {
        let told = told.try_iter().filter_map(|told| match told {
            Told::Project(state) => Some(*state),
            Told::Save(_) => None,
        });
        told.collect()
    }

    fn next_status(told: &Receiver<Told>) -> SaveStatus {
        loop {
            if let Told::Save(status) = told.recv_timeout(Duration::from_secs(20)).unwrap() {
                return status;
            }
        }
    }

    fn request(edits: Value) -> EditRequest {
        serde_json::from_value(json!({ "label": "Test", "edits": edits })).unwrap()
    }

    fn rename(name: &str) -> EditRequest {
        request(json!([{ "type": "renameProject", "name": name }]))
    }

    /// Keeps what each thread logs, apart from what the tests beside it do.
    struct Kept;

    std::thread_local! {
        static LINES: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
    }

    impl log::Log for Kept {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }

        fn log(&self, record: &log::Record) {
            let line = format!("{} {}", record.level(), record.args());
            LINES.with_borrow_mut(|lines| lines.push(line));
        }

        fn flush(&self) {}
    }

    /// What is logged while this is done.
    fn logged(work: impl FnOnce()) -> Vec<String> {
        // It can be set once, and stays until the end of all tests.
        let _ = log::set_logger(&Kept);
        log::set_max_level(log::LevelFilter::Trace);
        LINES.take();
        work();
        LINES.take()
    }

    /// Nobody can help with a project that does not open if the log says nothing. But what is in
    /// the project is the user's own.
    #[test]
    fn a_project_that_does_not_open_leaves_a_line_with_nothing_of_its_text() {
        let (_folder, current, _told) = start();
        let made = current.create("Film", Shape::Wide).unwrap();
        current.close().unwrap();
        let file = Path::new(&made.folder).join("motionwright.json");
        let text = fs::read_to_string(&file).unwrap();
        // What is wrong with it quotes this word.
        let damaged = text.replacen("\"graphics\"", "\"wedding\"", 1);
        assert_ne!(text, damaged);
        fs::write(&file, damaged).unwrap();

        let lines = logged(|| {
            let refused = current.open(Path::new(&made.folder)).unwrap_err();
            assert!(refused.contains("folder “Film” is damaged"), "{refused}");
        });
        assert_eq!(
            lines,
            ["ERROR motionwright.json: This file is damaged and cannot be opened."]
        );
    }

    // Windows does not let the folder of an open project be deleted.
    #[cfg(unix)]
    #[test]
    fn a_project_that_cannot_be_saved_leaves_a_line_with_the_code_of_the_fault() {
        let (_folder, current, _told) = start();
        current.create("Film", Shape::Wide).unwrap();
        let open = current.get().unwrap();
        fs::remove_dir_all(open.folder()).unwrap();
        open.apply(&rename("Wedding")).unwrap();
        let lines = logged(|| drop(current.close().unwrap_err()));
        assert!(!lines.is_empty());
        for line in lines {
            let end = "Not saved: motionwright.json. (NotFound, code 2)";
            assert!(line.ends_with(end), "{line}");
        }
    }

    #[test]
    fn a_new_project_has_the_shape_asked_for_and_is_open() {
        let (_folder, current, told) = start();
        assert_eq!(current.get().err().unwrap(), "No project is open.");
        let shapes = [
            (Shape::Wide, ("16x9", 1920, 1080)),
            (Shape::Tall, ("9x16", 1080, 1920)),
            (Shape::Square, ("1x1", 1080, 1080)),
        ];
        for (shape, (id, width, height)) in shapes {
            let state = current.create("Film", shape).unwrap();
            let id = id.to_owned();
            assert_eq!(state.project.sizes, [OutputSize { id, width, height }]);
            assert_eq!(state.project.name, "Film");
            assert_eq!(Path::new(&state.folder), current.get().unwrap().folder());
            assert_eq!(states(&told), [state]);
        }
    }

    #[test]
    fn the_revision_goes_up_with_every_change_and_the_window_hears_of_each() {
        let (_folder, current, told) = start();
        let mut answers = vec![current.create("Film", Shape::Wide).unwrap()];
        let open = current.get().unwrap();
        answers.push(open.apply(&rename("A")).unwrap());
        answers.push(open.undo().unwrap());
        answers.push(open.redo().unwrap());
        answers.push(current.create("Another", Shape::Wide).unwrap());
        let folder = PathBuf::from(&answers[0].folder);
        answers.push(current.open(&folder).unwrap());
        let revisions: Vec<_> = answers.iter().map(|state| state.revision).collect();
        assert_eq!(revisions, [1, 2, 3, 4, 5, 6]);
        assert_eq!(answers[1].undo.as_deref(), Some("Test"));
        assert_eq!(answers[2].redo.as_deref(), Some("Test"));
        assert_eq!(answers[5].project.name, "A");
        assert_eq!(states(&told), answers);
    }

    #[test]
    fn what_changes_nothing_gives_the_same_state_and_no_event() {
        let (_folder, current, told) = start();
        let state = current.create("Film", Shape::Wide).unwrap();
        assert_eq!(states(&told).len(), 1);
        let open = current.get().unwrap();
        assert_eq!(open.apply(&request(json!([]))).unwrap(), state);
        assert_eq!(open.undo().unwrap(), state);
        assert_eq!(open.redo().unwrap(), state);
        let gone = request(json!([
            { "type": "removeClip", "clipId": "00000000-0000-4000-8000-0000000000c1" }
        ]));
        assert_eq!(
            open.apply(&gone).unwrap_err(),
            "What you tried to change is no longer there."
        );
        assert_eq!(states(&told), []);
    }

    #[test]
    fn opening_another_project_saves_and_closes_the_first() {
        let (_folder, current, told) = start();
        current.create("First", Shape::Wide).unwrap();
        let first = current.get().unwrap();
        let closed = first.closed();
        first.apply(&rename("Changed")).unwrap();
        assert!(!closed.is_cancelled());

        let second = current.create("Second", Shape::Wide).unwrap();
        assert!(closed.is_cancelled());
        assert_eq!(states(&told).last(), Some(&second));
        let saved = fs::read_to_string(first.folder().join("motionwright.json")).unwrap();
        assert!(saved.contains("Changed"));
        // Work that was still going on for the first can no longer change anything.
        assert_eq!(
            first.apply(&rename("Late")).unwrap_err(),
            "The project has been closed."
        );
        assert_eq!(states(&told), []);
        assert_eq!(current.get().unwrap().document().project.name, "Second");
    }

    /// The change was in time, but its answer comes when the window shows another project.
    #[test]
    fn a_change_made_just_before_the_closing_is_no_error_and_not_told() {
        let (_folder, current, told) = start();
        current.create("First", Shape::Wide).unwrap();
        let first = current.get().unwrap();
        assert!(first.0.project.apply(&rename("In time")).unwrap());
        let second = current.create("Second", Shape::Wide).unwrap();
        states(&told);
        let answer = first.after(Ok(true)).unwrap();
        assert_eq!(answer.project.name, "In time");
        assert!(answer.revision < second.revision);
        assert_eq!(states(&told), []);
    }

    #[test]
    fn a_project_that_cannot_be_opened_leaves_the_first_open() {
        let (folder, current, told) = start();
        current.create("First", Shape::Wide).unwrap();
        states(&told);
        assert_eq!(
            current.open(folder.path()).unwrap_err(),
            "There is no project in this folder."
        );
        let first = current.get().unwrap();
        assert!(!first.closed().is_cancelled());
        first.apply(&rename("Still open")).unwrap();
    }

    // Windows does not let the folder of an open project be deleted.
    #[cfg(unix)]
    #[test]
    fn a_project_that_cannot_be_saved_is_not_closed() {
        let (_folder, current, told) = start();
        let other = current.create("Other", Shape::Wide).unwrap().folder;
        current.create("First", Shape::Wide).unwrap();
        let first = current.get().unwrap();
        fs::remove_dir_all(first.folder()).unwrap();
        first.apply(&rename("Changed")).unwrap();
        let reason = "The project could not be saved. The project's folder is not there any more. \
                      Not saved: motionwright.json.";
        assert_eq!(current.open(Path::new(&other)).unwrap_err(), reason);
        assert_eq!(current.close().unwrap_err(), reason);
        assert!(!first.closed().is_cancelled());
        assert_eq!(current.get().unwrap().document().project.name, "Changed");
        let mut status = next_status(&told);
        while status == SaveStatus::Saving || status == SaveStatus::Saved {
            status = next_status(&told);
        }
        assert_eq!(
            status,
            SaveStatus::Failed {
                reason: reason.into()
            }
        );
    }

    #[test]
    fn a_project_that_cannot_be_saved_can_be_closed_as_it_is() {
        let (_folder, current, told) = start();
        current.discard();
        current.create("Film", Shape::Wide).unwrap();
        let open = current.get().unwrap();
        // Nothing can be written over a folder.
        let file = open.folder().join("motionwright.json");
        let old = fs::read(&file).unwrap();
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        open.apply(&rename("Mine")).unwrap();
        current.close().unwrap_err();
        states(&told);

        current.discard();
        assert_eq!(current.get().err().unwrap(), "No project is open.");
        assert!(open.closed().is_cancelled());
        assert_eq!(
            open.apply(&rename("Late")).unwrap_err(),
            "The project has been closed."
        );
        assert_eq!(states(&told), []);
        // The work comes back with the project.
        fs::remove_dir(&file).unwrap();
        fs::write(&file, old).unwrap();
        // A save that was under way keeps the project until it has ended. On Windows it tries for a
        // few seconds.
        let limit = Instant::now() + Duration::from_secs(20);
        let again = loop {
            match current.open(open.folder()) {
                Err(_) if Instant::now() < limit => std::thread::sleep(Duration::from_millis(50)),
                opened => break opened.unwrap(),
            }
        };
        assert_eq!(again.project.name, "Mine");
    }

    #[test]
    fn opening_the_open_project_again_keeps_its_undo() {
        let (_folder, current, told) = start();
        current.create("Film", Shape::Wide).unwrap();
        let open = current.get().unwrap();
        let before = open.apply(&rename("A")).unwrap();
        states(&told);
        // The same folder by another path.
        let folder = open.folder().join("media").join("..");
        let again = current.open(&folder).unwrap();
        assert_eq!(again.revision, before.revision + 1);
        assert_eq!(again.undo.as_deref(), Some("Test"));
        assert_eq!(states(&told), [again]);
        assert!(!open.closed().is_cancelled());
    }

    #[test]
    fn closing_saves_and_leaves_no_project() {
        let (_folder, current, told) = start();
        current.close().unwrap();
        current.create("Film", Shape::Wide).unwrap();
        let open = current.get().unwrap();
        open.apply(&rename("A")).unwrap();
        current.close().unwrap();
        assert_eq!(current.get().err().unwrap(), "No project is open.");
        assert!(open.closed().is_cancelled());
        // Nobody is left waiting for a save to end.
        let statuses = told.try_iter().filter(|told| matches!(told, Told::Save(_)));
        assert_ne!(statuses.last(), Some(Told::Save(SaveStatus::Saving)));
        assert_eq!(current.open(open.folder()).unwrap().project.name, "A");
    }

    #[test]
    fn what_a_crash_left_is_there_and_the_window_hears_that_it_is_saved() {
        let (folder, current, _told) = start();
        current.create("Film", Shape::Wide).unwrap();
        let open = current.get().unwrap();
        let path = open.folder().to_owned();
        open.apply(&rename("A")).unwrap();
        // Everything goes away without being closed, as in a crash.
        drop((open, current));

        let (current, told) = start_in(folder.path());
        assert_eq!(current.open(&path).unwrap().project.name, "A");
        let mut status = next_status(&told);
        if status == SaveStatus::Saving {
            status = next_status(&told);
        }
        assert_eq!(status, SaveStatus::Saved);
    }

    #[test]
    fn recent_projects_are_listed_with_their_present_names() {
        let (_folder, current, _told) = start();
        let first = current.create("First", Shape::Wide).unwrap();
        current.get().unwrap().apply(&rename("Renamed")).unwrap();
        let second = current.create("Second", Shape::Wide).unwrap();
        current.close().unwrap();
        let recent = current.recent();
        let listed: Vec<_> = recent
            .iter()
            .map(|project| (project.name.as_str(), &project.folder, project.missing))
            .collect();
        assert_eq!(
            listed,
            [
                ("Second", &second.folder, false),
                ("Renamed", &first.folder, false),
            ]
        );
        assert!(recent[0].opened_at >= recent[1].opened_at);
        assert!(recent[1].opened_at > 1_700_000_000_000);

        fs::remove_dir_all(&second.folder).unwrap();
        current.open(Path::new(&first.folder)).unwrap();
        let recent = current.recent();
        assert_eq!(recent[0].folder, first.folder);
        assert!(!recent[0].missing);
        assert!(recent[1].missing);
    }

    /// Waits until `is_it` finds what it looks for in what the window hears.
    fn wait_for(told: &Receiver<Told>, is_it: impl Fn(&Told) -> bool) -> Told {
        loop {
            let told = told.recv_timeout(Duration::from_secs(20)).unwrap();
            if is_it(&told) {
                return told;
            }
        }
    }

    /// As when the files are on a network drive that answers slowly.
    #[test]
    fn an_edit_does_not_wait_while_another_looks_for_the_files() {
        let (_folder, mut current, told) = start();
        let (looks, looking) = channel();
        let (go_on, wait) = channel::<()>();
        let (looks, wait) = (Mutex::new(looks), Mutex::new(wait));
        current.look = Arc::new(move |snapshot| {
            if snapshot.document.project.name == "Slow" {
                lock(&looks).send(()).unwrap();
                // The test may be over before it lets this go on.
                let _ = lock(&wait).recv();
            }
            snapshot.problems()
        });
        current.create("Film", Shape::Wide).unwrap();
        states(&told);
        let open = current.get().unwrap();
        let slow = std::thread::spawn({
            let open = open.clone();
            move || open.apply(&rename("Slow")).unwrap()
        });
        looking.recv_timeout(Duration::from_secs(20)).unwrap();
        let (answer, answered) = channel();
        let quick = std::thread::spawn(move || {
            let state = open.apply(&rename("Quick")).unwrap();
            // The test may have given up waiting.
            let _ = answer.send(state);
        });
        let quick_state = answered.recv_timeout(Duration::from_secs(5));
        go_on.send(()).unwrap();
        let slow_state = slow.join().unwrap();
        quick.join().unwrap();
        let quick_state = quick_state.expect("the second edit waited for the first");
        assert_eq!(quick_state.project.name, "Quick");
        assert!(slow_state.revision < quick_state.revision);
        // The window never hears of an older state after a newer one.
        assert_eq!(states(&told), [quick_state]);
    }

    #[test]
    fn the_window_hears_what_a_save_found() {
        let (_folder, current, told) = start();
        current.create("Film", Shape::Wide).unwrap();
        let open = current.get().unwrap();
        let file = open.folder().join("motionwright.json");
        let theirs = fs::read_to_string(&file).unwrap().replace("Film", "Theirs");
        fs::write(&file, theirs).unwrap();
        let edited = open.apply(&rename("Mine")).unwrap();
        assert_eq!(edited.problems, []);
        // Without another edit.
        let is_news =
            |told: &Told| matches!(told, Told::Project(state) if state.revision > edited.revision);
        let Told::Project(state) = wait_for(&told, is_news) else {
            unreachable!()
        };
        assert_eq!(state.project.name, "Mine");
        assert_eq!(state.problems.len(), 1);
        assert!(
            state.problems[0]
                .message
                .starts_with("Another program changed")
        );
    }

    // Windows does not let the folder of an open project be deleted.
    #[cfg(unix)]
    #[test]
    fn a_new_project_is_not_made_while_the_first_cannot_be_closed() {
        let (_folder, current, _told) = start();
        current.create("First", Shape::Wide).unwrap();
        let first = current.get().unwrap();
        fs::remove_dir_all(first.folder()).unwrap();
        first.apply(&rename("Changed")).unwrap();
        current.create("Second", Shape::Wide).unwrap_err();
        assert_eq!(fs::read_dir(&current.projects).unwrap().count(), 0);
        assert!(!first.closed().is_cancelled());
        first.apply(&rename("Still open")).unwrap();
    }

    #[test]
    fn a_new_project_that_cannot_be_made_leaves_the_first_open() {
        let (folder, mut current, told) = start();
        let first = current.create("First", Shape::Wide).unwrap();
        // A file is where the folder for projects should be.
        current.projects = folder.path().join("file");
        fs::write(&current.projects, "mine").unwrap();
        states(&told);
        let refused = current.create("Second", Shape::Wide).unwrap_err();
        assert!(refused.starts_with("The project could not be made."));
        let open = current.get().unwrap();
        assert_eq!(Path::new(&first.folder), open.folder());
        open.apply(&rename("Still open")).unwrap();
        assert!(
            states(&told)
                .iter()
                .all(|state| state.folder == first.folder)
        );
    }

    #[test]
    fn a_graphic_is_added_with_its_clip_or_without_a_step() {
        let (_folder, current, told) = start();
        current.create("Film", Shape::Wide).unwrap();
        let open = current.get().unwrap();
        let track = open.document().project.tracks[3].id;
        let make = |id: &str| {
            let graphic = open.new_graphic("Title").unwrap();
            let json = json!({
                "formatVersion": 1, "id": id, "name": "Title",
                "engine": { "id": "hyperframes", "version": "0.1.0" },
                "length": 90, "settings": [], "values": {}, "editedByHand": [],
            });
            fs::write(graphic.folder().join("graphic.json"), json.to_string()).unwrap();
            graphic
        };
        let title = "00000000-0000-4000-8000-0000000000d1";
        let graphic = make(title);
        let folder = graphic.folder().to_owned();
        assert_eq!(folder, open.folder().join("graphics").join("Title"));
        let clip = request(json!([{
            "type": "addClip", "trackId": track,
            "clip": {
                "id": "00000000-0000-4000-8000-0000000000c1",
                "source": { "type": "graphic", "graphicId": title },
                "start": 0, "length": 90,
            },
        }]));
        let state = graphic.add(Some(&clip)).unwrap();
        assert_eq!(state.graphics.len(), 1);
        assert_eq!(state.project.tracks[3].clips.len(), 1);
        assert_eq!(state.undo.as_deref(), Some("Test"));
        let title = state.graphics[0].id;
        assert_eq!(open.graphic_folder(title), Some(folder.clone()));

        let copy = make("00000000-0000-4000-8000-0000000000d2");
        assert!(copy.folder().ends_with("Title 2"));
        let copied = copy.add(None).unwrap();
        assert_eq!(copied.graphics.len(), 2);
        assert_eq!(copied.revision, state.revision + 1);
        assert_eq!(states(&told).last(), Some(&copied));
        let undone = open.undo().unwrap();
        // The title is no longer listed, though its folder stays, and the copy is.
        assert_eq!((undone.graphics.len(), undone.undo), (1, None));
        assert_eq!(undone.graphics[0].id, copied.graphics[1].id);
        assert!(folder.exists());
        assert_eq!(open.redo().unwrap().graphics.len(), 2);

        // One that comes to nothing takes its folder with it, and no other.
        let folders = || {
            fs::read_dir(open.folder().join("graphics"))
                .unwrap()
                .count()
        };
        let given_up = make("00000000-0000-4000-8000-0000000000d3");
        assert_eq!(folders(), 3);
        drop(given_up);
        assert_eq!(folders(), 2);
        let twice = make("00000000-0000-4000-8000-0000000000d1").add(None);
        assert_eq!(
            twice.unwrap_err(),
            "This graphic is in the project already."
        );
        assert_eq!(folders(), 2);
        assert!(folder.join("graphic.json").exists());
        let unwritten = open.new_graphic("..").unwrap();
        assert!(unwritten.folder().ends_with("Graphic"));
        unwritten.add(None).unwrap_err();
        assert_eq!(folders(), 2);

        current.close().unwrap();
        assert_eq!(
            open.new_graphic("Late").err().unwrap(),
            "The project has been closed."
        );
    }
}
