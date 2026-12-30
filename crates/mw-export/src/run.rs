//! An export from beginning to end.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread::available_parallelism;
use std::time::{Duration, Instant};

use mw_media::{MediaError, original, probe_of, sound_at_speed};
use mw_project::{Frames, Graphic, GraphicId, MediaId, MediaItem, MediaKind};
use mw_runtime::{Helper, HelperError, Tools, run_tool};
use serde_json::{Value, json};
use tokio::task::spawn_blocking;
use tokio_util::sync::CancellationToken;

use crate::ExportError;
use crate::awake::Awake;
use crate::cache::{Cache, Recipe, Work, copy_graphic, sync};
use crate::files::{HELD, is_in_use, patiently, try_replacing};
use crate::graph::{Material, Need, RUN_UP, Reached, draw, stretches};
use crate::plan::{ExportPlan, Size, Source};
use crate::sound::{Voice, mix, samples_in};
use crate::timing::{SAMPLE_RATE, micros_at};
use crate::whole;

/// How many threads FFmpeg takes for each kind of work, and how many frames the encoder looks
/// ahead. All of them hold pictures in memory, and by itself FFmpeg takes more of them the more
/// cores there are.
#[derive(Debug, Clone, Copy)]
struct Threads {
    /// For each file that is read.
    reading: usize,
    drawing: usize,
    coding: usize,
    ahead: u32,
}

impl Threads {
    /// With this, and with `stretches`, which keeps few files open where they weigh much, Full HD
    /// stays under 2 GB and 4K under 4 GB. Only many heavy files that are seen at one moment take
    /// more.
    fn new(size: Size, inputs: usize, cores: usize) -> Threads {
        const FULL_HD: u64 = 1920 * 1080;
        // What FFmpeg takes by itself.
        let coding = (cores * 3 / 2).max(1);
        if u64::from(size.width) * u64::from(size.height) > FULL_HD {
            return Threads {
                reading: 1,
                drawing: cores.min(2),
                coding: coding.min(4),
                ahead: 20,
            };
        }
        Threads {
            reading: (cores.min(8) / inputs.max(1)).max(1),
            drawing: cores.min(4),
            coding: coding.min(12),
            ahead: 40,
        }
    }
}

/// Where an export finds things, and where it puts the MP4.
#[derive(Debug, Clone)]
pub struct Places {
    /// The project's folder.
    pub project: PathBuf,
    /// The folder of each graphic that the plan names.
    pub graphics: BTreeMap<GraphicId, PathBuf>,
    /// The full path of the MP4. What has this name is replaced once the new file is whole.
    pub to: PathBuf,
    /// The `ctx` of `docs/agreements/helper-methods.md`: the programs and folders for engines.
    pub engine_context: Value,
}

/// How far an export is. Each share goes from 0 to 1.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Progress {
    /// Graphics are being rendered. The share stays at 0 if all of them were rendered before.
    Rendering(f64),
    /// Everything is being put together.
    Combining(f64),
}

/// How the time it takes to put everything together is shared out: until the sound is ready, and
/// until the picture is.
const SOUND_READY: f64 = 0.05;
const PICTURE_READY: f64 = 0.97;

/// How long before a moment to begin reading a file without an index, in millionths of a second. A
/// key frame has to lie in between.
const LONG_RUN_UP: u64 = 20_000_000;

/// Makes the MP4, and answers with its path.
///
/// The plan and what the graphics' folders hold are taken as they are at the start, so the project
/// can be edited meanwhile. `progress` is called at most about ten times a second. A cancel is
/// answered within 7 seconds. Then, and after any trouble, no file is left and no program runs. If
/// this is dropped instead, the next export of the project clears away what could not be deleted
/// at once.
///
/// Only one export of a project may run at a time. A helper that does not end its work after a
/// cancel is stopped, so ask for the helper anew for the next piece of work.
pub async fn export(
    plan: ExportPlan,
    places: Places,
    tools: &Tools,
    helper: &Helper,
    cancel: CancellationToken,
    progress: impl FnMut(Progress) + Send,
) -> Result<PathBuf, ExportError> {
    if !matches!(plan.scale, 1 | 2) {
        return Err(ExportError::Scale);
    }
    if plan.length == 0 {
        return Err(ExportError::Empty);
    }
    if !plan.missing.is_empty() {
        return Err(ExportError::GraphicMissing);
    }
    if cancel.is_cancelled() {
        return Err(ExportError::Cancelled);
    }
    let _awake = Awake::keep();
    let (project, to) = (places.project.clone(), places.to.clone());
    let (cache, work) = blocking(move || {
        check_target(&project, &to)?;
        let cache = Cache::open(&project).map_err(ExportError::in_project)?;
        let work = cache.work(&to).map_err(ExportError::in_project)?;
        work.begin().map_err(ExportError::in_target)?;
        Ok((cache, Arc::new(work)))
    })
    .await?;

    let mut export = Export {
        plan: Arc::new(plan),
        places: &places,
        tools,
        helper,
        cancel,
        cache,
        work: work.clone(),
        teller: Teller::new(progress),
    };
    let done = export.run().await;
    drop(export);
    blocking(move || {
        work.clear();
        Ok(())
    })
    .await?;
    done
}

