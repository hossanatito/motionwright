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
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::MediaError;
use crate::cache::{self, Content, Reading, Temp, Work, blocking, lock};
use crate::editing_copy::rate_of;
use crate::ffmpeg::Lane;
use crate::probe::{Probe, glance, original, probe, whole_frames};
use crate::room::Room;
use crate::sound::{self, RATE, Samples};
use crate::view::{Footage, expected_bytes, note_probe, prepare};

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

/// What `import_all` tells of one of its files.
#[derive(Debug)]
pub enum News {
    Step(Step),
    /// This is the last of it.
    Done(Result<MediaId, MediaError>),
}

/// Imports a file into a project, and answers with its item. If the project holds the same file
/// already, that one is the answer and nothing is copied.
pub async fn import(
    library: &impl Library,
    tools: &Tools,
    file: &Path,
    step: impl Fn(Step) + Send + Sync + 'static,
) -> Result<MediaId, MediaError> {
    let cancel = library.closed();
    let result = async {
        step(Step::Copying(0.0));
        let (needed, is_rough) = match look(library, tools, file, &cancel).await? {
            Look::New { needed, is_rough } => (needed, is_rough),
            Look::Known(id) => return Ok(id),
        };
        let mut new = vec![New {
            number: 0,
            file: file.to_owned(),
            needed,
            is_rough,
        }];
        let mut refused = None;
        let refuse = |_, error| refused = Some(error);
        let rooms = rooms(library, tools, &mut new, refuse, &cancel).await;
        if let Some(error) = refused {
            return Err(error);
        }
        let room = rooms?.remove(0);
        bring_in(library, tools, file, Arc::new(step), room, &cancel).await
    };
    or_closed(result.await, &cancel)
}

/// Imports files that belong together, side by side as far as the lanes let them. If there is not
/// enough room for all of them, none is copied. `hear` gets the number of a file in the list and
/// what there is to tell of it; each file has an end.
pub async fn import_all(
    library: &impl Library,
    tools: &Tools,
    files: Vec<PathBuf>,
    hear: impl Fn(usize, News) + Send + Sync + 'static,
) {
    let cancel = library.closed();
    let hear = Arc::new(hear);
    let done = |number, result| hear(number, News::Done(or_closed(result, &cancel)));
    let mut new: Vec<New> = Vec::new();
    for (number, file) in files.into_iter().enumerate() {
        match look(library, tools, &file, &cancel).await {
            Ok(Look::New { needed, is_rough }) => {
                // The same file a second time is found to be there already.
                let is_twice = new.iter().any(|other| other.file == file);
                new.push(New {
                    number,
                    file,
                    needed: if is_twice { 0 } else { needed },
                    is_rough: is_rough && !is_twice,
                });
            }
            Ok(Look::Known(id)) => done(number, Ok(id)),
            Err(error) => done(number, Err(error)),
        }
    }
    let refuse = |number, error| done(number, Err(error));
    let rooms = match rooms(library, tools, &mut new, refuse, &cancel).await {
        Ok(rooms) => rooms,
        Err(error) => {
            for New { number, .. } in new {
                done(number, Err(error.clone()));
            }
            return;
        }
    };
    let mut imports = JoinSet::new();
    for (New { number, file, .. }, room) in new.into_iter().zip(rooms) {
        let (library, tools, cancel) = (library.clone(), tools.clone(), cancel.clone());
        let hear = hear.clone();
        imports.spawn(async move {
            let hearing = hear.clone();
            let step = Arc::new(move |step| hearing(number, News::Step(step)));
            let result = bring_in(&library, &tools, &file, step, room, &cancel).await;
            hear(number, News::Done(or_closed(result, &cancel)));
        });
    }
    while imports.join_next().await.is_some() {}
}

/// Whatever went wrong while the project was closed, it went wrong because of that.
fn or_closed<T>(
    result: Result<T, MediaError>,
    cancel: &CancellationToken,
) -> Result<T, MediaError> {
    match result {
        Err(_) if cancel.is_cancelled() => Err(MediaError::Cancelled),
        result => result,
    }
}

/// What is found out of a file before anything is copied.
enum Look {
    Known(MediaId),
    /// It and what is made of it take about this many bytes.
    New {
        needed: u64,
        /// It can be far less, because the file does not know its length well.
        is_rough: bool,
    },
}

/// A file that is going to be copied.
struct New {
    /// Its place in the list.
    number: usize,
    file: PathBuf,
    needed: u64,
    is_rough: bool,
}

