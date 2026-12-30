//! What the window shows and plays of an item, and making what is missing of it.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use mw_project::{FrameRate, Frames, MediaId, MediaItem, MediaKind, ProjectId};
use mw_runtime::Tools;
use tokio_util::sync::CancellationToken;

use crate::cache::{self, Content, Work, blocking, folder_of, lock};
use crate::editing_copy::{self, Played};
use crate::ffmpeg::Lane;
use crate::picture;
use crate::probe::{Probe, original, picture_format, probe};
use crate::room::Room;
use crate::serve::address_of;
use crate::sound::{self, Whole};
use crate::strip::{self, From, Layout};
use crate::{Library, MediaError, peaks};

/// What there is to show of an item. The addresses are of the `mwmedia` scheme.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct View {
    /// Something is still being made.
    pub preparing: bool,
    pub video: Option<String>,
    pub picture: Option<String>,
    pub strip: Option<Strip>,
    pub peaks: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Strip {
    pub url: String,
    pub every_frames: Frames,
    pub width: u32,
    pub height: u32,
}

/// The name of the note in the cache that keeps what `probe` found.
const PROBE: &str = "probe2.json";

fn known_probe(project: &Path, content: &Content) -> Option<Probe> {
    let text = fs::read(content.made(project, PROBE)).ok()?;
    serde_json::from_slice(&text).ok()
}

/// What `probe` finds in the file of an item. It is asked once for each content, because it has to
/// read some kinds of files from start to end, and the project's cache keeps the answer.
pub async fn probe_of(
    tools: &Tools,
    project: &Path,
    item: &MediaItem,
    cancel: &CancellationToken,
) -> Result<Probe, MediaError> {
    let (folder, file, stop) = (project.to_owned(), item.file.clone(), cancel.clone());
    let content = blocking(move || cache::content(&folder, &file, &stop)).await?;
    let (source, lane) = (original(project, item), Lane::asked_for());
    probe_of_content(tools, project, &source, &content, lane, cancel).await
}

/// What `probe` finds in a file of this content. It is asked once.
pub(crate) async fn probe_of_content(
    tools: &Tools,
    project: &Path,
    source: &Path,
    content: &Content,
    lane: &'static Lane,
    cancel: &CancellationToken,
) -> Result<Probe, MediaError> {
    if let Some(known) = known_probe(project, content) {
        return Ok(known);
    }
    let found = {
        let _lane = lane.enter(cancel).await?;
        probe(tools, source, cancel).await?
    };
    note_probe(project, content, found.clone()).await?;
    Ok(found)
}

pub(crate) async fn note_probe(
    project: &Path,
    content: &Content,
    found: Probe,
) -> Result<(), MediaError> {
    let (project, to) = (project.to_owned(), content.made(project, PROBE));
    blocking(move || {
        // It has only names and numbers, so this cannot fail.
        let text = serde_json::to_vec(&found).unwrap_or_default();
        let temp = cache::Temp::new(&project).map_err(MediaError::writing)?;
        fs::write(temp.path(), text).map_err(MediaError::writing)?;
        temp.keep(&to).map_err(MediaError::writing)
    })
    .await
}