/// Work that waits for the disk.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, ExportError> + Send + 'static,
) -> Result<T, ExportError> {
    // It fails only if the work panicked, or if the app is closing.
    let done = spawn_blocking(work).await;
    done.unwrap_or(Err(ExportError::Failed { code: None }))
}

/// Finds out before the work begins whether the MP4 can be put there.
fn check_target(project: &Path, to: &Path) -> Result<(), ExportError> {
    let folder = to.parent().filter(|_| to.file_name().is_some());
    let folder = folder.ok_or(ExportError::TargetFolder(io::ErrorKind::InvalidFilename))?;
    let folder = fs::canonicalize(folder).map_err(ExportError::in_target)?;
    for own in [".motionwright", "graphics", "media"] {
        if let Ok(own) = fs::canonicalize(project.join(own))
            && folder.starts_with(own)
        {
            return Err(ExportError::TargetInProject);
        }
    }
    check_replacing(to, A_LOOK)
}

/// What has the MP4's name may be no folder, and not write-protected. Only Windows keeps such a
/// file from being replaced, but it is meant everywhere.
fn check_protection(to: &Path) -> Result<(), ExportError> {
    let name = name_at(to);
    match fs::metadata(to) {
        Ok(there) if there.is_dir() => Err(ExportError::TargetIsFolder { name }),
        Ok(there) if there.permissions().readonly() => Err(ExportError::TargetProtected { name }),
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(ExportError::in_target(error)),
        _ => Ok(()),
    }
}

fn name_at(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default();
    name.to_string_lossy().into_owned()
}

/// How long a file may be held by another program when an export starts. Nothing is lost if this
/// is too short, and nobody wants to wait long to hear that a player has the file open.
const A_LOOK: Duration = Duration::from_secs(5);

/// Finds out whether what has the MP4's name can be replaced, if anything has it.
fn check_replacing(to: &Path, most: Duration) -> Result<(), ExportError> {
    check_protection(to)?;
    if !to.exists() {
        return Ok(());
    }
    patiently(most, || false, || try_replacing(to)).map_err(|error| match is_in_use(&error) {
        true => ExportError::TargetInUse { name: name_at(to) },
        false => ExportError::in_target(error),
    })
}

/// Passes on how far the work is, but not more often than somebody can look.
struct Teller<P> {
    tell: P,
    last: Option<(Progress, Instant)>,
}

impl<P: FnMut(Progress) + Send> Teller<P> {
    const EVERY: Duration = Duration::from_millis(100);

    fn new(tell: P) -> Self {
        Self { tell, last: None }
    }

    fn tell(&mut self, now: Progress) {
        let is_wanted = self.last.is_none_or(|(last, at)| match (last, now) {
            (Progress::Rendering(last), Progress::Rendering(now))
            | (Progress::Combining(last), Progress::Combining(now)) => {
                now > last && (now >= 1.0 || at.elapsed() >= Self::EVERY)
            }
            _ => true,
        });
        if is_wanted {
            self.last = Some((now, Instant::now()));
            (self.tell)(now);
        }
    }
}

struct Export<'a, P> {
    plan: Arc<ExportPlan>,
    places: &'a Places,
    tools: &'a Tools,
    helper: &'a Helper,
    cancel: CancellationToken,
    cache: Cache,
    work: Arc<Work>,
    teller: Teller<P>,
}

/// A graphic that has been copied for this export.
struct Copied {
    graphic: Graphic,
    /// Where the copy is.
    folder: PathBuf,
    /// Under which name it is kept once it is rendered.
    name: String,
}