/// Room for all of these files, or for none of them. Before that is refused, those whose length
/// is not certain are read as a whole and measured. `refuse` hears of the ones that turn out to
/// be of no use, and they are taken off the list.
async fn rooms(
    library: &impl Library,
    tools: &Tools,
    new: &mut Vec<New>,
    mut refuse: impl FnMut(usize, MediaError),
    cancel: &CancellationToken,
) -> Result<Vec<Room>, MediaError> {
    let ask = |new: &[New]| {
        let needs: Vec<_> = new.iter().map(|file| file.needed).collect();
        Room::for_all(library.folder(), &needs)
    };
    match ask(new) {
        Err(MediaError::NoRoom { .. }) if new.iter().any(|file| file.is_rough) => {}
        answer => return answer,
    }
    for mut file in std::mem::take(new) {
        if file.is_rough {
            let measured = async {
                let _lane = Lane::files().enter(cancel).await?;
                let probe = probe(tools, &file.file, cancel).await?;
                needed_for(library, &probe, &file.file)
            };
            match measured.await {
                Ok(needed) => file.needed = needed,
                Err(error) => {
                    refuse(file.number, error);
                    continue;
                }
            }
        }
        new.push(file);
    }
    ask(new)
}

/// How many bytes a file and what is made of it take.
fn needed_for(library: &impl Library, probe: &Probe, file: &Path) -> Result<u64, MediaError> {
    let size = fs::metadata(file).map_err(MediaError::reading)?.len();
    let made = expected_bytes(file, probe, size, library.document().project.frame_rate);
    Ok(size + made)
}

/// Refuses a file that cannot be used, before it is copied.
async fn look(
    library: &impl Library,
    tools: &Tools,
    file: &Path,
    cancel: &CancellationToken,
) -> Result<Look, MediaError> {
    // One file after the other is looked at and copied.
    let _lane = Lane::files().enter(cancel).await?;
    let found = glance(tools, file, cancel).await?;
    let same = {
        let (library, file, cancel) = (library.clone(), file.to_owned(), cancel.clone());
        blocking(move || already_there(&library, &file, &cancel)).await?
    };
    if let Some(id) = same {
        return Ok(Look::Known(id));
    }
    Ok(Look::New {
        needed: needed_for(library, &found.probe, file)?,
        is_rough: found.is_length_rough,
    })
}

async fn bring_in(
    library: &impl Library,
    tools: &Tools,
    file: &Path,
    step: Arc<impl Fn(Step) + Send + Sync + 'static>,
    room: Room,
    cancel: &CancellationToken,
) -> Result<MediaId, MediaError> {
    let project = library.folder();
    let room = Arc::new(room);
    let (probe, copied, content) = {
        let _lane = Lane::files().enter(cancel).await?;
        let same = {
            // Another import can have brought it meanwhile.
            let (library, file, cancel) = (library.clone(), file.to_owned(), cancel.clone());
            blocking(move || already_there(&library, &file, &cancel)).await?
        };
        if let Some(id) = same {
            return Ok(id);
        }
        let (folder, file, stop) = (project.to_owned(), file.to_owned(), cancel.clone());
        let (step, room) = (step.clone(), room.clone());
        let copy = move || copy(&file, &folder, &room, &stop, &*step);
        let (copied, content) = blocking(copy).await?;
        // The user's file may have grown since, such as a recording that is going on. What counts
        // is what was copied.
        let probe = probe(tools, copied.path(), cancel).await?;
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
    let work = Work {
        tools,
        project,
        room: &room,
        cancel,
    };
    prepare(&work, footage, rate, &tell).await?;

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

/// How many bytes are copied between two looks at the disk.
const LOOK_EVERY: u64 = 64 << 20;

/// Copies a file into the cache, under a name that does not count, and works out its content on
/// the way.
fn copy(
    from: &Path,
    project: &Path,
    room: &Room,
    cancel: &CancellationToken,
    step: &impl Fn(Step),
) -> Result<(Temp, Content), MediaError> {
    let mut source = File::open(from).map_err(MediaError::reading)?;
    let size = source.metadata().map_err(MediaError::reading)?.len();
    let temp = Temp::new(project).map_err(MediaError::writing)?;
    let mut target = File::create(temp.path()).map_err(MediaError::writing)?;
    room.write(temp.path(), size)?;
    let mut reading = Reading::default();
    let mut buffer = vec![0; 1 << 20];
    let (mut copied, mut look_at) = (0, 0);
    loop {
        if cancel.is_cancelled() {
            return Err(MediaError::Cancelled);
        }
        if copied >= look_at {
            look_at = copied + LOOK_EVERY;
            if room.is_used_up() {
                return Err(MediaError::DiskFull);
            }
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
    room.written(size);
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
