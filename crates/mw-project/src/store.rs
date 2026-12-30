//! The open project: its folder, its undo steps, and how they get to the disk.
//!
//! Every change goes into the journal at once and into the project's own files about a second
//! later, on a thread of its own, so that a slow disk does not hold up the editing.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

use crate::disk::{Disk, RealDisk, disk_fault, is_there, patiently, replace_file, sentence};
use crate::journal::{ChangedFile, Entry, Journal, fingerprint};
use crate::lock::FileLock;
use crate::problems::{Unusable, find_problems};
use crate::recovery::{
    HISTORY_FOLDER, PROJECT_FILE, Recovered, Texts, graphic_file, graphic_folder, keep_copy,
    may_hold_project, recover,
};
use crate::validate::is_safe_path;
use crate::{
    ClipSource, Document, EditError, EditRequest, FORMAT_VERSION, FrameRate, Graphic, GraphicId,
    History, LoadError, OutputSize, Problem, Project, ProjectId, Track, TrackId, TrackKind,
    is_same_file, parse_graphic, parse_project, safe_name,
};

const LOCK: &str = ".motionwright/open.lock";

/// How long a change waits for others to be saved with it. With the time a save takes, a
/// change is on the disk within 2 seconds.
const SAVE_AFTER: Duration = Duration::from_secs(1);
/// How long after a failed save the next one is tried.
const TRY_AGAIN_AFTER: Duration = Duration::from_secs(2);