impl<P: FnMut(Progress) + Send> Export<'_, P> {
    async fn run(&mut self) -> Result<PathBuf, ExportError> {
        self.teller.tell(Progress::Rendering(0.0));
        let copied = self.copy_graphics().await?;
        let (mut materials, starts) = self.look_at_media().await?;
        for (id, file) in self.render(copied).await? {
            materials.insert(Source::Graphic(id), Material::Graphic { file });
        }
        self.teller.tell(Progress::Combining(0.0));
        let sound = self.sound(&starts).await?;
        let stretches = self.picture(&materials).await?;
        self.join(&stretches, &sound).await?;
        self.put_in_place().await?;
        self.teller.tell(Progress::Combining(1.0));
        Ok(self.places.to.clone())
    }

    /// Copies the graphics first of all, because an edit can change their folders at any time.
    async fn copy_graphics(&self) -> Result<Vec<Copied>, ExportError> {
        if self.plan.graphics.is_empty() {
            return Ok(Vec::new());
        }
        let engines = self.helper.request("engine/list", Value::Null);
        let engines = tokio::select! {
            biased;
            () = self.cancel.cancelled() => return Err(ExportError::Cancelled),
            engines = engines => engines.map_err(|error| {
                log::error!("The engines could not be listed: {}", kind(&error));
                ExportError::Helper
            })?,
        };
        let (plan, places) = (self.plan.clone(), self.places.clone());
        let (work, cancel) = (self.work.clone(), self.cancel.clone());
        blocking(move || {
            let copy = |graphic: &Graphic| {
                let mut known = engines.as_array().into_iter().flatten();
                let engine = known.find(|engine| engine["id"] == graphic.engine.id.as_str());
                let missing = |reason: &str| ExportError::Graphic {
                    name: graphic.name.clone(),
                    reason: reason.into(),
                };
                let engine = engine.ok_or_else(|| {
                    missing("The part of MotionWright that draws it is not installed.")
                })?;
                let from = places.graphics.get(&graphic.id);
                let from = from.ok_or_else(|| missing("Its files could not be found."))?;
                let folder = work.folder.join(graphic.id.0.to_string());
                let recipe = Recipe {
                    graphic,
                    engine,
                    context: &places.engine_context,
                    size: plan.size,
                    scale: plan.scale,
                    frame_rate: plan.frame_rate,
                };
                let name = copy_graphic(&recipe, &places.project, from, &folder, &cancel)?;
                Ok(Copied {
                    graphic: graphic.clone(),
                    folder,
                    name,
                })
            };
            plan.graphics.iter().map(copy).collect()
        })
        .await
    }

    /// Renders the graphics that are not in the cache, one after the other, and tells where each
    /// one is.
    async fn render(
        &mut self,
        copied: Vec<Copied>,
    ) -> Result<Vec<(GraphicId, PathBuf)>, ExportError> {
        let (cache, cancel) = (self.cache.clone(), self.cancel.clone());
        // Two graphics can be the same in everything, and then have the same name.
        let looked = blocking(move || {
            let mut files = HashMap::new();
            for copied in &copied {
                if files.contains_key(&copied.name) {
                    continue;
                }
                let found = cache.rendered(&copied.name, &cancel);
                if cancel.is_cancelled() {
                    return Err(ExportError::Cancelled);
                }
                if let Some(file) = found.map_err(ExportError::in_project)? {
                    files.insert(copied.name.clone(), file);
                }
            }
            Ok((copied, files))
        });
        let (copied, mut files) = looked.await?;
        let is_new = |copied: &&Copied| !files.contains_key(&copied.name);
        let new = Vec::from_iter(copied.iter().filter(is_new));
        let total: u64 = new.iter().map(|new| u64::from(new.graphic.length)).sum();
        let mut before = 0;
        for new in new {
            if !files.contains_key(&new.name) {
                let file = self.render_one(new, before, total).await?;
                files.insert(new.name.clone(), file);
            }
            before += u64::from(new.graphic.length);
            let share = before as f64 / total as f64;
            self.teller.tell(Progress::Rendering(share));
        }
        let place = |copied: &Copied| (copied.graphic.id, files[&copied.name].clone());
        Ok(copied.iter().map(place).collect())
    }

    /// Answers with the file in the cache.
    async fn render_one(
        &mut self,
        new: &Copied,
        before: u64,
        total: u64,
    ) -> Result<PathBuf, ExportError> {
        let graphic = &new.graphic;
        let refused = |reason: String| ExportError::Graphic {
            name: graphic.name.clone(),
            reason,
        };
        let output = self.work.folder.join(format!("{}.mov", graphic.id.0));
        let Size { width, height } = self.plan.size;
        let params = json!({
            "engine": graphic.engine.id,
            "ctx": self.places.engine_context,
            "request": {
                "folder": new.folder,
                "projectFolder": self.places.project,
                "values": graphic.values,
                "size": { "width": width, "height": height },
                "scale": self.plan.scale,
                "frameRate": self.plan.frame_rate,
                "from": 0,
                "to": graphic.length,
                "format": "prores4444",
                "output": output,
            },
        });
        let mut job = self.helper.job("engine/render", params);
        let mut is_cancelled = false;
        loop {
            tokio::select! {
                biased;
                () = self.cancel.cancelled(), if !is_cancelled => {
                    job.cancel();
                    is_cancelled = true;
                }
                now = job.progress().recv() => {
                    let Some(now) = now else { break };
                    let done = now.done.min(graphic.length.into());
                    let share = (before + done) as f64 / total as f64;
                    self.teller.tell(Progress::Rendering(share));
                }
            }
        }
        let answer = job.finished().await;
        let answer = match answer {
            Ok(_) if is_cancelled => return Err(ExportError::Cancelled),
            Ok(answer) => answer,
            Err(HelperError::Cancelled) => return Err(ExportError::Cancelled),
            Err(HelperError::NotStopped) => {
                // It ends with everything that it has started.
                log::warn!("A render did not stop, so the helper is stopped.");
                self.helper.stop().await;
                return Err(match self.helper.has_stopped() {
                    true => ExportError::Cancelled,
                    false => ExportError::NotStopped,
                });
            }
            Err(HelperError::Remote { message, .. }) => return Err(refused(message)),
            // The helper has ended, and the render with it.
            Err(_) if is_cancelled => return Err(ExportError::Cancelled),
            Err(error) => {
                log::error!("A graphic was not rendered: {}", kind(&error));
                return Err(ExportError::Helper);
            }
        };
        if answer["frames"].as_u64() != Some(graphic.length.into()) {
            log::error!("An engine rendered another number of frames than it was asked for.");
            return Err(refused("Not all of it was drawn.".into()));
        }
        let (cache, name, cancel) = (self.cache.clone(), new.name.clone(), self.cancel.clone());
        blocking(move || {
            let kept = cache.keep(&output, &name, &cancel);
            kept.map_err(|error| match cancel.is_cancelled() {
                true => ExportError::Cancelled,
                false => ExportError::in_project(error),
            })
        })
        .await
    }

    /// Finds out what the project's files are, and refuses those that are not there.
    /// The second part of the answer is when each file begins, in seconds by its own clock.
    async fn look_at_media(
        &self,
    ) -> Result<(HashMap<Source, Material>, HashMap<MediaId, f64>), ExportError> {
        let layers = self.plan.layers.iter();
        let seen = Vec::from_iter(layers.map(|layer| layer.source));
        let (mut materials, mut starts) = (HashMap::new(), HashMap::new());
        for item in &self.plan.media {
            let file = original(&self.places.project, item);
            let is_there = tokio::fs::metadata(&file).await;
            if !is_there.is_ok_and(|found| found.is_file()) {
                return Err(ExportError::FileMissing {
                    name: name_of(item),
                });
            }
            let project = &self.places.project;
            let probe = probe_of(self.tools, project, item, &self.cancel).await;
            let probe = probe.map_err(|error| self.media_trouble(item, error))?;
            let rate = self.plan.frame_rate;
            // How long a sound is, FFprobe may only guess.
            let has = match is_counted(item) {
                true => Some(self.count(item).await?),
                false => probe.frames(f64::from(rate.num) / f64::from(rate.den)),
            };
            self.check_length(item, has)?;
            starts.insert(item.id, probe.clock.start);
            let source = Source::Media(item.id);
            if !seen.contains(&source) {
                continue;
            }
            let (Some(width), Some(height)) = (probe.width, probe.height) else {
                return Err(self.media_trouble(item, MediaError::Unknown));
            };
            let size = Size { width, height };
            let material = match (probe.picture, probe.video) {
                (Some(format), _) => Material::Picture { file, size, format },
                (None, Some(video)) => Material::Video {
                    run_up: run_up(&file).await,
                    file,
                    size,
                    video: Box::new(video),
                    clock: probe.clock,
                },
                (None, None) => return Err(self.media_trouble(item, MediaError::Unknown)),
            };
            materials.insert(source, material);
        }
        Ok((materials, starts))
    }

    /// How long a sound is now, counted as the import has done. The WAV for that is in the cache,
    /// or has to be made for this export in any case.
    async fn count(&self, item: &MediaItem) -> Result<Frames, ExportError> {
        let (project, cancel) = (&self.places.project, self.cancel.clone());
        let wav = sound_at_speed(self.tools, project, item, 100, cancel).await;
        let wav = wav.map_err(|error| self.media_trouble(item, error))?;
        let samples = blocking(move || samples_in(&wav).map_err(ExportError::in_project));
        Ok(whole::frames_in(samples.await?, self.plan.frame_rate))
    }

    /// Refuses a file that has become too short for its clips since the import.
    fn check_length(&self, item: &MediaItem, has: Option<Frames>) -> Result<(), ExportError> {
        let used = whole::used(&self.plan, item.id);
        match whole::has_lost(item.length, has, used, self.plan.frame_rate) {
            true => Err(ExportError::FileCut {
                name: name_of(item),
            }),
            false => Ok(()),
        }
    }

    fn media_trouble(&self, item: &MediaItem, reason: MediaError) -> ExportError {
        if reason.is_cancelled() || self.cancel.is_cancelled() {
            return ExportError::Cancelled;
        }
        let name = name_of(item);
        match reason {
            MediaError::DiskFull => ExportError::ProjectDiskFull,
            MediaError::NoRoom { .. } => ExportError::NoRoom { name, reason },
            MediaError::CannotWrite(kind) => ExportError::ProjectFolder(kind),
            MediaError::Missing => ExportError::FileMissing { name },
            // It does not tell which one, or why.
            MediaError::CannotStart => ExportError::CannotStart(String::new()),
            reason => ExportError::Media { name, reason },
        }
    }

    /// Mixes the sound, and tells where it is.
    async fn sound(&mut self, starts: &HashMap<MediaId, f64>) -> Result<PathBuf, ExportError> {
        let mut files: HashMap<_, PathBuf> = HashMap::new();
        let mut voices = Vec::new();
        let plan = self.plan.clone();
        let all = plan.sounds.len().max(1) as f64;
        for (index, piece) in plan.sounds.iter().enumerate() {
            let key = (piece.media, piece.clip.speed_percent);
            let mut items = plan.media.iter();
            let item = items.find(|item| item.id == piece.media);
            // The plan names each file that is heard.
            let item = item.ok_or(ExportError::Failed { code: None })?;
            let project = &self.places.project;
            let file = match files.get(&key) {
                Some(file) => file.clone(),
                None => {
                    let cancel = self.cancel.clone();
                    let file = sound_at_speed(self.tools, project, item, key.1, cancel).await;
                    let file = file.map_err(|error| self.media_trouble(item, error))?;
                    // It was looked at before the graphics were rendered, and can have changed
                    // since then.
                    if is_counted(item) {
                        self.check_length(item, Some(self.count(item).await?))?;
                    }
                    files.insert(key, file.clone());
                    file
                }
            };
            if !is_counted(item) {
                let source = original(project, item);
                let breaks_off = whole::sound_breaks_off(
                    self.tools,
                    &source,
                    &file,
                    starts[&piece.media],
                    &piece.clip,
                    plan.frame_rate,
                    &self.cancel,
                );
                let breaks_off = breaks_off.await;
                if breaks_off.map_err(|error| self.media_trouble(item, error))? {
                    return Err(ExportError::FileCut {
                        name: name_of(item),
                    });
                }
            }
            voices.push(Voice {
                piece: piece.clone(),
                file,
            });
            let share = (index + 1) as f64 / all * SOUND_READY / 2.0;
            self.teller.tell(Progress::Combining(share));
        }

        let to = self.work.folder.join("sound");
        let (file, cancel) = (to.clone(), self.cancel.clone());
        blocking(move || mix(&plan, voices, &file, &cancel, |_| {})).await?;
        self.teller.tell(Progress::Combining(SOUND_READY));
        Ok(to)
    }

    /// Draws the picture, a stretch of the timeline at a time.
    async fn picture(
        &mut self,
        materials: &HashMap<Source, Material>,
    ) -> Result<Vec<(Range<Frames>, PathBuf)>, ExportError> {
        let graph_option = self.graph_option().await?;
        let mut done = Vec::new();
        for (index, stretch) in stretches(&self.plan, |source| &materials[&source])
            .into_iter()
            .enumerate()
        {
            let drawing = draw(&self.plan, &stretch, |source| &materials[&source]);
            let graph = self.work.folder.join(format!("{index}.txt"));
            let written = tokio::fs::write(&graph, drawing.graph).await;
            written.map_err(ExportError::in_project)?;
            let file = self.work.folder.join(format!("{index}.mp4"));

            let mut arguments = beginning();
            // Times are as in the files, wherever reading begins and whatever is read. Without
            // this, FFmpeg moves a stream that begins later than its file.
            arguments.extend(args(["-copyts"]));
            let cores = available_parallelism().map_or(1, |cores| cores.get());
            let threads = Threads::new(self.plan.pixels(), drawing.inputs.len(), cores);
            let drawers = threads.drawing.to_string();
            arguments.extend(args(["-filter_complex_threads", &drawers]));
            let readers = threads.reading.to_string();
            for input in drawing.inputs {
                arguments.extend(args(["-threads", &readers]));
                arguments.extend(input);
            }
            arguments.push(graph_option.into());
            arguments.push(file_argument(&graph));
            let length = stretch.end - stretch.start;
            arguments.extend(self.picture_arguments(length, threads));
            arguments.push(file_argument(&file));

            let (start, all) = (f64::from(stretch.start), f64::from(self.plan.length));
            let teller = &mut self.teller;
            let mut drawn = None;
            let mut reached = Reached::default();
            let hear = |line: &str| {
                reached.hear(line);
                if let Some(("frame", number)) = progress_in(line) {
                    drawn = Some(number);
                    let share = (start + number as f64) / all;
                    let share = SOUND_READY + share * (PICTURE_READY - SOUND_READY);
                    teller.tell(Progress::Combining(share));
                }
            };
            let full = ExportError::ProjectDiskFull;
            let drew = ffmpeg(self.tools, &arguments, &self.cancel, full, hear).await;
            if let Err(error) = drew {
                return Err(self.why_not_drawn(error).await);
            }
            for (input, need) in drawing.needs.iter().enumerate() {
                self.check_source(need, reached.inputs.get(&input), materials)?;
            }
            check_frames(drawn, length)?;
            done.push((stretch, file));
        }
        Ok(done)
    }

    /// Refuses a source that had no picture where one is shown. `reached` is its last frame that
    /// came.
    fn check_source(
        &self,
        need: &Need,
        reached: Option<&u64>,
        materials: &HashMap<Source, Material>,
    ) -> Result<(), ExportError> {
        let slack = match &materials[&need.source] {
            // An engine renders exactly what it is asked for.
            Material::Graphic { .. } => Some(0),
            Material::Video { video, .. } if video.is_mp4 => {
                Some(whole::slack(self.plan.frame_rate))
            }
            // For others it was looked at before, and how long their last picture stands is not
            // known for sure.
            Material::Video { .. } | Material::Picture { .. } => None,
        };
        let is_there = match (reached, slack) {
            (None, _) => false,
            (Some(reached), Some(slack)) => reached + slack >= need.last,
            (Some(_), None) => true,
        };
        if is_there {
            return Ok(());
        }
        let plan = &self.plan;
        Err(match need.source {
            Source::Media(id) => {
                let item = plan.media.iter().find(|item| item.id == id);
                let name = item.map(name_of).unwrap_or_default();
                ExportError::FileCut { name }
            }
            Source::Graphic(id) => {
                let graphic = plan.graphics.iter().find(|graphic| graphic.id == id);
                ExportError::Graphic {
                    name: graphic
                        .map(|graphic| graphic.name.clone())
                        .unwrap_or_default(),
                    reason: "Not all of it was drawn.".into(),
                }
            }
        })
    }

    /// The option that takes the filters from a file, so that they can be longer than what Windows
    /// allows for a command. FFmpeg 7 has a new one for it, and FFmpeg 9 no longer has the old.
    async fn graph_option(&self) -> Result<&'static str, ExportError> {
        let mut first = None;
        let asked = run_tool(
            &self.tools.ffmpeg,
            &args(["-version"]),
            self.cancel.clone(),
            |line| {
                first.get_or_insert_with(|| line.to_owned());
            },
        )
        .await;
        let failed = ExportError::Failed { code: None };
        asked.map_err(|error| ExportError::from_tool(error, failed))?;
        Ok(match first.as_deref().and_then(major_version) {
            Some(..7) => "-filter_complex_script",
            _ => "-/filter_complex",
        })
    }

    fn picture_arguments(&self, length: Frames, threads: Threads) -> Vec<OsString> {
        let rate = self.plan.frame_rate;
        // A frame that stands on its own every two seconds, for jumps in a player.
        let key_every = (2 * rate.num).div_ceil(rate.den).to_string();
        let mut arguments = args(["-map", "[out]", "-frames:v", &length.to_string()]);
        arguments.extend(args(["-fps_mode", "passthrough"]));
        arguments.extend(args(["-c:v", "libx264", "-preset", "medium", "-crf", "18"]));
        arguments.extend(args(["-threads", &threads.coding.to_string()]));
        arguments.extend(args(["-rc-lookahead", &threads.ahead.to_string()]));
        arguments.extend(args(["-profile:v", "high", "-pix_fmt", "yuv420p"]));
        arguments.extend(args(["-g", &key_every]));
        arguments.extend(args(["-color_range", "tv", "-colorspace", "bt709"]));
        arguments.extend(args(["-color_trc", "bt709", "-color_primaries", "bt709"]));
        arguments.extend(self.track_times());
        arguments.extend(args(["-f", "mp4"]));
        arguments
    }

    /// Each frame's time is then a whole number. The unit is as fine as FFmpeg makes it by itself.
    fn track_times(&self) -> Vec<OsString> {
        let rate = self.plan.frame_rate.num;
        let units = if rate < 1000 { rate * 1000 } else { rate };
        args(["-video_track_timescale", &units.to_string()])
    }

    /// Joins the stretches as they are, and adds the sound.
    async fn join(
        &mut self,
        stretches: &[(Range<Frames>, PathBuf)],
        sound: &Path,
    ) -> Result<(), ExportError> {
        let mut list = String::from("ffconcat version 1.0\n");
        for (stretch, file) in stretches {
            let at = |frame: Frames| micros_at(frame.into(), self.plan.frame_rate);
            let micros = at(stretch.end) - at(stretch.start);
            let file = file
                .to_str()
                .ok_or(ExportError::ProjectFolder(io::ErrorKind::InvalidFilename))?;
            list += &format!(
                "file 'file:{}'\nduration {}.{:06}\n",
                file.replace('\'', r"'\''"),
                micros / 1_000_000,
                micros % 1_000_000
            );
        }
        let list_file = self.work.folder.join("list.txt");
        let written = tokio::fs::write(&list_file, list).await;
        written.map_err(ExportError::in_project)?;

        let mut arguments = beginning();
        arguments.extend(args(["-protocol_whitelist", "file"]));
        arguments.extend(args(["-f", "concat", "-safe", "0", "-i"]));
        arguments.push(file_argument(&list_file));
        arguments.extend(args(["-protocol_whitelist", "file", "-f", "s16le"]));
        let samples = SAMPLE_RATE.to_string();
        arguments.extend(args(["-ar", &samples, "-ac", "2", "-i"]));
        arguments.push(file_argument(sound));
        arguments.extend(args(["-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy"]));
        arguments.extend(args(["-c:a", "aac", "-b:a", "320k", "-ar", &samples]));
        arguments.extend(args(["-map_metadata", "-1", "-map_chapters", "-1"]));
        arguments.extend(self.track_times());
        // Fine enough to say where the sound ends to the sample.
        arguments.extend(args(["-movie_timescale", &samples]));
        arguments.extend(args(["-movflags", "+faststart", "-f", "mp4"]));
        arguments.push(file_argument(&self.work.part));

        let length = self.plan.length;
        let micros = micros_at(length.into(), self.plan.frame_rate) as f64;
        let teller = &mut self.teller;
        let hear = |line: &str| {
            if let Some(("out_time_us", number)) = progress_in(line) {
                let share = (number as f64 / micros).min(1.0);
                // The end is told once the file is in its place.
                let share = PICTURE_READY + share * (0.999 - PICTURE_READY);
                teller.tell(Progress::Combining(share));
            }
        };
        let full = ExportError::TargetDiskFull;
        let joined = ffmpeg(self.tools, &arguments, &self.cancel, full, hear).await;
        let frames = match joined {
            Ok(()) => self.frames_in_part().await,
            Err(error) => Err(error),
        };
        match frames {
            Ok(frames) => check_frames(frames, length),
            Err(error) => Err(self.why_not_saved(error).await),
        }
    }

    /// FFmpeg only says that something went wrong. If a file is gone, that is why.
    async fn why_not_drawn(&self, error: ExportError) -> ExportError {
        if !matches!(error, ExportError::Failed { .. }) {
            return error;
        }
        let (plan, project, work) = (
            self.plan.clone(),
            self.places.project.clone(),
            self.work.clone(),
        );
        let looked = blocking(move || {
            fs::read_dir(&work.folder).map_err(ExportError::in_project)?;
            let mut media = plan.media.iter();
            let gone = media.find(|item| !original(&project, item).is_file());
            gone.map_or(Err(error), |item| {
                Err(ExportError::FileMissing {
                    name: name_of(item),
                })
            })
        });
        let looked: Result<(), _> = looked.await;
        looked.err().unwrap_or(ExportError::Failed { code: None })
    }

    /// The same for the place where the MP4 is written.
    async fn why_not_saved(&self, error: ExportError) -> ExportError {
        if !matches!(error, ExportError::Failed { .. }) {
            return error;
        }
        let work = self.work.clone();
        let looked = blocking(move || {
            fs::read_dir(&work.folder).map_err(ExportError::in_project)?;
            let part = fs::File::options().write(true).open(&work.part);
            part.map_err(ExportError::in_target)?;
            Err(error)
        });
        let looked: Result<(), _> = looked.await;
        looked.err().unwrap_or(ExportError::Failed { code: None })
    }

    /// How many frames the unfinished MP4 says it has.
    async fn frames_in_part(&self) -> Result<Option<u64>, ExportError> {
        let mut arguments = args(["-loglevel", "error", "-select_streams", "v:0"]);
        arguments.extend(args(["-show_entries", "stream=nb_frames"]));
        arguments.extend(args(["-of", "default=nk=1:nw=1", "-f", "mp4"]));
        arguments.push(file_argument(&self.work.part));
        let mut frames = None;
        let cancel = self.cancel.clone();
        let asked = run_tool(&self.tools.ffprobe, &arguments, cancel, |line| {
            frames = frames.or(line.trim().parse().ok());
        })
        .await;
        let failed = ExportError::Failed { code: None };
        asked.map_err(|error| ExportError::from_tool(error, failed))?;
        Ok(frames)
    }

    /// Gives the finished file its name.
    async fn put_in_place(&self) -> Result<(), ExportError> {
        let (work, to, cancel) = (
            self.work.clone(),
            self.places.to.clone(),
            self.cancel.clone(),
        );
        blocking(move || {
            let stop = || cancel.is_cancelled();
            let trouble = |error| match cancel.is_cancelled() {
                true => ExportError::Cancelled,
                false => ExportError::in_target(error),
            };
            sync(&work.part, stop).map_err(trouble)?;
            if cancel.is_cancelled() {
                return Err(ExportError::Cancelled);
            }
            check_protection(&to)?;
            let renamed = patiently(HELD, stop, || fs::rename(&work.part, &to));
            renamed.map_err(|error| {
                // What has the name can say more than the rename.
                match check_replacing(&to, Duration::ZERO) {
                    Err(why) if !cancel.is_cancelled() => why,
                    _ => trouble(error),
                }
            })
        })
        .await
    }
}

