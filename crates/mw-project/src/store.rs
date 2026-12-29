//! The open project: its folder, its undo steps, and how they get to the disk.
//!
//! Every change goes into the journal at once and into the project's own files about a second
//! later, on a thread of its own, so that a slow disk does not hold up the editing.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

use crate::disk::{Disk, RealDisk, is_there, patiently, replace_file, sentence};
use crate::journal::{ChangedFile, Entry, Journal, Recovered, fingerprint};
use crate::lock::ProjectLock;
use crate::problems::{Unusable, find_problems};
use crate::validate::is_safe_path;
use crate::{
    Document, EditError, EditRequest, FORMAT_VERSION, FrameRate, Graphic, GraphicId, History,
    LoadError, OutputSize, Problem, Project, ProjectId, Track, TrackId, TrackKind, parse_graphic,
    parse_project, safe_name,
};

const PROJECT_FILE: &str = "motionwright.json";
const OWN_FOLDER: &str = ".motionwright";
const HISTORY_FOLDER: &str = ".motionwright/history";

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
    #[error(transparent)]
    Load(#[from] LoadError),
    #[error("The project could not be opened. {}", sentence(.0))]
    Disk(#[from] io::Error),
    #[error("The project could not be made. {}", sentence(.0))]
    NotMade(#[source] io::Error),
}

/// Why the project could not be saved. The text is shown to the user.
#[derive(Debug, Clone, thiserror::Error)]
#[error("The project could not be saved. {}", sentence(.0))]
pub struct SaveError(#[source] Arc<io::Error>);

/// Why a graphic's folder could not be added. The text is shown to the user.
#[derive(Debug, thiserror::Error)]
pub enum AddGraphicError {
    /// The folder is not one in `graphics/`, or has no file `graphic.json` that can be read.
    #[error("The graphic could not be read.")]
    Unreadable(#[source] io::Error),
    #[error("The graphic could not be read.")]
    Load(#[from] LoadError),
    #[error("This graphic is in the project already.")]
    AlreadyThere,
    #[error(transparent)]
    Edit(#[from] EditError),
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
    /// What the project rules find.
    pub problems: Vec<Problem>,
    /// The label of the step that undo would take back.
    pub undo: Option<String>,
    /// The label of the step that redo would do again.
    pub redo: Option<String>,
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
    /// What the files hold. A graphic that was undone stays in it, as its file stays.
    saved: Document,
    /// The fingerprint of each file, by its path from the folder.
    fingerprints: BTreeMap<String, String>,
    /// What the files and the journal hold together.
    recorded: Document,
    /// When the oldest change was made that is not saved, or being saved, yet.
    unsaved_since: Option<Instant>,
    /// What an open project holds on to. `None` once it is closed.
    held: Option<Held>,
}

struct Held {
    journal: Journal,
    _lock: ProjectLock,
}

impl OpenProject {
    /// Makes a project in a new folder inside `parent`, and opens it. The folder is called as
    /// the project is, as near as Windows allows, with a number if that name is taken.
    ///
    /// `on_save` hears how the saving goes. It is called while a save is under way, so it may
    /// not call this project.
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
        if let Err(error) = filled {
            // It was made a moment ago, so there is nothing of the user's in it.
            let _ = fs::remove_dir_all(&folder);
            return Err(OpenError::NotMade(error));
        }
        Self::open(&folder, on_save)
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
        if !is_there(&folder, PROJECT_FILE) {
            return Err(OpenError::NoProject);
        }
        fs::create_dir_all(folder.join(HISTORY_FOLDER))?;
        if !is_there(&folder, HISTORY_FOLDER) {
            // A link, which could lead out of the project.
            return Err(io::Error::from(io::ErrorKind::PermissionDenied).into());
        }
        let lock = ProjectLock::take(&folder.join(OWN_FOLDER).join("open.lock"))?;
        let lock = lock.ok_or(OpenError::AlreadyOpen)?;

        let mut texts = read_files(&folder)?;
        let (saved, folders, unusable) = read_document(&texts)?;
        let fingerprints = texts
            .iter()
            .map(|(file, text)| (file.clone(), fingerprint(text)))
            .collect();
        let journal = folder.join(HISTORY_FOLDER).join("journal.jsonl");
        let (journal, recovered) = Journal::open(&journal, &texts, |files| {
            files.iter().all(|(file, text)| {
                if file == PROJECT_FILE {
                    parse_project(text).is_ok()
                } else {
                    parse_graphic(text).is_ok()
                }
            })
        })?;
        let (document, unsaved_since) = match recovered {
            Recovered::Files(files) => {
                texts.extend(files);
                let (document, ..) = read_document(&texts)?;
                let unsaved = document != saved;
                (document, unsaved.then(Instant::now))
            }
            Recovered::Nothing | Recovered::Foreign => (saved.clone(), None),
        };

        let shared = Arc::new(Shared {
            folder,
            disk,
            on_save: Box::new(on_save),
            state: Mutex::new(State {
                recorded: document.clone(),
                history: History::new(document),
                folders,
                unusable,
                saved,
                fingerprints,
                unsaved_since,
                held: Some(Held {
                    journal,
                    _lock: lock,
                }),
            }),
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

    /// Looks for problems on the disk too, so it can take a moment.
    pub fn view(&self) -> View {
        let state = self.shared.state();
        let document = state.history.present().clone();
        let undo = state.history.undo_label().map(String::from);
        let redo = state.history.redo_label().map(String::from);
        let (folders, unusable) = (state.folders.clone(), state.unusable.clone());
        drop(state);
        View {
            problems: find_problems(&document, &self.shared.folder, &folders, &unusable),
            document,
            undo,
            redo,
        }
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

    /// Adds the graphic in the folder of this name in `graphics/`, whose `graphic.json` is
    /// written already.
    ///
    /// With a request, adding the graphic and making the edits are one undo step, so the edits
    /// can name it. Without one it is no undo step, and no undo takes the graphic away.
    /// If it is refused, nothing has changed, and the folder is the caller's to delete.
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
                None => state.history.add_graphic(graphic.clone()),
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
        loop {
            self.shared.save()?;
            let mut state = self.shared.state();
            // Another change may have come in since the save.
            if state.unsaved_since.is_none() {
                state.held = None;
                self.shared.wake.notify_all();
                return Ok(());
            }
        }
    }
}

impl Drop for OpenProject {
    fn drop(&mut self) {
        self.shared.state().held = None;
        self.shared.wake.notify_all();
        if let Some(saver) = self.saver.take() {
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

impl Shared {
    /// A panic elsewhere must not keep the user's work from being saved.
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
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
            let saved = self.save();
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
        let mut told = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        if matches!(*told, SaveStatus::Saved) && self.state().unsaved_since.is_some() {
            self.say(&mut told, SaveStatus::Saving);
        }
    }

    fn say(&self, told: &mut SaveStatus, status: SaveStatus) {
        *told = status.clone();
        (self.on_save)(status);
    }

    /// Writes the files that differ from what the disk holds.
    fn save(&self) -> Result<(), SaveError> {
        let mut told = self.saving.lock().unwrap_or_else(PoisonError::into_inner);
        let mut state = self.state();
        if state.held.is_none() {
            return Ok(());
        }
        let since = state.unsaved_since.take();
        let unsaved = state.unsaved();
        drop(state);

        // Edits go on while the files are written.
        for file in unsaved {
            if let Err(error) = self.save_file(file) {
                self.state().unsaved_since = since.or_else(|| Some(Instant::now()));
                // A save that `close` asked for may have left the saver nothing to wait for.
                self.wake.notify_all();
                let error = SaveError(Arc::new(error));
                let sentence = error.to_string();
                // Once is enough while the reason stays the same.
                if !matches!(&*told, SaveStatus::Failed(last) if last.to_string() == sentence) {
                    self.say(&mut told, SaveStatus::Failed(error.clone()));
                }
                return Err(error);
            }
        }

        let mut state = self.state();
        // With a newer change, the journal is still needed. It may keep what is saved now,
        // because reading that again changes nothing.
        if state.unsaved_since.is_none() {
            state.recorded = state.saved.clone();
            if let Some(held) = &mut state.held {
                // If this fails, the journal holds nothing newer than the files, and it is
                // emptied after the next save.
                let _ = held.journal.clear(&*self.disk);
            }
            drop(state);
            if !matches!(*told, SaveStatus::Saved) {
                self.say(&mut told, SaveStatus::Saved);
            }
        }
        Ok(())
    }

    fn save_file(&self, unsaved: Unsaved) -> io::Result<()> {
        let (file, text) = match &unsaved {
            Unsaved::Project(project) => (PROJECT_FILE.to_owned(), text_of(project)),
            Unsaved::Graphic(graphic) => (
                graphic_file(&self.state().folders[&graphic.id]),
                text_of(graphic),
            ),
        };
        replace_file(&*self.disk, &self.folder.join(&file), &text)?;
        let mut state = self.state();
        state.fingerprints.insert(file, fingerprint(&text));
        match unsaved {
            Unsaved::Project(project) => state.saved.project = project,
            Unsaved::Graphic(graphic) => {
                state.saved.graphics.insert(graphic.id, graphic);
            }
        }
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
        if present.project != self.saved.project {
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
                was: self.fingerprints[&file].clone(),
                is: fingerprint(&text),
                file,
                content,
            });
        };
        for graphic in changed_graphics(&self.recorded, &present) {
            let file = graphic_file(&self.folders[&graphic.id]);
            add(file, text_of(graphic), content_of(graphic));
        }
        if present.project != self.recorded.project {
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
            self.recorded.project = present.project.clone();
            let graphics = present.graphics.clone();
            self.recorded.graphics.extend(graphics);
        }
    }
}

/// The graphics of `to` that are different in `from`, or not there.
fn changed_graphics<'a>(from: &'a Document, to: &'a Document) -> impl Iterator<Item = &'a Graphic> {
    let graphics = to.graphics.values();
    graphics.filter(|graphic| from.graphics.get(&graphic.id) != Some(graphic))
}

fn graphic_file(folder: &str) -> String {
    format!("graphics/{folder}/graphic.json")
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

/// The text of `motionwright.json` and of every `graphic.json`, by the path from the folder.
fn read_files(folder: &Path) -> Result<BTreeMap<String, String>, OpenError> {
    let project = read_text(&folder.join(PROJECT_FILE))??;
    let mut texts = BTreeMap::from([(PROJECT_FILE.to_owned(), project)]);
    let graphics = match fs::read_dir(folder.join("graphics")) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(texts),
        graphics => graphics?,
    };
    for entry in graphics {
        // A folder with another kind of name was not made by this app.
        let Ok(name) = entry?.file_name().into_string() else {
            continue;
        };
        let file = graphic_file(&name);
        if is_there(folder, &file) {
            // Text that no longer is text is damaged, which reading the graphic says.
            let text = read_text(&folder.join(&file))?.unwrap_or_default();
            texts.insert(file, text);
        }
    }
    Ok(texts)
}

type Read = (Document, BTreeMap<GraphicId, String>, Vec<Unusable>);

/// The document in the texts of the files, the name of each graphic's folder, and the graphics
/// that cannot be used.
fn read_document(texts: &BTreeMap<String, String>) -> Result<Read, LoadError> {
    let project = parse_project(&texts[PROJECT_FILE])?;
    let mut graphics = BTreeMap::new();
    let mut folders: BTreeMap<GraphicId, String> = BTreeMap::new();
    let mut unusable = Vec::new();
    // In the order of their names, so that of two with one id the first is used.
    for (file, text) in texts {
        let Some(folder) = file
            .strip_prefix("graphics/")
            .and_then(|file| file.strip_suffix("/graphic.json"))
        else {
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
    let numbered = (2..).map(|number| format!("{name} {number}"));
    for name in std::iter::once(name.to_owned()).chain(numbered) {
        let folder = parent.join(name);
        // Making it is also the test whether the name is free, for this disk's idea of when
        // two names are the same.
        match fs::create_dir(&folder) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            made => return made.map(|()| folder),
        }
    }
    unreachable!("numbers do not run out")
}
