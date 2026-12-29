//! Bringing a file into the open project.
//!
//! The file is copied into the cache under a name that does not count, everything that the window
//! shows of it is made there, and only then it is moved to `media/` and added to the project. So
//! `media/` never holds half a file, whatever goes wrong or ends in between.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use mw_project::{Document, MediaId, MediaItem, MediaKind, is_same_file, safe_name};
use mw_runtime::Tools;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::MediaError;
use crate::cache::{self, Content, Reading, Temp, blocking, lock};
use crate::disk;
use crate::editing_copy::{self, rate_of};
use crate::ffmpeg::Lane;
use crate::probe::{Probe, original, probe, whole_frames};
use crate::sound::{self, RATE, Samples};
use crate::view::{Footage, note_probe, prepare};

/// The open project, as this crate needs it. It goes on meaning the same project after that was
/// closed, and takes nothing more then.
pub trait Library: Clone + Send + Sync + 'static {
    /// The full path of the project's folder.
    fn folder(&self) -> &Path;
    fn document(&self) -> Arc<Document>;
    /// Is cancelled once the project has been closed.
    fn closed(&self) -> CancellationToken;
    /// Adds an item as an undo step of its own. A refusal is a sentence for the user.
    fn add(&self, name: &str, item: MediaItem) -> Result<(), String>;
}

/// How far an import is. The shares go from 0 to 1.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Step {
    Copying(f64),
    Preparing(f64),
}

/// Kept free beside what an import needs, so that the project can still be saved.
const SPARE: u64 = 100 * 1024 * 1024;

/// Imports a file into a project, and answers with its item. If the project holds the same file
/// already, that one is the answer and nothing is copied.
pub async fn import(
    library: &impl Library,
    tools: &Tools,
    file: &Path,
    step: impl Fn(Step) + Send + Sync + 'static,
) -> Result<MediaId, MediaError> {
    import_with(library, tools, file, step, disk::free_space).await
}

/// `import` with another way to look for free space, for tests.
#[doc(hidden)]
pub async fn import_with(
    library: &impl Library,
    tools: &Tools,
    file: &Path,
    step: impl Fn(Step) + Send + Sync + 'static,
    free_space: impl FnOnce(&Path) -> io::Result<u64> + Send,
) -> Result<MediaId, MediaError> {
    let cancel = library.closed();
    let result = bring_in(library, tools, file, Arc::new(step), free_space, &cancel).await;
    match result {
        // Whatever went wrong while it was closed, it went wrong because of that.
        Err(_) if cancel.is_cancelled() => Err(MediaError::Cancelled),
        result => result,
    }
}

async fn bring_in(
    library: &impl Library,
    tools: &Tools,
    file: &Path,
    step: Arc<impl Fn(Step) + Send + Sync + 'static>,
    free_space: impl FnOnce(&Path) -> io::Result<u64> + Send,
    cancel: &CancellationToken,
) -> Result<MediaId, MediaError> {
    step(Step::Copying(0.0));
    let project = library.folder();
    let (probe, copied, content) = {
        // One file after the other is looked at and copied.
        let _lane = Lane::files().enter(cancel).await?;
        // A file that cannot be used is refused before it is copied.
        let probe = probe(tools, file, cancel).await?;
        let same = {
            let (library, file, cancel) = (library.clone(), file.to_owned(), cancel.clone());
            blocking(move || already_there(&library, &file, &cancel)).await?
        };
        if let Some(id) = same {
            return Ok(id);
        }
        check_room(file, project, &probe, free_space)?;
        let (folder, file, cancel) = (project.to_owned(), file.to_owned(), cancel.clone());
        let step = step.clone();
        let copy = move || copy(&file, &folder, &cancel, &*step);
        let (copied, content) = blocking(copy).await?;
        (probe, copied, content)
    };

    let made = MadeFor::new(library, content.clone());
    note_probe(project, &content, probe.clone()).await?;
    step(Step::Preparing(0.0));
    let rate = library.document().project.frame_rate;
    let tell = |share, _| step(Step::Preparing(share));
    let footage = Footage {
        file: copied.path(),
        content: &content,
        probe: &probe,
    };
    prepare(tools, project, footage, rate, cancel, &tell).await?;

    let (library, name) = (library.clone(), name_of(file, &probe));
    let id = blocking(move || {
        let length = length(library.folder(), &probe, &content, rate_of(rate))?;
        let item = MediaItem {
            id: MediaId(Uuid::new_v4()),
            file: String::new(),
            kind: probe.kind,
            length,
            width: probe.width,
            height: probe.height,
            has_audio: probe.sound.is_some(),
        };
        add(&library, copied, &content, name, item)
    })
    .await?;
    drop(made);
    Ok(id)
}