/// What kind of trouble the helper had, in our own words.
fn kind(error: &HelperError) -> &'static str {
    match error {
        HelperError::CannotStart(_) => "it could not be started",
        HelperError::TimedOut => "it did not answer in time",
        HelperError::Stopped { .. } => "it stopped",
        HelperError::Stuck => "it was stuck",
        HelperError::WrongProtocol { .. } => "it is of another version",
        HelperError::Remote { .. } => "it refused",
        HelperError::Cancelled | HelperError::NotStopped => "it was cancelled",
    }
}

/// Whether the import has found the length of an item by counting its samples.
fn is_counted(item: &MediaItem) -> bool {
    item.kind == MediaKind::Audio && item.length.is_some()
}

fn name_of(item: &MediaItem) -> String {
    let name = item.file.rsplit('/').next();
    name.unwrap_or(&item.file).to_owned()
}

/// Containers with an index are read from shortly before a moment.
async fn run_up(file: &Path) -> u64 {
    let file = file.to_owned();
    let begins = spawn_blocking(move || {
        let mut start = Vec::new();
        let read = fs::File::open(file).map(|file| io::Read::take(file, 12));
        read.and_then(|mut file| io::Read::read_to_end(&mut file, &mut start))
            .map(|_| start)
    });
    let start = begins.await.ok().and_then(Result::ok).unwrap_or_default();
    let is_mp4 = matches!(
        start.get(4..8),
        Some(b"ftyp" | b"moov" | b"mdat" | b"wide" | b"free" | b"skip")
    );
    let is_matroska = start.starts_with(b"\x1a\x45\xdf\xa3");
    let is_avi = start.starts_with(b"RIFF") && start.ends_with(b"AVI ");
    match is_mp4 || is_matroska || is_avi {
        true => RUN_UP,
        false => LONG_RUN_UP,
    }
}