/// Why a project could not be made or opened. The text is shown to the user.
#[derive(Debug, thiserror::Error)]
pub enum OpenError {
    #[error("There is no project in this folder.")]
    NoProject,
    #[error("This project is already open in another window.")]
    AlreadyOpen,
    /// `name` is that of the project's folder. What the project is called stands in the file.
    #[error("{}", cannot_load(.name, .error))]
    Load {
        name: String,
        #[source]
        error: LoadError,
    },
    #[error("The project could not be opened. {}", sentence(.0))]
    Disk(#[from] io::Error),
    #[error("The project could not be made. {}", sentence(.0))]
    NotMade(#[source] io::Error),
}

impl OpenError {
    pub(crate) fn load(folder: &Path, error: LoadError) -> Self {
        let name = folder.file_name().unwrap_or_default();
        let name = name.to_string_lossy().into_owned();
        Self::Load { name, error }
    }

    /// Our own words and numbers, and the names of files: nothing that is in them.
    pub fn for_log(&self) -> String {
        match self {
            Self::Load { error, .. } => format!("{PROJECT_FILE}: {error}"),
            Self::Disk(error) | Self::NotMade(error) => format!("{self} ({})", disk_fault(error)),
            _ => self.to_string(),
        }
    }
}

fn cannot_load(name: &str, error: &LoadError) -> String {
    let trouble = match error {
        LoadError::TooNew { .. } => return error.to_string(),
        LoadError::Damaged { .. } => "is damaged",
        LoadError::Invalid { .. } => "has mistakes in it",
    };
    format!(
        "The project in the folder “{name}” {trouble} and cannot be opened. If you have a copy of \
         that folder, open the copy. If not, keep the folder, and send us the file {PROJECT_FILE} \
         in it."
    )
}

/// Why the project could not be saved. The text is shown to the user.
#[derive(Debug, Clone, thiserror::Error)]
#[error("The project could not be saved. {} Not saved: {}.", sentence(.error), name_files(.files))]
pub struct SaveError {
    #[source]
    error: Arc<io::Error>,
    /// The files that could not be written, by the path from the project's folder. `error` is
    /// about the first.
    files: Vec<String>,
}

impl SaveError {
    /// Our own words and numbers, and the names of files: nothing that is in them.
    pub fn for_log(&self) -> String {
        format!("{self} ({})", disk_fault(&self.error))
    }
}

fn name_files(files: &[String]) -> String {
    match files {
        [first, _, ..] => format!("{first} and {} more", files.len() - 1),
        _ => files.concat(),
    }
}

/// Why a graphic's folder could not be added. The text is shown to the user.
#[derive(Debug, thiserror::Error)]
pub enum AddGraphicError {
    /// The folder is not one in `graphics/`, or has no file `graphic.json` that can be read.
    #[error("The graphic could not be read.")]
    Unreadable(#[source] io::Error),
    #[error("The graphic could not be read.")]
    Load(#[from] LoadError),
    /// The folder may well be the one that the project uses, so it is not to be deleted.
    #[error("This graphic is in the project already.")]
    AlreadyThere,
    #[error(transparent)]
    Edit(#[from] EditError),
}

impl AddGraphicError {
    /// Our own words and numbers only: nothing out of the graphic.
    pub fn for_log(&self) -> String {
        match self {
            Self::Unreadable(error) => format!("{self} ({})", disk_fault(error)),
            Self::Load(error) => format!("graphic.json: {error}"),
            Self::AlreadyThere => self.to_string(),
            Self::Edit(_) => "The project refused the graphic.".into(),
        }
    }
}

/// Whether the project's files are up to date.
#[derive(Debug, Clone)]
pub enum SaveStatus {
    Saved,
    Saving,
    /// The project goes on trying.
    Failed(SaveError),
}

/// The open project at one moment.
#[derive(Debug, Clone)]
pub struct View {
    pub document: Arc<Document>,
    /// What was put right in the project's folder, and what the project rules find.
    pub problems: Vec<Problem>,
    /// The label of the step that undo would take back.
    pub undo: Option<String>,
    /// The label of the step that redo would do again.
    pub redo: Option<String>,
}

/// The open project at one moment, before the disk has been looked at.
#[derive(Debug, Clone)]
pub struct Snapshot {
    pub document: Arc<Document>,
    pub undo: Option<String>,
    pub redo: Option<String>,
    root: PathBuf,
    folders: BTreeMap<GraphicId, String>,
    unusable: Vec<Unusable>,
    copied: BTreeSet<GraphicId>,
    notices: Vec<Problem>,
}

impl Snapshot {
    /// Looks for every file on the disk, so it can take a moment.
    pub fn problems(&self) -> Vec<Problem> {
        let found = find_problems(&self.document, &self.root, &self.folders, &self.unusable);
        self.notices.iter().cloned().chain(found).collect()
    }

    /// The graphics that a clip or a transition uses, and those that were added without an undo
    /// step since the project was opened. The folders of all others are kept, but a graphic
    /// that was undone or no longer used does not come back by itself.
    pub fn graphics(&self) -> impl Iterator<Item = &Graphic> {
        let tracks = self.document.project.tracks.iter();
        let mut listed = self.copied.clone();
        for clip in tracks.flat_map(|track| &track.clips) {
            if let ClipSource::Graphic { graphic_id } = clip.source {
                listed.insert(graphic_id);
            }
            listed.extend(clip.transition_in.map(|transition| transition.matte));
        }
        let graphics = self.document.graphics.values();
        graphics.filter(move |graphic| listed.contains(&graphic.id))
    }
}

/// A project that this app has open. No other can open it until it is closed.
///
/// Dropping it without `close` stops the saving. What is not saved then is in the journal, as
/// after a crash, and comes back the next time the project is opened.
pub struct OpenProject {
    shared: Arc<Shared>,
    saver: Option<JoinHandle<()>>,
}

struct Shared {
    folder: PathBuf,
    disk: Arc<dyn Disk>,
    on_save: Box<dyn Fn(SaveStatus) + Send + Sync>,
    on_problems: OnceLock<Box<dyn Fn() + Send + Sync>>,
    state: Mutex<State>,
    /// Told when there is something to save, and when the project closes.
    wake: Condvar,
    /// Held during a save, so that there is one at a time. It has what was last told about it.
    saving: Mutex<SaveStatus>,
}

struct State {
    history: History,
    /// The name of each graphic's folder in `graphics/`, also of those that were undone.
    folders: BTreeMap<GraphicId, String>,
    unusable: Vec<Unusable>,
    /// The graphics that were added without an undo step.
    copied: BTreeSet<GraphicId>,
    /// What the user has to know about the project's files.
    notices: Vec<Problem>,
    /// Whether there is a notice that `on_problems` has not been told of.
    has_news: bool,
    /// What the files hold. A graphic that was undone stays in it, as its file stays.
    saved: Files,
    /// The fingerprint of each file as this app last read or wrote it, by its path from the
    /// folder.
    fingerprints: BTreeMap<String, String>,
    /// What the files and the journal hold together.
    recorded: Files,
    /// When the oldest change was made that is not saved, or being saved, yet.
    unsaved_since: Option<Instant>,
    /// What an open project holds on to. `None` once it is closed.
    held: Option<Held>,
}

struct Held {
    journal: Journal,
    /// A save that is under way when the project closes keeps it until it has ended.
    lock: Arc<FileLock>,
}

/// What is written of a document. A file that was lost is not in it.
#[derive(Clone)]
struct Files {
    project: Option<Project>,
    graphics: BTreeMap<GraphicId, Graphic>,
}

impl From<&Document> for Files {
    fn from(document: &Document) -> Self {
        Self {
            project: Some(document.project.clone()),
            graphics: document.graphics.clone(),
        }
    }
}

impl OpenProject {
    /// Makes a project in a new folder inside `parent`, and opens it. The folder is called as
    /// the project is, as near as Windows allows, with a number if that name is taken.
    ///
    /// `on_save` hears how the saving goes. It is called while a save is under way, so it may
    /// not close this project.
    pub fn create(
        parent: &Path,
        name: &str,
        size: OutputSize,
        on_save: impl Fn(SaveStatus) + Send + Sync + 'static,
    ) -> Result<Self, OpenError> {
        let name = match name.trim() {
            "" => "Untitled",
            name => name,
        };
        let project = new_project(name, size);
        let folder_name = safe_name(name).unwrap_or("Untitled".into());
        let folder = fs::create_dir_all(parent)
            .and_then(|()| make_free_folder(parent, &folder_name))
            .map_err(OpenError::NotMade)?;
        let filled = ["media", "graphics", ".motionwright/cache", HISTORY_FOLDER]
            .iter()
            .try_for_each(|inside| fs::create_dir_all(folder.join(inside)))
            .and_then(|()| replace_file(&RealDisk, &folder.join(PROJECT_FILE), &text_of(&project)));
        let opened = match filled {
            Ok(()) => Self::open(&folder, on_save),
            Err(error) => Err(OpenError::NotMade(error)),
        };
        if opened.is_err() {
            // It was made a moment ago, so there is nothing of the user's in it.
            let _ = fs::remove_dir_all(&folder);
        }
        opened
    }

    /// Opens the project in a folder, with the changes that a crash kept from being saved.
    /// `on_save` is as for `create`.
    pub fn open(
        folder: &Path,
        on_save: impl Fn(SaveStatus) + Send + Sync + 'static,
    ) -> Result<Self, OpenError> {
        Self::open_on(Arc::new(RealDisk), folder, on_save)
    }

    /// `open` with another way to change files, for tests.
    #[doc(hidden)]
    pub fn open_on(
        disk: Arc<dyn Disk>,
        folder: &Path,
        on_save: impl Fn(SaveStatus) + Send + Sync + 'static,
    ) -> Result<Self, OpenError> {
        let folder = std::path::absolute(folder)?;
        if !may_hold_project(&folder) {
            return Err(OpenError::NoProject);
        }
        fs::create_dir_all(folder.join(HISTORY_FOLDER))?;
        if !is_there(&folder, HISTORY_FOLDER) {
            // A link, which could lead out of the project.
            return Err(io::Error::from(io::ErrorKind::PermissionDenied).into());
        }
        let lock = FileLock::take(&folder.join(LOCK))?;
        let lock = Arc::new(lock.ok_or(OpenError::AlreadyOpen)?);

        let Recovered {
            on_disk,
            fingerprints,
            texts,
            journal,
            notices,
        } = recover(&*disk, &folder)?;
        let (document, folders, unusable) =
            read_document(&texts).map_err(|error| OpenError::load(&folder, error))?;
        let mut state = State {
            saved: read_saved(&on_disk, &folders),
            recorded: Files::from(&document),
            history: History::new(document),
            folders,
            unusable,
            copied: BTreeSet::new(),
            notices,
            has_news: false,
            fingerprints,
            unsaved_since: None,
            held: Some(Held { journal, lock }),
        };
        if !state.unsaved().is_empty() {
            state.unsaved_since = Some(Instant::now());
        }

        let shared = Arc::new(Shared {
            folder,
            disk,
            on_save: Box::new(on_save),
            on_problems: OnceLock::new(),
            state: Mutex::new(state),
            wake: Condvar::new(),
            saving: Mutex::new(SaveStatus::Saved),
        });
        let saver = shared.clone();
        let saver = std::thread::Builder::new()
            .name("save project".into())
            .spawn(move || saver.save_when_needed())?;
        Ok(Self {
            shared,
            saver: Some(saver),
        })
    }

    /// The full path of the project's folder.
    pub fn folder(&self) -> &Path {
        &self.shared.folder
    }

    pub fn document(&self) -> Arc<Document> {
        self.shared.state().history.present().clone()
    }

    /// The full path of a graphic's folder. It is known also while the graphic is undone.
    pub fn graphic_folder(&self, id: GraphicId) -> Option<PathBuf> {
        let state = self.shared.state();
        let name = state.folders.get(&id)?;
        Some(self.shared.folder.join("graphics").join(name))
    }

    /// Never waits for the disk.
    pub fn snapshot(&self) -> Snapshot {
        let state = self.shared.state();
        Snapshot {
            document: state.history.present().clone(),
            undo: state.history.undo_label().map(String::from),
            redo: state.history.redo_label().map(String::from),
            root: self.shared.folder.clone(),
            folders: state.folders.clone(),
            unusable: state.unusable.clone(),
            copied: state.copied.clone(),
            notices: state.notices.clone(),
        }
    }

    /// Looks for problems on the disk too, so it can take a moment.
    pub fn view(&self) -> View {
        let snapshot = self.snapshot();
        View {
            problems: snapshot.problems(),
            document: snapshot.document,
            undo: snapshot.undo,
            redo: snapshot.redo,
        }
    }

    /// `tell` is called when a save finds something that the user has to know, which is then
    /// among the problems. It may ask this project for them. Only the first `tell` counts.
    pub fn when_problems_change(&self, tell: impl Fn() + Send + Sync + 'static) {
        let _ = self.shared.on_problems.set(Box::new(tell));
    }

    /// Makes all the edits as one undo step, or none of them. The answer says whether anything
    /// changed: a request without edits changes nothing.
    pub fn apply(&self, request: &EditRequest) -> Result<bool, EditError> {
        self.shared.change(|state| state.history.apply(request))
    }

    /// Takes back the last step. The answer says whether there was one.
    pub fn undo(&self) -> Result<bool, EditError> {
        self.shared.change(|state| Ok(state.history.undo()))
    }

    /// Does the last undone step again. The answer says whether there was one.
    pub fn redo(&self) -> Result<bool, EditError> {
        self.shared.change(|state| Ok(state.history.redo()))
    }

    /// Makes an empty folder in `graphics/` for a new graphic. It is called as the graphic is,
    /// as near as Windows allows, with a number if that name is taken. The answer is its full
    /// path.
    pub fn new_graphic_folder(&self, name: &str) -> io::Result<PathBuf> {
        let graphics = self.shared.folder.join("graphics");
        fs::create_dir_all(&graphics)?;
        if !is_there(&self.shared.folder, "graphics") {
            // A link, which could lead out of the project.
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        make_free_folder(&graphics, &safe_name(name).unwrap_or("Graphic".into()))
    }

    /// Whether the project was closed. Then every change is refused.
    pub fn is_closed(&self) -> bool {
        self.shared.state().held.is_none()
    }

    /// Adds the graphic in the folder of this name in `graphics/`, whose `graphic.json` is
    /// written already.
    ///
    /// With a request, adding the graphic and making the edits are one undo step, so the edits
    /// can name it. Without one it is no undo step, and no undo takes the graphic away.
    /// If it is refused, nothing has changed. The folder is then the caller's to delete, but not
    /// after `AlreadyThere`: it may be the very folder that the project uses.
    pub fn add_graphic_folder(
        &self,
        name: &str,
        request: Option<&EditRequest>,
    ) -> Result<GraphicId, AddGraphicError> {
        let file = graphic_file(name);
        if name.contains('/') || !is_safe_path(name) || !is_there(&self.shared.folder, &file) {
            let error = io::Error::from(io::ErrorKind::NotFound);
            return Err(AddGraphicError::Unreadable(error));
        }
        let text =
            read_text(&self.shared.folder.join(&file)).map_err(AddGraphicError::Unreadable)?;
        let text = text?;
        let graphic = parse_graphic(&text)?;
        let id = graphic.id;
        self.shared.change(|state| {
            if state.folders.contains_key(&id) {
                return Err(AddGraphicError::AlreadyThere);
            }
            match request {
                Some(request) => state.history.add_graphic_with(graphic.clone(), request)?,
                None => {
                    state.history.add_graphic(graphic.clone());
                    state.copied.insert(id);
                }
            }
            state.folders.insert(id, name.to_owned());
            state.fingerprints.insert(file, fingerprint(&text));
            state.saved.graphics.insert(id, graphic.clone());
            state.recorded.graphics.insert(id, graphic);
            Ok(true)
        })?;
        Ok(id)
    }

    /// Saves what is not saved yet and closes the project. Every later change is refused. If
    /// the save fails, the project stays open.
    pub fn close(&self) -> Result<(), SaveError> {
        let shared = &self.shared;
        let mut told = shared.saving();
        let closed = loop {
            if let Err(error) = shared.save(&mut told) {
                break Err(error);
            }
            // While `saving` is held, nobody else takes a change away to save it. So either all
            // is saved, or another change came in and is still waiting here.
            let mut state = shared.state();
            if state.held.is_none() || state.unsaved_since.is_none() {
                state.held = None;
                shared.wake.notify_all();
                break Ok(());
            }
        };
        drop(told);
        shared.tell_problems();
        closed
    }

    /// Closes the project as it is, for when it cannot be saved. Every later change is refused.
    /// What is not saved stays in the journal, as after a crash, and comes back when the project
    /// is opened again. This waits for nothing, also not for a save that is under way.
    pub fn close_without_saving(&self) {
        self.shared.state().held = None;
        self.shared.wake.notify_all();
    }
}

impl Drop for OpenProject {
    fn drop(&mut self) {
        self.shared.state().held = None;
        self.shared.wake.notify_all();
        // `on_problems` may have held on to the project longer than anyone else. Then this is the
        // saver itself, which cannot wait for its own end.
        if let Some(saver) = self.saver.take()
            && saver.thread().id() != std::thread::current().id()
        {
            // It fails only if the thread panicked, which has been reported.
            let _ = saver.join();
        }
    }
}

/// A file that a save has to write.
enum Unsaved {
    Graphic(Graphic),
    Project(Project),
}

impl Unsaved {
    fn file(&self, state: &State) -> String {
        match self {
            Self::Project(_) => PROJECT_FILE.to_owned(),
            Self::Graphic(graphic) => graphic_file(&state.folders[&graphic.id]),
        }
    }

    fn text(&self) -> String {
        match self {
            Self::Project(project) => text_of(project),
            Self::Graphic(graphic) => text_of(graphic),
        }
    }
}

impl Shared {
    /// A panic elsewhere must not keep the user's work from being saved.
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn saving(&self) -> MutexGuard<'_, SaveStatus> {
        self.saving.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Makes a change, writes it in the journal and has it saved. `change` says whether it
    /// changed anything.
    fn change<E: From<EditError>>(
        &self,
        change: impl FnOnce(&mut State) -> Result<bool, E>,
    ) -> Result<bool, E> {
        let mut state = self.state();
        if state.held.is_none() {
            return Err(EditError::Closed.into());
        }
        let changed = change(&mut state)?;
        if changed {
            state.record(&*self.disk);
            state.unsaved_since.get_or_insert_with(Instant::now);
            self.wake.notify_all();
        }
        Ok(changed)
    }

    /// Saves the project a moment after each change, until it is closed.
    fn save_when_needed(&self) {
        let mut state = self.state();
        while state.held.is_some() {
            let Some(since) = state.unsaved_since else {
                state = self
                    .wake
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner);
                continue;
            };
            drop(state);
            self.say_saving();
            state = self.wait_until(since + SAVE_AFTER);
            if state.held.is_none() {
                break;
            }
            drop(state);
            let saved = self.save(&mut self.saving());
            self.tell_problems();
            state = match saved {
                Ok(()) => self.state(),
                Err(_) => self.wait_until(Instant::now() + TRY_AGAIN_AFTER),
            };
        }
    }

    /// Waits until then, or until the project is closed.
    fn wait_until(&self, then: Instant) -> MutexGuard<'_, State> {
        let mut state = self.state();
        while state.held.is_some() {
            let left = then.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            let woken = self.wake.wait_timeout(state, left);
            state = woken.unwrap_or_else(PoisonError::into_inner).0;
        }
        state
    }

    /// Says that there is something to save. While saves fail, that stays the last word until
    /// one succeeds.
    fn say_saving(&self) {
        let mut told = self.saving();
        if matches!(*told, SaveStatus::Saved) && self.state().unsaved_since.is_some() {
            self.say(&mut told, SaveStatus::Saving);
        }
    }

    fn say(&self, told: &mut SaveStatus, status: SaveStatus) {
        *told = status.clone();
        (self.on_save)(status);
    }

    /// Says that there is more among the problems, if there is.
    fn tell_problems(&self) {
        let is_new = std::mem::take(&mut self.state().has_news);
        if let (true, Some(tell)) = (is_new, self.on_problems.get()) {
            tell();
        }
    }

    /// Writes the files that differ from what the disk holds. `told` comes from `saving`, so
    /// that there is one save at a time.
    fn save(&self, told: &mut SaveStatus) -> Result<(), SaveError> {
        let mut state = self.state();
        let Some(held) = &state.held else {
            return Ok(());
        };
        let _lock = held.lock.clone();
        let since = state.unsaved_since.take();
        let unsaved = state.unsaved();
        drop(state);

        // Edits go on while the files are written. One that cannot be written keeps no other
        // from being saved.
        let mut failed: Option<SaveError> = None;
        for unsaved in unsaved {
            let state = self.state();
            if state.held.is_none() {
                // Closed without saving. What is not written is in the journal.
                return Ok(());
            }
            let file = unsaved.file(&state);
            drop(state);
            if let Err(error) = self.save_file(&file, unsaved) {
                let error = Arc::new(error);
                let files = Vec::new();
                let failed = failed.get_or_insert(SaveError { error, files });
                failed.files.push(file);
            }
        }

        let mut state = self.state();
        if state.held.is_none() {
            return Ok(());
        }
        if let Some(error) = failed {
            state.unsaved_since = since.or_else(|| Some(Instant::now()));
            drop(state);
            // A save that `close` asked for may have left the saver nothing to wait for.
            self.wake.notify_all();
            let sentence = error.to_string();
            // Once is enough while the reason stays the same.
            if !matches!(told, SaveStatus::Failed(last) if last.to_string() == sentence) {
                self.say(told, SaveStatus::Failed(error.clone()));
            }
            return Err(error);
        }
        // With a newer change, the journal is still needed. It may keep what is saved now,
        // because reading that again changes nothing.
        if state.unsaved_since.is_none() {
            state.recorded = state.saved.clone();
            let journal = state.held.as_mut().map(|held| &mut held.journal);
            let emptied = journal.map(|journal| journal.clear(&*self.disk));
            drop(state);
            // If this fails, the journal holds nothing newer than the files, and it is emptied
            // after the next save.
            if let Some(Ok(Some(journal))) = emptied {
                let _ = self.disk.flush(&journal);
            }
            if !matches!(told, SaveStatus::Saved) {
                self.say(told, SaveStatus::Saved);
            }
        }
        Ok(())
    }

    fn save_file(&self, file: &str, unsaved: Unsaved) -> io::Result<()> {
        let text = unsaved.text();
        self.keep_foreign(file, &text)?;
        replace_file(&*self.disk, &self.folder.join(file), &text)?;
        let mut state = self.state();
        state
            .fingerprints
            .insert(file.to_owned(), fingerprint(&text));
        match unsaved {
            Unsaved::Project(project) => state.saved.project = Some(project),
            Unsaved::Graphic(graphic) => {
                state.saved.graphics.insert(graphic.id, graphic);
            }
        }
        Ok(())
    }

    /// If another program has changed the file, keeps a copy of it before it is replaced.
    fn keep_foreign(&self, file: &str, text: &str) -> io::Result<()> {
        if !is_there(&self.folder, file) {
            return Ok(());
        }
        let bytes = patiently(|| fs::read(self.folder.join(file)))?;
        let found = fingerprint(&bytes);
        if bytes == text.as_bytes() || self.state().fingerprints.get(file) == Some(&found) {
            return Ok(());
        }
        let kept = keep_copy(&*self.disk, &self.folder, file, &bytes)?;
        let mut state = self.state();
        state.notices.push(Problem {
            path: file.to_owned(),
            message: format!(
                "Another program changed {file} while the project was open. Your version \
                 stays, and the other one was kept as {kept}."
            ),
        });
        state.has_news = true;
        // It is kept now, so the next try needs no other copy if this one fails.
        state.fingerprints.insert(file.to_owned(), found);
        Ok(())
    }
}

impl State {
    /// The files that a save has to write. The project comes last, because it names the
    /// graphics.
    fn unsaved(&self) -> Vec<Unsaved> {
        let present = self.history.present();
        let graphics = changed_graphics(&self.saved, present).cloned();
        let mut unsaved: Vec<_> = graphics.map(Unsaved::Graphic).collect();
        if self.saved.project.as_ref() != Some(&present.project) {
            unsaved.push(Unsaved::Project(present.project.clone()));
        }
        unsaved
    }

    /// Writes what changed since the last line in the journal.
    fn record(&mut self, disk: &dyn Disk) {
        let present = self.history.present().clone();
        let mut files = Vec::new();
        let mut add = |file: String, text: String, content| {
            files.push(ChangedFile {
                was: self.fingerprints.get(&file).cloned().unwrap_or_default(),
                is: fingerprint(&text),
                file,
                content,
            });
        };
        for graphic in changed_graphics(&self.recorded, &present) {
            let file = graphic_file(&self.folders[&graphic.id]);
            add(file, text_of(graphic), content_of(graphic));
        }
        if self.recorded.project.as_ref() != Some(&present.project) {
            let (text, content) = (text_of(&present.project), content_of(&present.project));
            add(PROJECT_FILE.to_owned(), text, content);
        }
        if files.is_empty() {
            return;
        }
        let Some(held) = &mut self.held else { return };
        // If it fails, as on a full disk, the save that follows says so, and the next line
        // also holds what is missing here.
        if held.journal.add(disk, &Entry { files }).is_ok() {
            self.recorded.project = Some(present.project.clone());
            let graphics = present.graphics.clone();
            self.recorded.graphics.extend(graphics);
        }
    }
}

/// The graphics of `to` that are different in `from`, or not there.
fn changed_graphics<'a>(from: &'a Files, to: &'a Document) -> impl Iterator<Item = &'a Graphic> {
    let graphics = to.graphics.values();
    graphics.filter(|graphic| from.graphics.get(&graphic.id) != Some(graphic))
}

/// A file of the project as it is written.
fn text_of(file: &impl Serialize) -> String {
    let mut text = serde_json::to_string_pretty(file).expect("a project can be written as JSON");
    text.push('\n');
    text
}

fn content_of(file: &impl Serialize) -> Value {
    serde_json::to_value(file).expect("a project can be written as JSON")
}

/// The text of a file, or that it is not text.
fn read_text(path: &Path) -> io::Result<Result<String, LoadError>> {
    let bytes = patiently(|| fs::read(path))?;
    Ok(
        String::from_utf8(bytes).map_err(|error| LoadError::Damaged {
            detail: error.to_string(),
        }),
    )
}

pub(crate) type Read = (Document, BTreeMap<GraphicId, String>, Vec<Unusable>);

/// The document in the texts of the files, the name of each graphic's folder, and the graphics
/// that cannot be used.
pub(crate) fn read_document(texts: &Texts) -> Result<Read, LoadError> {
    let project = parse_project(texts.get(PROJECT_FILE).map_or("", String::as_str))?;
    let mut graphics = BTreeMap::new();
    let mut folders: BTreeMap<GraphicId, String> = BTreeMap::new();
    let mut unusable = Vec::new();
    // In the order of their names, so that of two with one id the first is used.
    for (file, text) in texts {
        let Some(folder) = graphic_folder(file) else {
            continue;
        };
        let folder = folder.to_owned();
        match parse_graphic(text) {
            Ok(graphic) => {
                if let Some(first) = folders.get(&graphic.id) {
                    let message =
                        format!("This graphic has the same id as {first}, which is used instead.");
                    let id = Some(graphic.id);
                    unusable.push(Unusable {
                        folder,
                        id,
                        message,
                    });
                } else {
                    folders.insert(graphic.id, folder);
                    graphics.insert(graphic.id, graphic);
                }
            }
            Err(error) => unusable.push(Unusable {
                folder,
                id: id_in(text),
                message: match error {
                    LoadError::TooNew { .. } => {
                        "This graphic was made with a newer MotionWright. Update the app to use it."
                    }
                    LoadError::Damaged { .. } | LoadError::Invalid { .. } => {
                        "This graphic is damaged and cannot be used."
                    }
                }
                .into(),
            }),
        }
    }
    Ok((Document { project, graphics }, folders, unusable))
}

/// What the files on the disk hold of the graphics in these folders, and of the project.
fn read_saved(on_disk: &Texts, folders: &BTreeMap<GraphicId, String>) -> Files {
    let project = on_disk.get(PROJECT_FILE);
    let graphics = folders.iter().filter_map(|(id, folder)| {
        let graphic = parse_graphic(on_disk.get(&graphic_file(folder))?).ok()?;
        (graphic.id == *id).then_some((*id, graphic))
    });
    Files {
        project: project.and_then(|text| parse_project(text).ok()),
        graphics: graphics.collect(),
    }
}

/// The id in a `graphic.json` that cannot be used, so that its clips can say why.
fn id_in(text: &str) -> Option<GraphicId> {
    let graphic: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    let id = Uuid::parse_str(graphic.get("id")?.as_str()?).ok()?;
    Some(GraphicId(id))
}

fn new_project(name: &str, size: OutputSize) -> Project {
    let tracks = [
        (TrackKind::Sound, "Music"),
        (TrackKind::Sound, "Voice"),
        (TrackKind::Footage, "Footage"),
        (TrackKind::Graphics, "Graphics"),
    ];
    let tracks = tracks.map(|(kind, name)| Track {
        id: TrackId(Uuid::new_v4()),
        kind,
        name: name.into(),
        muted: false,
        hidden: false,
        clips: Vec::new(),
    });
    Project {
        format_version: FORMAT_VERSION,
        id: ProjectId(Uuid::new_v4()),
        name: name.into(),
        frame_rate: FrameRate::default(),
        sizes: vec![size],
        tracks: tracks.into(),
        media: Vec::new(),
    }
}

/// Makes a folder of this name in `parent`, or with the first number from 2 up that is free.
fn make_free_folder(parent: &Path, name: &str) -> io::Result<PathBuf> {
    let taken = fs::read_dir(parent)?
        .map(|entry| Ok(entry?.file_name().to_string_lossy().into_owned()))
        .collect::<io::Result<Vec<_>>>()?;
    let numbered = (2..).map(|number| format!("{name} {number}"));
    for name in std::iter::once(name.to_owned()).chain(numbered) {
        if taken.iter().any(|taken| is_same_file(taken, &name)) {
            continue;
        }
        let folder = parent.join(name);
        // Another program may have made it just now.
        match fs::create_dir(&folder) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            made => return made.map(|()| folder),
        }
    }
    unreachable!("numbers do not run out")
}