/// Looks for what there is of an item, without making anything. The second part of the answer
/// says whether something is missing that can be made.
fn look(library: &impl Library, item: &MediaItem) -> (View, bool) {
    let project = library.folder();
    let document = library.document();
    let (id, rate) = (document.project.id, document.project.frame_rate);
    let mut view = View::default();
    // While the file itself is missing there is nothing to show. The project's problems say so.
    let Ok(stamp) = cache::stamp(&item.file, &original(project, item)) else {
        return (view, false);
    };
    let own = || address_of(id, &item.file, Some(&stamp));
    if item.kind == MediaKind::Image {
        return look_at_picture(project, item, own(), id);
    }
    let Some(content) = cache::known_content(project, &item.file) else {
        return (view, true);
    };
    let Some(probe) = known_probe(project, &content) else {
        return (view, true);
    };
    let made = |recipe: &str| {
        let is_there = content.made(project, recipe).is_file();
        is_there.then(|| {
            let folder = format!("{}/media", cache::CACHE);
            address_of(id, &format!("{folder}/{}", content.name(recipe)), None)
        })
    };
    let mut is_missing = false;
    if probe.sound.is_some() {
        view.peaks = made(peaks::NAME);
        is_missing |= view.peaks.is_none();
    }
    if probe.video.is_some() {
        view.video = match editing_copy::known(project, &content, rate) {
            Some(Played::AsItIs) => Some(own()),
            Some(Played::Copy(copy)) => {
                let copy = copy.file_name().unwrap_or_default().to_string_lossy();
                let copy = format!("{}/media/{copy}", cache::CACHE);
                Some(address_of(id, &copy, None))
            }
            None => None,
        };
        is_missing |= view.video.is_none();
        if let Some(layout) = Layout::of(&probe, rate) {
            view.strip = made(&layout.name(rate)).map(|url| Strip {
                url,
                every_frames: layout.every_frames,
                width: layout.width,
                height: layout.height,
            });
            is_missing |= view.strip.is_none();
        }
    }
    (view, is_missing)
}

/// A large picture is not given to the window, which would hold all of it in memory. It may have
/// been changed since it was imported, so its size is read again.
fn look_at_picture(project: &Path, item: &MediaItem, own: String, id: ProjectId) -> (View, bool) {
    let mut view = View::default();
    let file = original(project, item);
    let bytes = fs::metadata(&file).map_or(0, |found| found.len());
    let format = picture_format(&file);
    let size = format.and_then(|format| picture::size(&file, format).ok());
    let can_lie_wrong = || format.is_some_and(|format| picture::can_lie_wrong(&file, format));
    if !picture::needs_copy(size.unwrap_or_default(), bytes) && !can_lie_wrong() {
        view.picture = Some(own);
        return (view, false);
    }
    let content = cache::known_content(project, &item.file);
    view.picture = content.and_then(|content| {
        let mut names = picture::NAMES.iter();
        let name = names.find(|name| content.made(project, name).is_file())?;
        let file = format!("{}/media/{}", cache::CACHE, content.name(name));
        Some(address_of(id, &file, None))
    });
    let is_missing = view.picture.is_none();
    (view, is_missing)
}

/// How long the parts take, compared to each other, to tell how far the work is.
const COPY_PART: f64 = 0.8;
const STRIP_PART: f64 = 0.1;

/// A file that everything is made of.
pub(crate) struct Footage<'a> {
    /// Its full path. It need not be in `media/` yet.
    pub file: &'a Path,
    pub content: &'a Content,
    pub probe: &'a Probe,
}

/// About how many bytes everything takes that is made of a file of this size.
pub(crate) fn expected_bytes(file: &Path, probe: &Probe, size: u64, rate: FrameRate) -> u64 {
    if let Some(format) = probe.picture {
        let sides = (probe.width.unwrap_or(0), probe.height.unwrap_or(0));
        let has_copy = picture::needs_copy(sides, size) || picture::can_lie_wrong(file, format);
        return if has_copy {
            picture::expected_bytes(probe)
        } else {
            0
        };
    }
    let mut bytes = 0;
    if probe.video.is_some() {
        // Whether a video needs a copy is not certain before all of it was looked at.
        bytes += editing_copy::expected_bytes(probe);
        bytes += Layout::of(probe, rate).map_or(0, |layout| layout.expected_bytes());
    }
    if probe.sound.is_some() {
        // The waves are a small part of what this is reckoned with.
        bytes += sound::expected_bytes(probe.seconds.unwrap_or(0.0));
    }
    bytes
}