/// Reads the 9 of `ffmpeg version 9.0.2-essentials_build`. A build between two versions has no
/// such number.
fn major_version(line: &str) -> Option<u32> {
    let version = line.strip_prefix("ffmpeg version ")?;
    let version = version.strip_prefix('n').unwrap_or(version);
    version.split(['.', '-', ' ']).next()?.parse().ok()
}

fn args<const N: usize>(texts: [&str; N]) -> Vec<OsString> {
    texts.map(OsString::from).into()
}

/// A path as FFmpeg takes it: whatever follows `file:` is the name, letter by letter.
fn file_argument(file: &Path) -> OsString {
    let mut argument = OsString::from("file:");
    argument.push(file);
    argument
}

/// What every call begins with.
fn beginning() -> Vec<OsString> {
    let mut arguments = args(["-hide_banner", "-nostdin", "-loglevel", "error"]);
    arguments.extend(args(["-nostats", "-progress", "pipe:1", "-y"]));
    arguments
}

/// Reads a line of FFmpeg's progress that holds a number.
fn progress_in(line: &str) -> Option<(&str, u64)> {
    let (name, number) = line.split_once('=')?;
    Some((name, number.trim().parse().ok()?))
}

/// Runs FFmpeg. `hear` gets each line that it prints, which is its progress and what the graph
/// tells. `full` is what a full disk means.
async fn ffmpeg(
    tools: &Tools,
    arguments: &[OsString],
    cancel: &CancellationToken,
    full: ExportError,
    hear: impl FnMut(&str) + Send,
) -> Result<(), ExportError> {
    let ran = run_tool(&tools.ffmpeg, arguments, cancel.clone(), hear);
    ran.await
        .map_err(|error| ExportError::from_tool(error, full))
}