/// The item that has the same content as a file, if there is one.
fn already_there(
    library: &impl Library,
    file: &Path,
    cancel: &CancellationToken,
) -> Result<Option<MediaId>, MediaError> {
    let project = library.folder();
    let size = fs::metadata(file).map_err(MediaError::reading)?.len();
    let document = library.document();
    let has_size = |item: &&MediaItem| {
        fs::metadata(original(project, item)).is_ok_and(|found| found.len() == size)
    };
    let mut alike = document.project.media.iter().filter(has_size).peekable();
    if alike.peek().is_none() {
        return Ok(None);
    }
    // Only now it is worth to read the whole file.
    let content = cache::content_outside(file, cancel)?;
    for item in alike {
        if cache::content(project, &item.file, cancel)? == content {
            return Ok(Some(item.id));
        }
    }
    Ok(None)
}

fn check_room(
    file: &Path,
    project: &Path,
    probe: &Probe,
    free_space: impl FnOnce(&Path) -> io::Result<u64>,
) -> Result<(), MediaError> {
    let size = fs::metadata(file).map_err(MediaError::reading)?.len();
    let mut needed = size + SPARE;
    if probe.video.is_some() {
        needed += editing_copy::expected_bytes(probe);
    }
    if probe.sound.is_some() {
        needed += sound::expected_bytes(probe.seconds.unwrap_or(0.0));
    }
    // If the system does not tell, the copying finds out.
    let free = free_space(project).unwrap_or(u64::MAX);
    if free < needed {
        return Err(MediaError::NoRoom { needed, free });
    }
    Ok(())
}

/// Copies a file into the cache, under a name that does not count, and works out its content on
/// the way.
fn copy(
    from: &Path,
    project: &Path,
    cancel: &CancellationToken,
    step: &impl Fn(Step),
) -> Result<(Temp, Content), MediaError> {
    let mut source = File::open(from).map_err(MediaError::reading)?;
    let size = source.metadata().map_err(MediaError::reading)?.len();
    let temp = Temp::new(project).map_err(MediaError::writing)?;
    let mut target = File::create(temp.path()).map_err(MediaError::writing)?;
    let mut reading = Reading::default();
    let mut buffer = vec![0; 1 << 20];
    let mut copied = 0;
    loop {
        if cancel.is_cancelled() {
            return Err(MediaError::Cancelled);
        }
        let read = source.read(&mut buffer).map_err(MediaError::reading)?;
        if read == 0 {
            break;
        }
        reading.add(&buffer[..read]);
        target
            .write_all(&buffer[..read])
            .map_err(MediaError::writing)?;
        copied += read as u64;
        step(Step::Copying((copied as f64 / size as f64).min(1.0)));
    }
    Ok((temp, reading.finish()))
}

/// The name for the project, as the user's file is called as far as Windows allows, and its
/// ending with the dot.
fn name_of(file: &Path, probe: &Probe) -> (String, String) {
    let text = |part: Option<&OsStr>| part.unwrap_or_default().to_string_lossy().into_owned();
    let ending = text(file.extension());
    let is_usual = (1..=8).contains(&ending.len())
        && ending.chars().all(|letter| letter.is_ascii_alphanumeric());
    if is_usual {
        let stem = safe_name(&text(file.file_stem()));
        return (stem.unwrap_or("File".into()), format!(".{ending}"));
    }
    // The whole name belongs to the file then, dots included.
    let stem = safe_name(&text(file.file_name())).unwrap_or("File".into());
    let is_mp4 = probe.video.as_ref().is_some_and(|video| video.is_mp4);
    let ending = match probe.picture {
        Some(picture) => picture.ending(),
        None if is_mp4 => ".mp4",
        None => "",
    };
    (stem, ending.into())
}

/// The length for the project. That of a sound is counted, because what such files say of
/// themselves can be a guess.
fn length(
    project: &Path,
    probe: &Probe,
    content: &Content,
    rate: f64,
) -> Result<Option<u32>, MediaError> {
    if probe.kind != MediaKind::Audio {
        return Ok(probe.frames(rate));
    }
    let wav = content.made(project, &sound::name(100));
    let samples = Samples::open(&wav).map_err(MediaError::reading)?.count;
    let seconds = samples as f64 / f64::from(RATE);
    Ok(Some(whole_frames(seconds, rate)))
}