/// Makes everything that the window shows and plays of a file, as far as it is missing. What can
/// be made is made also when another part fails; the answer is then the first failure.
///
/// `step` hears a share from 0 to 1, and whether something new can be shown.
pub(crate) async fn prepare(
    work: &Work<'_>,
    footage: Footage<'_>,
    rate: FrameRate,
    step: &(impl Fn(f64, bool) + Send + Sync),
) -> Result<(), MediaError> {
    let Footage {
        file: source,
        content,
        probe,
    } = footage;
    if let Some(format) = probe.picture {
        let bytes = fs::metadata(source).map_err(MediaError::reading)?.len();
        let size = (probe.width.unwrap_or(0), probe.height.unwrap_or(0));
        if picture::needs_copy(size, bytes) || picture::can_lie_wrong(source, format) {
            picture::make(work, source, content, probe).await?;
        }
        step(1.0, true);
        return Ok(());
    }
    let sound_part = match (&probe.video, probe.sound) {
        (Some(_), Some(_)) => 1.0 - COPY_PART - STRIP_PART,
        (None, Some(_)) => 1.0,
        _ => 0.0,
    };
    let sound = async {
        let Some(sound) = probe.sound else {
            return Ok(());
        };
        let lane = Lane::small_things();
        let whole = Whole {
            source,
            sound,
            clock: &probe.clock,
            seconds: probe.seconds,
            content,
        };
        let tell = |share| step(share * sound_part, false);
        let wav = whole.make(work, lane, tell).await?;
        peaks::make(work, content, &wav).await?;
        step(sound_part, true);
        Ok(())
    };
    // The sound comes first, because it is quick and shows something soon.
    let sound: Result<(), MediaError> = sound.await;
    if work.cancel.is_cancelled() {
        return Err(MediaError::Cancelled);
    }

    let pictures = async {
        let Some(video) = &probe.video else {
            return Ok(());
        };
        let played = editing_copy::played(work, source, content, probe, rate);
        let copy = match played.await? {
            Played::AsItIs => None,
            Played::Copy(copy) => {
                let tell = |share| step(sound_part + share * COPY_PART, false);
                let made = editing_copy::make(work, source, probe, rate, copy, tell);
                Some(made.await?)
            }
        };
        step(1.0 - STRIP_PART, true);
        let layout = Layout::of(probe, rate).ok_or(MediaError::Unknown)?;
        let from = From {
            file: copy.as_deref().unwrap_or(source),
            stream: if copy.is_some() { 0 } else { video.stream },
            is_copy: copy.is_some(),
            matrix: if copy.is_some() {
                "bt709"
            } else {
                video.colour.matrix()
            },
        };
        strip::make(work, content, from, layout, rate).await?;
        step(1.0, true);
        Ok(())
    };
    let pictures: Result<(), MediaError> = pictures.await;
    sound.and(pictures)
}

/// Answers what there is to show of the items of one open project, and makes what is missing.
pub struct Views<L> {
    library: L,
    /// Is called each time that there is more to show of an item, and once nothing more will come.
    changed: Box<dyn Fn(MediaId) + Send + Sync>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// What is being made at the moment.
    making: HashSet<MediaId>,
    /// What could not be made, with the version of the file that it failed for. It is tried
    /// again when the file has changed or the project is opened again, not each time somebody
    /// asks. `Failed` says what else can make it worth a try.
    failed: HashMap<MediaId, Failed>,
}

struct Failed {
    /// The version of the file.
    stamp: String,
    /// If the file is not at fault but the computer, how much room there has to be to try again.
    passes_with: Option<u64>,
    /// The window has heard of the failure, asked, and got its answer. Only what it asks after
    /// that is worth another try, or it would never end.
    is_answered: bool,
}

impl Failed {
    /// Whether it is to be tried again now.
    fn is_over(&mut self, stamp: &str, project: &Path) -> bool {
        if self.stamp != stamp {
            return true;
        }
        let was_answered = std::mem::replace(&mut self.is_answered, true);
        let passes = self.passes_with;
        was_answered && passes.is_some_and(|needed| Room::is_there(project, needed))
    }
}