/// A file with fewer frames than it should have is never handed out.
fn check_frames(found: Option<u64>, expected: Frames) -> Result<(), ExportError> {
    if found == Some(expected.into()) {
        return Ok(());
    }
    log::error!("FFmpeg wrote {found:?} frames, not {expected}.");
    Err(ExportError::Failed { code: None })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_version_of_ffmpeg_is_read() {
        for (line, expected) in [
            ("ffmpeg version 6.1.1-3ubuntu5 Copyright (c)", Some(6)),
            (
                "ffmpeg version 9.0.2-essentials_build-www.gyan.dev",
                Some(9),
            ),
            ("ffmpeg version n8.1 Copyright", Some(8)),
            ("ffmpeg version 10.0 Copyright", Some(10)),
            ("ffmpeg version N-120000-gabcdef Copyright", None),
            ("something else", None),
        ] {
            assert_eq!(major_version(line), expected, "{line}");
        }
    }

    #[test]
    fn progress_is_told_at_most_about_ten_times_a_second() {
        let mut told = Vec::new();
        let mut teller = Teller::new(|now| told.push(now));
        teller.tell(Progress::Rendering(0.0));
        for step in 1..=1000 {
            teller.tell(Progress::Rendering(f64::from(step) / 1000.0));
        }
        teller.tell(Progress::Combining(0.0));
        teller.tell(Progress::Combining(1.0));
        assert!(told.len() < 20, "{}", told.len());
        assert!(told.contains(&Progress::Rendering(1.0)));
        assert_eq!(told.last(), Some(&Progress::Combining(1.0)));
    }

    /// Each thread holds pictures, so a computer with many of them would need far more memory.
    #[test]
    fn a_strong_computer_takes_no_more_memory_than_there_is() {
        let threads = |size: (u32, u32), inputs, cores| {
            let (width, height) = size;
            let Threads {
                reading,
                drawing,
                coding,
                ahead,
            } = Threads::new(Size { width, height }, inputs, cores);
            (reading, drawing, coding, ahead)
        };
        let (full, tall, large) = ((1920, 1080), (1080, 1920), (3840, 2160));
        for size in [full, tall] {
            assert_eq!(threads(size, 1, 16), (8, 4, 12, 40));
            assert_eq!(threads(size, 3, 16), (2, 4, 12, 40));
            assert_eq!(threads(size, 20, 64), (1, 4, 12, 40));
            // As FFmpeg does by itself.
            assert_eq!(threads(size, 1, 4), (4, 4, 6, 40));
            assert_eq!(threads(size, 0, 1), (1, 1, 1, 40));
        }
        assert_eq!(threads(large, 3, 16), (1, 2, 4, 20));
        assert_eq!(threads(large, 3, 2), (1, 2, 3, 20));
    }
}