/// Moves the file to `media/` and adds it to the project.
fn add(
    library: &impl Library,
    copied: Temp,
    content: &Content,
    (stem, ending): (String, String),
    mut item: MediaItem,
) -> Result<MediaId, MediaError> {
    // One at a time, so that two files cannot take one name, and so that a file dropped twice
    // finds itself.
    static ADDING: Mutex<()> = Mutex::new(());
    let _adding = lock(&ADDING);
    if library.closed().is_cancelled() {
        return Err(MediaError::Cancelled);
    }
    let project = library.folder();
    let document = library.document();
    let holds_it =
        |other: &&MediaItem| cache::known_content(project, &other.file).as_ref() == Some(content);
    if let Some(same) = document.project.media.iter().find(holds_it) {
        return Ok(same.id);
    }

    let folder = project.join("media");
    let taken = names_in(project, &folder, &document).map_err(MediaError::writing)?;
    let left_over = |name: &&String| {
        // Such as after an undo, which leaves the file.
        let is_used = document
            .project
            .media
            .iter()
            .any(|other| is_same_file(&other.file, name));
        !is_used && cache::known_content(project, name).as_ref() == Some(content)
    };
    if let Some(name) = taken.iter().find(left_over) {
        item.file = name.clone();
        let (id, name) = (item.id, format!("{stem}{ending}"));
        library.add(&name, item).map_err(MediaError::Refused)?;
        return Ok(id);
    }

    let is_free = |name: &String| !taken.iter().any(|taken| is_same_file(taken, name));
    let names = (1..).map(|number| match number {
        1 => format!("media/{stem}{ending}"),
        number => format!("media/{stem} {number}{ending}"),
    });
    // Numbers do not run out.
    let name = names.into_iter().find(is_free).unwrap_or_default();
    let place = project.join(&name);
    copied.keep(&place).map_err(MediaError::writing)?;
    let id = item.id;
    item.file = name.clone();
    // If this fails, the file is read again when somebody asks for it.
    let _ = cache::note_content(project, &name, content);
    library
        .add(&format!("{stem}{ending}"), item)
        .map_err(|reason| {
            // It was moved there a moment ago, and nothing uses it.
            if let Err(error) = fs::remove_file(&place) {
                log::warn!("A file that was not imported could not be deleted: {error}");
            }
            MediaError::Refused(reason)
        })?;
    Ok(id)
}

/// The names that are taken in `media/`: those of the files there, and those of items whose file
/// is missing.
fn names_in(project: &Path, folder: &Path, document: &Document) -> io::Result<Vec<String>> {
    fs::create_dir_all(folder)?;
    if !folder.canonicalize()?.starts_with(project.canonicalize()?) {
        // A link that leads out of the project.
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let items = document.project.media.iter();
    let mut names = Vec::from_iter(items.map(|item| item.file.clone()));
    for file in fs::read_dir(folder)? {
        names.push(format!("media/{}", file?.file_name().to_string_lossy()));
    }
    Ok(names)
}

/// What is made in the cache for an import. It is deleted when no import of the same content is
/// left and the project did not get the file.
struct MadeFor<L: Library> {
    library: L,
    content: Content,
}

type Users = HashMap<(PathBuf, Content), usize>;
static USERS: LazyLock<Mutex<Users>> = LazyLock::new(Mutex::default);

impl<L: Library> MadeFor<L> {
    fn new(library: &L, content: Content) -> Self {
        let key = (library.folder().to_owned(), content.clone());
        *lock(&USERS).entry(key).or_default() += 1;
        let library = library.clone();
        Self { library, content }
    }
}

impl<L: Library> Drop for MadeFor<L> {
    fn drop(&mut self) {
        let project = self.library.folder();
        let key = (project.to_owned(), self.content.clone());
        let mut users = lock(&USERS);
        let left = users.get(&key).map_or(0, |count| count - 1);
        if left > 0 {
            users.insert(key, left);
            return;
        }
        users.remove(&key);
        let document = self.library.document();
        let mut items = document.project.media.iter();
        if !items
            .any(|item| cache::known_content(project, &item.file).as_ref() == Some(&self.content))
        {
            self.content.forget(project);
        }
    }
}