impl<L: Library> Views<L> {
    /// `changed` is called each time that there is more to show of an item, and once nothing more
    /// will come.
    pub fn new(library: L, changed: impl Fn(MediaId) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            library,
            changed: Box::new(changed),
            state: Mutex::default(),
        })
    }

    pub fn library(&self) -> &L {
        &self.library
    }

    /// Answers at once with what there is, and starts to make what is missing.
    ///
    /// Without the programs nothing is made. That is no failure to remember, so it is tried again
    /// the next time.
    ///
    /// It looks at a few files, and has to be called within a Tokio runtime.
    pub fn view(self: &Arc<Self>, id: MediaId, tools: Option<Tools>) -> Result<View, String> {
        let document = self.library.document();
        let item = document.project.media.iter().find(|item| item.id == id);
        let item = item.ok_or("This file is no longer in the project.")?;
        let (mut view, is_missing) = look(&self.library, item);
        if !is_missing {
            return Ok(view);
        }
        let stamp = cache::stamp(&item.file, &original(self.library.folder(), item));
        let stamp = stamp.unwrap_or_default();
        let mut state = lock(&self.state);
        if state.making.contains(&id) {
            view.preparing = true;
            return Ok(view);
        }
        let Some(tools) = tools else {
            return Ok(view);
        };
        if self.library.closed().is_cancelled() {
            return Ok(view);
        }
        if let Some(failed) = state.failed.get_mut(&id) {
            if !failed.is_over(&stamp, self.library.folder()) {
                return Ok(view);
            }
            state.failed.remove(&id);
        }
        view.preparing = true;
        state.making.insert(id);
        drop(state);

        let making = Making {
            views: self.clone(),
            id,
        };
        let item = item.clone();
        tokio::spawn(async move {
            let made = making.views.make(&tools, &item, &|| making.tell()).await;
            if let Err(error) = made
                && !error.is_cancelled()
            {
                log::error!(
                    "A {:?} could not be prepared: {}",
                    item.kind,
                    error.for_log()
                );
                let failed = Failed {
                    stamp,
                    passes_with: error.passes_with(),
                    is_answered: false,
                };
                lock(&making.views.state).failed.insert(id, failed);
            }
        });
        Ok(view)
    }

    async fn make(
        &self,
        tools: &Tools,
        item: &MediaItem,
        shown: &(impl Fn() + Send + Sync),
    ) -> Result<(), MediaError> {
        let project = self.library.folder();
        let cancel = self.library.closed();
        let rate = self.library.document().project.frame_rate;
        let source = original(project, item);
        let lane = Lane::small_things();
        let content = {
            let _lane = lane.enter(&cancel).await?;
            let (project, file, stop) = (project.to_owned(), item.file.clone(), cancel.clone());
            blocking(move || cache::content(&project, &file, &stop)).await?
        };
        let probe = probe_of_content(tools, project, &source, &content, lane, &cancel).await?;
        let step = |_, is_new| {
            if is_new {
                shown();
            }
        };
        let footage = Footage {
            file: &source,
            content: &content,
            probe: &probe,
        };
        let room = Room::new(project);
        let work = Work {
            tools,
            project,
            room: &room,
            cancel: &cancel,
        };
        prepare(&work, footage, rate, &step).await
    }
}

/// As long as this is there, the item is being prepared. However the work ends, the window
/// hears that it has.
struct Making<L: Library> {
    views: Arc<Views<L>>,
    id: MediaId,
}

impl<L: Library> Making<L> {
    fn tell(&self) {
        // The window shows another project by now, or none.
        if !self.views.library.closed().is_cancelled() {
            (self.views.changed)(self.id);
        }
    }
}

impl<L: Library> Drop for Making<L> {
    fn drop(&mut self) {
        lock(&self.views.state).making.remove(&self.id);
        self.tell();
    }
}

/// The files of the cache, for tests.
#[doc(hidden)]
pub fn cache_folder(project: &Path) -> PathBuf {
    folder_of(project)
}
