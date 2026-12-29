//! Making and copying graphics. Changing their settings is an edit.

use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use mw_project::{
    Clip, ClipId, ClipSource, Disk, Edit, EditError, EditRequest, EngineRef, FORMAT_VERSION, Fit,
    FrameRate, Frames, Graphic, GraphicId, Setting, Track, TrackId, is_same_file, patiently,
};
use mw_runtime::{Helper, HelperError};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use tauri::{State, Wry};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::engines::{Engines, as_text, sentence};
use super::project::{CurrentProject, NewGraphic, ProjectHandle, ProjectState, in_background};
use crate::programs::Programs;

/// How long a new graphic takes to go away at the end of its clip. It never leaves by itself.
const FADE_OUT: Frames = 12;
const GRAPHIC_FILE: &str = "graphic.json";
/// How much of a file is copied between two looks at whether the project is still open.
const PIECE: usize = 1 << 20;

/// Something to start a graphic from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GraphicTemplate {
    /// The id of the engine it belongs to.
    pub engine: String,
    /// What `add_graphic` takes.
    pub id: String,
    /// The name people see.
    pub name: String,
    /// How long a graphic made from it is.
    // Exported as `i32` is, as `number`: see `SettingKind` in `mw-project`.
    #[specta(type = i32)]
    pub seconds: f64,
}

/// A track to make for a new graphic, as the edit `addTrack` makes one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct NewTrack {
    /// Its place in the list of tracks, where 0 is the back.
    pub index: u32,
    pub track: Track,
}

/// Where a new graphic goes.
#[derive(Clone)]
struct Place {
    track_id: TrackId,
    start: Frames,
    /// The track, if it is not there yet.
    new_track: Option<NewTrack>,
}

impl Place {
    /// The edits that put a graphic there.
    fn edits(&self, graphic_id: GraphicId, length: Frames) -> Vec<Edit> {
        let new_track = self.new_track.clone();
        let new_track = new_track.map(|NewTrack { index, track }| Edit::AddTrack { index, track });
        let clip = Edit::AddClip {
            track_id: self.track_id,
            clip: clip_with(graphic_id, self.start, length),
        };
        new_track.into_iter().chain([clip]).collect()
    }
}

/// What tests make graphics from. It is not for users.
const TEST_TEMPLATE: &str = "engine-test";

/// The disk as it is. Tests use another, which fails when they want it to.
struct RealDisk;

impl Disk for RealDisk {}

/// A template, and the version of the engine it is from.
struct Start {
    version: String,
    template: GraphicTemplate,
}

/// The parts of an engine's manifest that are used here.
#[derive(Deserialize)]
struct Manifest {
    id: String,
    version: String,
    templates: Vec<Listed>,
}

#[derive(Deserialize)]
struct Listed {
    id: String,
    name: String,
    seconds: f64,
}

/// What an engine says about a graphic's folder.
#[derive(Deserialize)]
struct Description {
    length: Option<Frames>,
    #[serde(default)]
    settings: Vec<Setting>,
    #[serde(default)]
    problems: Vec<Problem>,
}

#[derive(Deserialize)]
struct Problem {
    severity: String,
}

/// Every template of every engine that can be used.
async fn templates(programs: &Programs) -> Result<Vec<Start>, String> {
    let helper = programs.helper().await?;
    let engines = helper.request("engine/list", json!({})).await;
    let engines = engines.map_err(|error| told("engine/list", &error))?;
    let engines: Vec<Value> = serde_json::from_value(engines).map_err(|_| {
        log::error!("The list of engines could not be read");
        "The list of graphics could not be read.".to_owned()
    })?;
    let mut found = Vec::new();
    for (index, engine) in engines.into_iter().enumerate() {
        // One that cannot be used does not hide the others.
        let Ok(engine) = serde_json::from_value::<Manifest>(engine) else {
            log::warn!("What engine {index} says about itself could not be read");
            continue;
        };
        for Listed { id, name, seconds } in engine.templates {
            if id != TEST_TEMPLATE {
                found.push(Start {
                    version: engine.version.clone(),
                    template: GraphicTemplate {
                        engine: engine.id.clone(),
                        id,
                        name,
                        seconds,
                    },
                });
            }
        }
    }
    Ok(found)
}

async fn add(
    disk: &Arc<dyn Disk>,
    programs: &Programs,
    engines: &Engines,
    project: &ProjectHandle,
    template: &str,
    place: Place,
) -> Result<ProjectState, String> {
    let new_track = place.new_track.as_ref();
    if new_track.is_some_and(|new| new.track.id != place.track_id) {
        // Only a mistake in the window explains it.
        log::error!("A new graphic was not to go on the track that is made for it");
        return Err("That change could not be made.".into());
    }
    let from = templates(programs).await?.into_iter();
    let from = { from }.find(|from| from.template.id == template);
    let from = from.ok_or("There is no such graphic to start from.")?;
    make(disk, programs, engines, project, from, place).await
}

/// Makes a graphic and its clip. If that fails, or the project closes, nothing of it stays.
async fn make(
    disk: &Arc<dyn Disk>,
    programs: &Programs,
    engines: &Engines,
    project: &ProjectHandle,
    from: Start,
    place: Place,
) -> Result<ProjectState, String> {
    let Start { version, template } = from;
    let document = project.document();
    let frame_rate = document.project.frame_rate;
    let id = GraphicId(Uuid::new_v4());
    let request = move |name: &str, length| EditRequest {
        label: format!("Add {}", name.to_lowercase()),
        edits: place.edits(id, length),
    };

    // A place that is taken is refused before any work is done. The track can still change
    // meanwhile, so it is looked at again when the clip is added.
    let length = frames_in(template.seconds, frame_rate);
    let could_be = mw_project::apply(&document, &request(&template.name, length));
    could_be.map_err(|error| error.to_string())?;

    let context = engines.context(&programs.tools()?).await?;
    let helper = programs.helper().await?;
    let new = in_background({
        let (project, name) = (project.clone(), template.name.clone());
        move || project.new_graphic(&name)
    })
    .await?;
    let work = Work {
        helper: &helper,
        closed: project.closed(),
        engine: &template.engine,
        context,
    };
    let described = fill(&work, &new, &template.id, length, frame_rate).await;
    let (disk, closed) = (disk.clone(), project.closed());
    // If this fails, `new` is dropped here, which deletes its folder.
    in_background(move || {
        let (length, settings) = described?;
        let graphic = Graphic {
            format_version: FORMAT_VERSION,
            id,
            name: template.name,
            engine: EngineRef {
                id: template.engine,
                version,
            },
            length,
            settings,
            values: Default::default(),
            edited_by_hand: Default::default(),
        };
        let trouble = |error| trouble(&closed, "The graphic could not be made.", error);
        flush_files(&*disk, new.folder(), &closed).map_err(trouble)?;
        write_graphic(&*disk, new.folder(), &graphic).map_err(trouble)?;
        new.add(Some(&request(&graphic.name, length)))
    })
    .await
}

/// Has the engine write the files of a new graphic, and answers with its length and settings.
async fn fill(
    work: &Work<'_>,
    new: &NewGraphic,
    template: &str,
    length: Frames,
    frame_rate: FrameRate,
) -> Result<(Frames, Vec<Setting>), String> {
    let folder = as_text(new.folder())?;
    let request = json!({
        "folder": folder,
        "length": length,
        "frameRate": frame_rate,
        "template": template,
    });
    work.ask("engine/create", request).await?;
    let request = json!({ "folder": folder, "frameRate": frame_rate });
    let described = work.ask("engine/describe", request).await?;

    let failed = "The graphic could not be made.";
    let described: Description = serde_json::from_value(described).map_err(|_| {
        log::error!("What the engine says about a new graphic could not be read");
        failed
    })?;
    let mut problems = described.problems.iter();
    if problems.any(|problem| problem.severity == "error") {
        // What it says of a problem can be what a script of the graphic said, so nobody sees it.
        log::error!("The engine finds fault with the graphic it made");
        return Err(failed.into());
    }
    match described.length {
        Some(length) if length > 0 => Ok((length, described.settings)),
        _ => {
            log::error!("The engine does not know the length of the graphic it made");
            Err(failed.into())
        }
    }
}

/// Asks an engine to work on a project's files.
pub(super) struct Work<'a> {
    pub helper: &'a Helper,
    pub closed: CancellationToken,
    pub engine: &'a str,
    pub context: Value,
}

impl Work<'_> {
    /// Stops the work if the project closes. Once this has answered, the engine uses the files
    /// no more, so that they can be deleted.
    pub async fn ask(&self, method: &str, request: Value) -> Result<Value, String> {
        let params = json!({ "engine": self.engine, "ctx": self.context, "request": request });
        let mut job = self.helper.job(method, params);
        let is_closed = loop {
            tokio::select! {
                () = self.closed.cancelled() => break true,
                // There is none any more once the work has ended.
                progress = job.progress().recv() => if progress.is_none() { break false },
            }
        };
        if is_closed {
            job.cancel();
        }
        let answer = job.finished().await;
        if is_closed {
            if let Err(HelperError::NotStopped) = answer {
                log::warn!("{method} did not stop in time, so files of it may be left");
            }
            return Err(EditError::Closed.to_string());
        }
        answer.map_err(|error| told(method, &error))
    }
}

/// Logs why the helper could not do something, and answers with the sentence for the user.
fn told(method: &str, error: &HelperError) -> String {
    log::error!("{method} failed: {}", for_the_log(error));
    for_the_user(error)
}

/// What an engine says can quote the user's project, which the log may not hold.
pub(super) fn for_the_log(error: &HelperError) -> String {
    match error {
        HelperError::Remote { code, .. } => format!("it was refused with code {code}"),
        HelperError::Stopped { code, .. } => format!("the helper ended with code {code:?}"),
        // These have no words of their own.
        other => other.to_string(),
    }
}

pub(super) fn for_the_user(error: &HelperError) -> String {
    match error {
        // Engines answer with a sentence for the user.
        HelperError::Remote { message, .. } => message.clone(),
        other => other.to_string(),
    }
}

fn frames_in(seconds: f64, rate: FrameRate) -> Frames {
    let frames = (seconds * f64::from(rate.num) / f64::from(rate.den)).round();
    // A number that is too large becomes the largest there is.
    (frames as Frames).max(1)
}

fn clip_with(graphic_id: GraphicId, start: Frames, length: Frames) -> Clip {
    Clip {
        id: ClipId(Uuid::new_v4()),
        source: ClipSource::Graphic { graphic_id },
        start,
        length,
        trim_start: 0,
        speed_percent: 100,
        volume_percent: 100,
        fade_in: 0,
        fade_out: FADE_OUT.min(length),
        fit: Fit::default(),
        transition_in: None,
    }
}

/// Makes a copy that no clip uses yet. If that fails, or the project closes, nothing of it stays.
fn copy(disk: &dyn Disk, project: &ProjectHandle, id: GraphicId) -> Result<GraphicId, String> {
    let closed = project.closed();
    if closed.is_cancelled() {
        return Err(EditError::Closed.to_string());
    }
    let document = project.document();
    let original = document.graphics.get(&id).zip(project.graphic_folder(id));
    let (graphic, folder) = original.ok_or("This graphic is not in the project any more.")?;
    let trouble = |error| trouble(&closed, "The graphic could not be copied.", error);

    // The folders that lead there are looked at too: a link could lead out of the project.
    for folder in folder.parent().into_iter().chain([folder.as_path()]) {
        match fs::symlink_metadata(folder) {
            Ok(found) if found.is_dir() => {}
            Ok(_) => return Err(trouble(io::ErrorKind::PermissionDenied.into())),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Err(
                    "The graphic could not be copied. Its folder is not there any more.".into(),
                );
            }
            Err(error) => return Err(trouble(error)),
        }
    }
    let (files, links) = files_in(&folder).map_err(trouble)?;
    if links > 0 {
        log::warn!("{links} links in a graphic's folder were not copied");
    }

    let new = project.new_graphic(&graphic.name)?;
    for file in files {
        copy_file(
            disk,
            &folder.join(&file),
            &new.folder().join(&file),
            &closed,
        )
        .map_err(trouble)?;
    }
    // The file on the disk can be older than the graphic, so it is not the one to copy.
    let copied = Graphic {
        id: GraphicId(Uuid::new_v4()),
        ..graphic.clone()
    };
    write_graphic(disk, new.folder(), &copied).map_err(trouble)?;
    new.add(None)?;
    Ok(copied.id)
}

/// The files in a graphic's folder, from there, without its `graphic.json` and without links, and
/// how many links there are.
fn files_in(folder: &Path) -> io::Result<(Vec<PathBuf>, usize)> {
    // A save writes to the other two first.
    let is_its_own = |name: &str| {
        ["", ".new", ".newer"]
            .iter()
            .any(|end| is_same_file(name, &format!("{GRAPHIC_FILE}{end}")))
    };
    let mut files = Vec::new();
    let mut left_out = 0;
    let mut folders = vec![PathBuf::new()];
    while let Some(inside) = folders.pop() {
        for entry in fs::read_dir(folder.join(&inside))? {
            let entry = entry?;
            let path = inside.join(entry.file_name());
            // This is of the link itself, if it is one.
            let kind = entry.file_type()?;
            if kind.is_dir() {
                folders.push(path);
            } else if !kind.is_file() {
                left_out += 1;
            } else if !path.to_str().is_some_and(is_its_own) {
                files.push(path);
            }
        }
    }
    Ok((files, left_out))
}

/// Copies a file so that it is really on the disk. It is copied in pieces, as a video can be
/// large, and it stops with an error once the project has been closed.
fn copy_file(
    disk: &dyn Disk,
    from: &Path,
    to: &Path,
    closed: &CancellationToken,
) -> io::Result<()> {
    if let Some(folder) = to.parent() {
        fs::create_dir_all(folder)?;
    }
    let mut from = File::open(from)?;
    let mut copy = File::create_new(to)?;
    let mut piece = vec![0; PIECE];
    loop {
        go_on(closed)?;
        match from.read(&mut piece)? {
            0 => break,
            length => disk.write(&mut copy, &piece[..length])?,
        }
    }
    disk.flush(&copy)?;
    // Last, as a file that may not be written cannot be flushed on Windows.
    copy.set_permissions(from.metadata()?.permissions())
}

/// Waits until the files that an engine wrote are really on the disk.
fn flush_files(disk: &dyn Disk, folder: &Path, closed: &CancellationToken) -> io::Result<()> {
    let (files, _) = files_in(folder)?;
    for file in files {
        go_on(closed)?;
        let path = folder.join(file);
        let permissions = fs::metadata(&path)?.permissions();
        if cfg!(windows) && permissions.readonly() {
            // Windows flushes only a file that may be written.
            let mut writable = permissions.clone();
            #[expect(clippy::permissions_set_readonly_false, reason = "only on Windows")]
            writable.set_readonly(false);
            patiently(|| fs::set_permissions(&path, writable.clone()))?;
            disk.flush(&patiently(|| File::options().write(true).open(&path))?)?;
            patiently(|| fs::set_permissions(&path, permissions.clone()))?;
        } else {
            let mut options = File::options();
            options.read(true).write(cfg!(windows));
            disk.flush(&patiently(|| options.open(&path))?)?;
        }
    }
    Ok(())
}

fn go_on(closed: &CancellationToken) -> io::Result<()> {
    if closed.is_cancelled() {
        return Err(io::ErrorKind::Interrupted.into());
    }
    Ok(())
}

/// Writes the file that makes a folder a graphic, as a save writes it. All other files have to be
/// on the disk by then: a project may name the graphic from here on.
fn write_graphic(disk: &dyn Disk, folder: &Path, graphic: &Graphic) -> io::Result<()> {
    let mut text = serde_json::to_string_pretty(graphic)?;
    text.push('\n');
    let mut file = File::create_new(folder.join(GRAPHIC_FILE))?;
    disk.write(&mut file, text.as_bytes())?;
    disk.flush(&file)?;
    flush_folders(folder)
}

/// Makes the names of a graphic's files last through a power cut, and that of its folder. Windows
/// sees to that by itself, and does not let a folder be flushed.
fn flush_folders(graphic: &Path) -> io::Result<()> {
    if !cfg!(unix) {
        return Ok(());
    }
    // `graphics` may be new too, so its own name in the project's folder is flushed as well.
    let mut folders: Vec<PathBuf> = graphic.ancestors().take(3).map(Path::to_owned).collect();
    let mut inside = vec![graphic.to_owned()];
    while let Some(folder) = inside.pop() {
        for entry in fs::read_dir(folder)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                inside.push(entry.path());
                folders.push(entry.path());
            }
        }
    }
    for folder in folders {
        // Not every file system can do it.
        let _ = File::open(folder).and_then(|folder| folder.sync_all());
    }
    Ok(())
}

/// The sentence for the user when a step in making a graphic has failed.
fn trouble(closed: &CancellationToken, what: &str, error: io::Error) -> String {
    if closed.is_cancelled() {
        return EditError::Closed.to_string();
    }
    log::error!("{what} {:?}", error.kind());
    format!("{what} {}", sentence(&error))
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
}

#[tauri::command]
pub async fn graphic_templates(
    programs: State<'_, Arc<Programs>>,
) -> Result<Vec<GraphicTemplate>, String> {
    let found = templates(&programs).await?.into_iter();
    Ok(found.map(|from| from.template).collect())
}

/// Makes a graphic from a template and puts a clip with it on a track. With `new_track`, that
/// track is made first, and `track_id` has to be its id. All of it is one undo step.
#[tauri::command]
pub async fn add_graphic(
    template: String,
    track_id: TrackId,
    start: Frames,
    new_track: Option<NewTrack>,
    programs: State<'_, Arc<Programs>>,
    engines: State<'_, Arc<Engines>>,
    current: State<'_, Arc<CurrentProject>>,
) -> Result<ProjectState, String> {
    let project = current.get()?;
    let disk: Arc<dyn Disk> = Arc::new(RealDisk);
    let place = Place {
        track_id,
        start,
        new_track,
    };
    add(&disk, &programs, &engines, &project, &template, place).await
}

/// Makes a copy of a graphic, which no clip uses yet, and answers with the copy's id. It is not
/// an undo step. `setClipGraphic` then points a clip at the copy.
#[tauri::command]
pub async fn copy_graphic(
    graphic_id: GraphicId,
    current: State<'_, Arc<CurrentProject>>,
) -> Result<GraphicId, String> {
    let project = current.get()?;
    in_background(move || copy(&RealDisk, &project, graphic_id)).await
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    use mw_project::{Project, SettingValue, Track, TrackKind, parse_graphic};
    use mw_runtime::HelperConfig;
    use serde_json::json;
    use tempfile::TempDir;
    use tokio::task::JoinHandle;
    use tokio::time::{sleep, timeout};

    use super::*;
    use crate::commands::engines::tests::engines_in;
    use crate::commands::project::CurrentProject;
    use crate::helper_host::HelperHost;
    use crate::programs::Source;

    const PATIENCE: Duration = Duration::from_secs(20);
    /// How long the real engine may take, on a computer that is busy.
    const FOR_REAL: Duration = Duration::from_secs(60);
    const THIRTY: FrameRate = FrameRate { num: 30, den: 1 };

    /// Stands in for the helper, with two engines. `how.json` beside it says what goes wrong. It
    /// writes down each request in `asked.jsonl`, and answers one that is cancelled only once
    /// its work has stopped, as the real one does.
    const HELPER: &str = r#"
        import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        import { createInterface } from "node:readline";
        const beside = (name) => new URL(name, import.meta.url);
        const how = existsSync(beside("how.json")) ? JSON.parse(readFileSync(beside("how.json"))) : {};
        const send = (message) =>
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
        const engine = (id, version, templates) => ({ id, name: id, version, templates });
        const stop = new Map();
        const ENGINES = [
          engine("one", "0.3.0", [
            { id: "title", name: "Opening: title", seconds: 4 },
            { id: "flash", name: "Flash", seconds: 0.2 },
          ]),
          { id: "unfinished" },
          engine("two", "0.4.0", [
            { id: "engine-test", name: "Engine test", seconds: 3 },
            { id: "card", name: "End card", seconds: 2.5 },
          ]),
        ];
        const SETTINGS = [
          { id: "headline", label: "Headline", group: "text", type: "text", default: "Hello" },
          { id: "logo", label: "Logo", group: "other", type: "image", default: "" },
        ];
        const write = (folder, name, text) => {
          mkdirSync(join(folder, "src"), { recursive: true });
          writeFileSync(join(folder, "src", name), text);
        };
        const METHODS = {
          "helper/hello": () => ({ protocol: 1, helperVersion: "1", nodeVersion: "v1" }),
          "helper/ping": () => null,
          "engine/list": () => ENGINES,
          "engine/create": async ({ request }, id) => {
            const { folder, length } = request;
            write(folder, "index.html", String(length));
            if (how.create === "crash") process.exit(1);
            if (how.create === "refuse") throw new Error("The disk is full. Make some room on it.");
            if (how.create === "readonly") {
              write(folder, "theme.css", "/* " + "x".repeat(30) + " */");
              chmodSync(join(folder, "src", "theme.css"), 0o444);
            }
            // Not a folder: Windows has another error for one, and so another sentence.
            if (how.create === "block") writeFileSync(join(folder, "graphic.json"), "taken");
            if (how.create !== "slow") return null;
            await new Promise((done) => {
              const limit = setTimeout(done, how.takes ?? 60000);
              stop.set(id, () => { clearTimeout(limit); setTimeout(done, 400); });
            });
            // Whoever deletes the folder before this has ended finds it there again.
            write(folder, "late.html", "late");
            return null;
          },
          "engine/describe": ({ request }) => {
            if (how.describe) return how.describe;
            const length = Number(readFileSync(join(request.folder, "src", "index.html")));
            return { length, settings: SETTINGS, problems: [{ severity: "warning", message: "x" }] };
          },
        };
        const cancelled = new Set();
        createInterface({ input: process.stdin }).on("line", async (text) => {
          const { id, method, params } = JSON.parse(text);
          appendFileSync(beside("asked.jsonl"), text + "\n");
          if (method === "job/cancel") {
            cancelled.add(params.requestId);
            stop.get(params.requestId)?.();
            return;
          }
          try {
            const result = await METHODS[method](params, id);
            if (cancelled.has(id)) send({ id, error: { code: -32001, message: "cancelled" } });
            else send({ id, result });
          } catch (error) {
            send({ id, error: { code: -32603, message: error.message } });
          }
        });
    "#;

    struct Test {
        folder: TempDir,
        current: Arc<CurrentProject>,
        project: ProjectHandle,
        programs: Arc<Programs>,
        engines: Arc<Engines>,
        helper: JoinHandle<()>,
        disk: Arc<dyn Disk>,
    }

    impl Drop for Test {
        fn drop(&mut self) {
            // This ends the helper.
            self.helper.abort();
        }
    }

    impl Test {
        fn start(frame_rate: FrameRate, how: Value) -> Test {
            let folder = tempfile::tempdir().unwrap();
            fs::write(folder.path().join("helper.mjs"), HELPER).unwrap();
            fs::write(folder.path().join("how.json"), how.to_string()).unwrap();
            // Any files will do, as the helper only passes them on.
            let tool = folder.path().join("helper.mjs");
            Test::start_with(folder, frame_rate, tool.clone(), [&tool, &tool, &tool])
        }

        fn start_with(
            folder: TempDir,
            frame_rate: FrameRate,
            script: PathBuf,
            [chrome, ffmpeg, ffprobe]: [&Path; 3],
        ) -> Test {
            let (host, _) = HelperHost::new();
            let host = Arc::new(host);
            let named = [("", chrome), ("", ffmpeg), ("", ffprobe)];
            let source = Source::Named(named.map(|(name, path)| (name, Some(path.to_owned()))));
            let (programs, _) = Programs::new(host.clone(), source);
            let helper = tokio::spawn(async move {
                host.run(HelperConfig::new("node".into(), script)).await;
            });
            let current = CurrentProject::open_for_test(folder.path(), frame_rate);
            Test {
                project: current.get().unwrap(),
                current: Arc::new(current),
                programs: Arc::new(programs),
                engines: Arc::new(engines_in(folder.path())),
                helper,
                folder,
                disk: Arc::new(RealDisk),
            }
        }

        fn track(&self) -> TrackId {
            graphics_track(&self.project.document().project).id
        }

        async fn add(&self, template: &str, start: Frames) -> Result<ProjectState, String> {
            self.add_at(template, self.place(start)).await
        }

        /// A place on the track for graphics.
        fn place(&self, start: Frames) -> Place {
            Place {
                track_id: self.track(),
                start,
                new_track: None,
            }
        }

        async fn add_at(&self, template: &str, place: Place) -> Result<ProjectState, String> {
            let (programs, engines) = (&self.programs, &self.engines);
            let adding = add(
                &self.disk,
                programs,
                engines,
                &self.project,
                template,
                place,
            );
            timeout(PATIENCE, adding).await.expect("it should end")
        }

        /// What the helper was asked for, without greetings.
        fn asked(&self) -> Vec<Value> {
            let text = fs::read_to_string(self.folder.path().join("asked.jsonl")).unwrap();
            let asked = text.lines().map(|line| serde_json::from_str(line).unwrap());
            let is_work = |asked: &Value| asked["method"] != "helper/hello";
            asked.filter(is_work).collect()
        }

        fn asked_for(&self, method: &str) -> bool {
            self.asked().iter().any(|asked| asked["method"] == method)
        }

        /// The names of the folders in `graphics/`.
        fn folders(&self) -> Vec<String> {
            names_in(&self.project.folder().join("graphics"))
        }

        async fn wait_until(&self, what: impl Fn() -> bool) {
            let waiting = async {
                while !what() {
                    sleep(Duration::from_millis(20)).await;
                }
            };
            timeout(PATIENCE, waiting).await.expect("it should happen");
        }

        /// A graphic with more files than its page, whose text the user has changed since.
        async fn with_graphic(&self) -> (Graphic, PathBuf) {
            let state = self.add("title", 0).await.unwrap();
            let id = state.graphics[0].id;
            let folder = self.project.graphic_folder(id).unwrap();
            fs::create_dir_all(folder.join("src/parts")).unwrap();
            fs::write(folder.join("src/parts/graphic.json"), "a file of its own").unwrap();
            fs::write(folder.join("logo.png"), "a picture").unwrap();
            let headline = json!({ "label": "Change the headline", "edits": [{
                "type": "setGraphicValue", "graphicId": id, "settingId": "headline", "value": "New",
            }] });
            let headline = serde_json::from_value(headline).unwrap();
            let state = self.project.apply(&headline).unwrap();
            (state.graphics[0].clone(), folder)
        }
    }

    fn graphics_track(project: &Project) -> &Track {
        let mut tracks = project.tracks.iter();
        tracks
            .find(|track| track.kind == TrackKind::Graphics)
            .unwrap()
    }

    fn names_in(folder: &Path) -> Vec<String> {
        let entries = fs::read_dir(folder).into_iter().flatten();
        let mut names: Vec<String> = entries
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn the_templates_of_every_engine_are_listed_in_order() {
        // One of the three engines does not say what it has, and one has a template for tests.
        let test = Test::start(THIRTY, json!({}));
        let found = templates(&test.programs).await.unwrap();
        let found: Vec<_> = found.into_iter().map(|from| from.template).collect();
        let template = |engine: &str, id: &str, name: &str, seconds| GraphicTemplate {
            engine: engine.into(),
            id: id.into(),
            name: name.into(),
            seconds,
        };
        assert_eq!(
            found,
            [
                template("one", "title", "Opening: title", 4.0),
                template("one", "flash", "Flash", 0.2),
                template("two", "card", "End card", 2.5),
            ]
        );
    }

    #[tokio::test]
    async fn a_new_graphic_comes_with_its_clip_in_one_undo_step() {
        let test = Test::start(THIRTY, json!({}));
        let state = test.add("card", 40).await.unwrap();
        let [graphic] = &state.graphics[..] else {
            panic!("{:?}", state.graphics)
        };
        assert_eq!((graphic.name.as_str(), graphic.length), ("End card", 75));
        assert_eq!(graphic.engine.id, "two");
        assert_eq!(graphic.engine.version, "0.4.0");
        let ids: Vec<_> = graphic.settings.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["headline", "logo"]);
        assert!(graphic.values.is_empty() && graphic.edited_by_hand.is_empty());

        let [clip] = &graphics_track(&state.project).clips[..] else {
            panic!("{:?}", state.project.tracks)
        };
        let source = ClipSource::Graphic {
            graphic_id: graphic.id,
        };
        assert_eq!(clip.source, source);
        assert_eq!((clip.start, clip.length), (40, 75));
        assert_eq!((clip.fade_in, clip.fade_out), (0, 12));
        assert_eq!((clip.speed_percent, clip.volume_percent), (100, 100));

        // The file is as a save would write it.
        assert_eq!(test.folders(), ["End card"]);
        let folder = test.project.folder().join("graphics").join("End card");
        assert_eq!(names_in(&folder), ["graphic.json", "src"]);
        let text = fs::read_to_string(folder.join("graphic.json")).unwrap();
        assert_eq!(parse_graphic(&text).unwrap(), *graphic);
        assert!(text.ends_with("}\n") && text.contains("\n  \"id\""));

        // What the engine was asked, and what it was lent.
        let asked = test.asked();
        let methods: Vec<_> = asked.iter().map(|asked| &asked["method"]).collect();
        assert_eq!(methods, ["engine/list", "engine/create", "engine/describe"]);
        let request = json!({
            "folder": folder,
            "length": 75,
            "frameRate": { "num": 30, "den": 1 },
            "template": "card",
        });
        assert_eq!(asked[1]["params"]["engine"], "two");
        assert_eq!(asked[1]["params"]["request"], request);
        assert_eq!(
            asked[1]["params"]["ctx"]["workDir"],
            json!(test.folder.path().join("work"))
        );
        assert_eq!(asked[2]["params"]["ctx"], asked[1]["params"]["ctx"]);

        assert_eq!(state.undo.as_deref(), Some("Add end card"));
        let state = test.project.undo().unwrap();
        assert_eq!((state.graphics.len(), state.undo), (0, None));
        assert!(graphics_track(&state.project).clips.is_empty());
    }

    /// Frame 40 of a new track at this place among the others.
    fn on_a_new_track(index: u32) -> Place {
        let track_id = TrackId(Uuid::new_v4());
        let track = json!({
            "id": track_id, "kind": "graphics", "name": "Graphics 2", "clips": [],
        });
        Place {
            track_id,
            start: 40,
            new_track: Some(NewTrack {
                index,
                track: serde_json::from_value(track).unwrap(),
            }),
        }
    }

    #[tokio::test]
    async fn a_new_graphic_can_bring_its_track_in_the_same_undo_step() {
        let test = Test::start(THIRTY, json!({}));
        let before = test.project.document().project.clone();
        let place = on_a_new_track(1);
        let state = test.add_at("card", place.clone()).await.unwrap();
        let track = &state.project.tracks[1];
        assert_eq!(
            (track.id, track.name.as_str()),
            (place.track_id, "Graphics 2")
        );
        assert_eq!((track.clips.len(), track.clips[0].start), (1, 40));
        assert_eq!(state.project.tracks.len(), before.tracks.len() + 1);

        assert_eq!(state.undo.as_deref(), Some("Add end card"));
        let undone = test.project.undo().unwrap();
        assert_eq!((undone.project, undone.undo), (before, None));
        assert_eq!(test.project.redo().unwrap().project, state.project);
    }

    #[tokio::test]
    async fn a_new_track_that_is_refused_is_refused_before_any_work_is_done() {
        let test = Test::start(THIRTY, json!({}));
        let before = test.project.document().project.clone();
        let too_high = on_a_new_track(before.tracks.len() as u32 + 1);
        let mut another = on_a_new_track(0);
        another.track_id = test.track();
        let mut taken = on_a_new_track(0);
        taken.track_id = test.track();
        taken.new_track.as_mut().unwrap().track.id = test.track();
        for (place, sentence) in [
            (too_high, "There is no such place for a track."),
            // The clip would go on a track that is there already.
            (another, "That change could not be made."),
            (taken, "This id is used more than once."),
        ] {
            assert_eq!(test.add_at("title", place).await.unwrap_err(), sentence);
        }
        assert!(!test.asked_for("engine/create"));
        assert_eq!(test.folders(), [""; 0]);
        assert_eq!(test.project.document().project, before);
    }

    #[tokio::test]
    async fn a_graphic_that_cannot_be_made_leaves_no_track() {
        for how in [
            json!({ "create": "refuse" }),
            json!({ "describe": { "length": -5 } }),
        ] {
            let test = Test::start(THIRTY, how);
            let before = test.project.document().project.clone();
            test.add_at("title", on_a_new_track(0)).await.unwrap_err();
            assert_eq!(test.project.document().project, before);
            assert_eq!(test.project.undo().unwrap().undo, None);
            assert_eq!(test.folders(), [""; 0]);
        }
    }

    #[tokio::test]
    async fn the_length_is_in_frames_of_the_project() {
        let rate = FrameRate {
            num: 30000,
            den: 1001,
        };
        let test = Test::start(rate, json!({}));
        // 4 seconds are 119.88 frames, and a fifth of a second 5.99.
        let state = test.add("title", 0).await.unwrap();
        assert_eq!(state.graphics[0].length, 120);
        // The second lasts shorter than a fade.
        let state = test.add("flash", 120).await.unwrap();
        let clip = &graphics_track(&state.project).clips[1];
        assert_eq!((clip.start, clip.length, clip.fade_out), (120, 6, 6));
        let asked = test.asked();
        assert_eq!(
            asked[1]["params"]["request"]["frameRate"],
            json!({ "num": 30000, "den": 1001 })
        );
    }

    #[tokio::test]
    async fn a_taken_place_is_refused_before_any_work_is_done() {
        let test = Test::start(THIRTY, json!({}));
        let before = test.add("title", 100).await.unwrap();
        let asked = test.asked().len();
        for start in [100, 1, 219] {
            assert_eq!(
                test.add("title", start).await.unwrap_err(),
                "This clip overlaps another."
            );
        }
        assert_eq!(
            test.add("banner", 0).await.unwrap_err(),
            "There is no such graphic to start from."
        );
        let mut nowhere = test.place(0);
        nowhere.track_id = TrackId(Uuid::new_v4());
        assert_eq!(
            test.add_at("title", nowhere).await.unwrap_err(),
            "What you tried to change is no longer there."
        );
        // Only the templates were looked up.
        let methods = test.asked().split_off(asked);
        assert!(methods.iter().all(|asked| asked["method"] == "engine/list"));
        assert_eq!(test.folders(), ["Opening- title"]);
        assert_eq!(test.project.document().project, before.project);
        // Right behind it there is room.
        test.add("flash", 220).await.unwrap();
    }

    #[tokio::test]
    async fn a_place_that_is_taken_meanwhile_is_refused_too() {
        let test = Test::start(THIRTY, json!({ "create": "slow", "takes": 500 }));
        let track = test.track();
        let meanwhile = async {
            test.wait_until(|| !test.folders().is_empty()).await;
            let clip = json!({
                "id": Uuid::new_v4(), "start": 50, "length": 10,
                "source": { "type": "graphic", "graphicId": Uuid::new_v4() },
            });
            let edit = json!({ "type": "addClip", "trackId": track, "clip": clip });
            let request = json!({ "label": "Add", "edits": [edit] });
            let request = serde_json::from_value(request).unwrap();
            test.project.apply(&request).unwrap()
        };
        let (added, state) = tokio::join!(test.add("title", 0), meanwhile);
        assert_eq!(added.unwrap_err(), "This clip overlaps another.");
        assert_eq!(test.project.document().project, state.project);
        assert_eq!(test.folders(), [""; 0]);
    }

    #[tokio::test]
    async fn work_that_fails_leaves_nothing_and_says_so_plainly() {
        let fault = |message: &str| json!({ "severity": "error", "message": message });
        let broken = json!({ "settings": [], "problems": [fault("It is empty.")] });
        for (how, sentence) in [
            // What an engine answers is a sentence already.
            (
                json!({ "create": "refuse" }),
                "The disk is full. Make some room on it.",
            ),
            (
                json!({ "create": "crash" }),
                "The video engine stopped unexpectedly.",
            ),
            (
                json!({ "create": "block" }),
                "The graphic could not be made. The disk reported an error.",
            ),
            (
                json!({ "describe": broken }),
                "The graphic could not be made.",
            ),
            (
                json!({ "describe": { "length": 90, "settings": [], "problems": [fault("Bad.")] } }),
                "The graphic could not be made.",
            ),
            (
                json!({ "describe": { "length": -5 } }),
                "The graphic could not be made.",
            ),
        ] {
            let test = Test::start(THIRTY, how.clone());
            let refusal = test.add("title", 0).await.unwrap_err();
            assert_eq!(refusal, sentence, "{how}");
            assert_eq!(test.folders(), [""; 0], "{how}");
            let document = test.project.document();
            assert!(document.graphics.is_empty(), "{how}");
            assert!(graphics_track(&document.project).clips.is_empty(), "{how}");
        }
    }

    #[tokio::test]
    async fn closing_the_project_stops_the_work_and_leaves_nothing() {
        let test = Test::start(THIRTY, json!({ "create": "slow" }));
        let current = test.current.clone();
        let closing = async {
            test.wait_until(|| !test.folders().is_empty()).await;
            in_background(move || current.close()).await.unwrap();
        };
        let (added, ()) = tokio::join!(test.add("title", 0), closing);
        assert_eq!(added.unwrap_err(), "The project has been closed.");
        assert!(test.asked_for("job/cancel"));
        // The engine wrote one more file after it was told to stop. If the folder had been
        // deleted before that, it would be there again by now.
        sleep(Duration::from_millis(600)).await;
        assert_eq!(test.folders(), [""; 0]);

        let id = GraphicId(Uuid::new_v4());
        assert_eq!(
            copy(&*test.disk, &test.project, id).unwrap_err(),
            "The project has been closed."
        );
    }

    #[tokio::test]
    async fn a_copy_has_the_files_and_the_values_of_now_and_an_id_of_its_own() {
        let test = Test::start(THIRTY, json!({}));
        let (original, folder) = test.with_graphic().await;
        // What a save under way leaves beside the file is not the graphic's.
        fs::write(folder.join("graphic.json.new"), "half").unwrap();
        let undo = Some("Change the headline".to_owned());

        let id = copy(&*test.disk, &test.project, original.id).unwrap();
        let state = test.project.apply(&EditRequest {
            label: String::new(),
            edits: Vec::new(),
        });
        let state = state.unwrap();
        assert_eq!(state.undo, undo, "a copy is no undo step");
        assert_eq!(state.graphics.len(), 2);
        let copied = &test.project.document().graphics[&id];
        assert_ne!(id, original.id);
        assert_eq!(copied.values["headline"], SettingValue::Text("New".into()));
        let as_original = Graphic {
            id: original.id,
            ..copied.clone()
        };
        assert_eq!(as_original, original);

        let copy_folder = test.project.graphic_folder(id).unwrap();
        assert_eq!(test.folders(), ["Opening- title", "Opening- title 2"]);
        assert_eq!(names_in(&copy_folder), ["graphic.json", "logo.png", "src"]);
        let text = fs::read_to_string(copy_folder.join("graphic.json")).unwrap();
        assert_eq!(parse_graphic(&text).unwrap(), *copied);
        for file in ["logo.png", "src/index.html", "src/parts/graphic.json"] {
            let read = |folder: &Path| fs::read(folder.join(file)).unwrap();
            assert_eq!(read(&copy_folder), read(&folder), "{file}");
        }

        let missing = GraphicId(Uuid::new_v4());
        assert_eq!(
            copy(&*test.disk, &test.project, missing).unwrap_err(),
            "This graphic is not in the project any more."
        );
        fs::remove_dir_all(&folder).unwrap();
        assert_eq!(
            copy(&*test.disk, &test.project, original.id).unwrap_err(),
            "The graphic could not be copied. Its folder is not there any more."
        );
        assert_eq!(test.folders(), ["Opening- title 2"]);
    }

    /// Tells what is written and flushed, and does something at each.
    struct Watched<F> {
        /// The length of each file as it was flushed.
        flushed: Mutex<Vec<u64>>,
        /// Given how many were flushed before, and how many pieces were written.
        at_flush: F,
        written: AtomicUsize,
        at_write: Box<dyn Fn() + Send + Sync>,
    }

    impl<F: Fn(usize) -> io::Result<()> + Send + Sync> Disk for Watched<F> {
        fn write(&self, file: &mut File, bytes: &[u8]) -> io::Result<()> {
            self.written.fetch_add(1, Ordering::SeqCst);
            (self.at_write)();
            file.write_all(bytes)
        }

        fn flush(&self, file: &File) -> io::Result<()> {
            let mut flushed = self.flushed.lock().unwrap();
            (self.at_flush)(flushed.len())?;
            flushed.push(file.metadata()?.len());
            // On Windows this needs a file that may be written.
            file.sync_all()
        }
    }

    fn watched<F: Fn(usize) -> io::Result<()> + Send + Sync>(at_flush: F) -> Arc<Watched<F>> {
        Arc::new(Watched {
            flushed: Mutex::default(),
            at_flush,
            written: AtomicUsize::new(0),
            at_write: Box::new(|| {}),
        })
    }

    /// The length of every file in a folder and those in it, the shortest first.
    fn lengths_in(folder: &Path) -> Vec<u64> {
        let mut lengths = Vec::new();
        for entry in fs::read_dir(folder).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_dir() {
                lengths.extend(lengths_in(&entry.path()));
            } else {
                lengths.push(entry.metadata().unwrap().len());
            }
        }
        lengths.sort();
        lengths
    }

    /// Otherwise a power cut leaves a project that names a graphic whose files are empty.
    #[tokio::test]
    async fn every_file_is_on_the_disk_before_the_project_names_the_graphic() {
        let mut test = Test::start(THIRTY, json!({ "create": "readonly" }));
        let expect_flushed = |flushed: &Mutex<Vec<u64>>, folder: &Path| {
            let mut flushed = std::mem::take(&mut *flushed.lock().unwrap());
            let file = fs::metadata(folder.join(GRAPHIC_FILE)).unwrap().len();
            assert_eq!(flushed.last(), Some(&file), "graphic.json comes last");
            flushed.sort();
            assert_eq!(flushed, lengths_in(folder));
        };
        let disk = watched(|_| Ok(()));
        test.disk = disk.clone();
        let (original, folder) = test.with_graphic().await;
        // The two that were put there later are not of its making.
        let flushed = disk.flushed.lock().unwrap().clone();
        assert_eq!(flushed.len(), 3, "{flushed:?}");
        for file in ["src/index.html", "src/theme.css"] {
            let length = fs::metadata(folder.join(file)).unwrap().len();
            assert!(flushed[..2].contains(&length), "{file}: {flushed:?}");
        }
        disk.flushed.lock().unwrap().clear();

        let id = copy(&*test.disk, &test.project, original.id).unwrap();
        let copied = test.project.graphic_folder(id).unwrap();
        expect_flushed(&disk.flushed, &copied);
        let theme = fs::metadata(copied.join("src/theme.css")).unwrap();
        assert!(theme.permissions().readonly(), "a copy is as the original");
    }

    #[tokio::test]
    async fn a_file_that_cannot_be_flushed_leaves_nothing() {
        let mut test = Test::start(THIRTY, json!({}));
        let (original, _) = test.with_graphic().await;
        let before = test.folders();
        // Some of the files are there by then.
        test.disk = watched(|before| match before {
            0 => Ok(()),
            _ => Err(io::ErrorKind::StorageFull.into()),
        });
        assert_eq!(
            test.add("card", 200).await.unwrap_err(),
            "The graphic could not be made. The disk is full. Make some room on it."
        );
        test.disk = watched(|before| match before {
            0 => Ok(()),
            _ => Err(io::ErrorKind::StorageFull.into()),
        });
        assert_eq!(
            copy(&*test.disk, &test.project, original.id).unwrap_err(),
            "The graphic could not be copied. The disk is full. Make some room on it."
        );
        assert_eq!(test.folders(), before);
        assert_eq!(test.project.document().graphics.len(), 1);
    }

    #[tokio::test]
    async fn closing_the_project_stops_the_copy_of_a_large_file() {
        let test = Test::start(THIRTY, json!({}));
        let (original, folder) = test.with_graphic().await;
        for file in ["logo.png", "src/index.html", "src/parts/graphic.json"] {
            fs::remove_file(folder.join(file)).unwrap();
        }
        let film = File::create(folder.join("src/film.mp4")).unwrap();
        film.set_len(50_000_000).unwrap();
        let before = test.folders();
        let closed = test.project.closed();
        let disk = Watched {
            flushed: Mutex::default(),
            at_flush: |_| Ok(()),
            written: AtomicUsize::new(0),
            at_write: Box::new(move || closed.cancel()),
        };
        assert_eq!(
            copy(&disk, &test.project, original.id).unwrap_err(),
            "The project has been closed."
        );
        assert_eq!(disk.written.load(Ordering::SeqCst), 1);
        assert_eq!(test.folders(), before);
    }

    /// As a virus scanner does with a file that was just written.
    #[cfg(windows)]
    #[test]
    fn files_that_another_program_holds_for_a_moment_are_flushed() {
        use std::os::windows::fs::OpenOptionsExt;

        let folder = tempfile::tempdir().unwrap();
        for readonly in [false, true] {
            let file = folder.path().join(format!("{readonly}.html"));
            fs::write(&file, "page").unwrap();
            let mut permissions = fs::metadata(&file).unwrap().permissions();
            permissions.set_readonly(readonly);
            fs::set_permissions(&file, permissions).unwrap();
            let held = File::options().read(true).share_mode(0).open(&file);
            let held = held.unwrap();
            let letting_go = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(300));
                drop(held);
            });
            flush_files(&RealDisk, folder.path(), &CancellationToken::new()).unwrap();
            letting_go.join().unwrap();
            assert_eq!(
                fs::metadata(&file).unwrap().permissions().readonly(),
                readonly
            );
        }
    }

    /// A link to a folder. On Windows a junction, which needs no special right.
    fn link(to: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(to, link).unwrap();
        #[cfg(windows)]
        {
            let mut command = std::process::Command::new("cmd");
            command.args(["/c", "mklink", "/J"]).arg(link).arg(to);
            assert!(command.output().unwrap().status.success());
        }
    }

    #[tokio::test]
    async fn a_copy_follows_no_links() {
        let test = Test::start(THIRTY, json!({}));
        let (original, folder) = test.with_graphic().await;
        let outside = test.folder.path().join("private");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("diary.txt"), "secret").unwrap();
        link(&outside, &folder.join("src").join("more"));
        #[cfg(unix)]
        link(&outside.join("diary.txt"), &folder.join("src/diary.txt"));

        let id = copy(&*test.disk, &test.project, original.id).unwrap();
        let copy_folder = test.project.graphic_folder(id).unwrap();
        assert_eq!(names_in(&copy_folder.join("src")), ["index.html", "parts"]);

        // Nor when the graphic's folder itself has become one.
        let moved = test.folder.path().join("moved");
        fs::rename(&folder, &moved).unwrap();
        link(&moved, &folder);
        let before = test.folders();
        assert_eq!(
            copy(&*test.disk, &test.project, original.id).unwrap_err(),
            "The graphic could not be copied. MotionWright may not change this folder, or another \
             program is using it."
        );
        assert_eq!(test.folders(), before);
        assert!(moved.join("graphic.json").is_file());
    }

    #[test]
    fn what_an_engine_said_is_told_and_not_logged() {
        let error = HelperError::Remote {
            code: -32603,
            message: "The headline \"Merger\" is too long.".into(),
        };
        assert_eq!(for_the_log(&error), "it was refused with code -32603");
        assert_eq!(for_the_user(&error), "The headline \"Merger\" is too long.");
        let error = HelperError::Stopped {
            code: Some(1),
            last_log: "Merger".into(),
        };
        assert!(!for_the_log(&error).contains("Merger"));
        assert!(!for_the_user(&error).contains("Merger"));
    }

    /// With the real helper and HyperFrames, run from their source, and the real Chrome. This has
    /// the fonts that the app ships.
    fn start_for_real(rate: FrameRate) -> Test {
        let packages = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages");
        let packages = std::path::absolute(packages).unwrap();
        // The engine tests know where to look for Chrome and FFmpeg.
        let find = r#"
            const { pathToFileURL } = await import("node:url");
            const { testContext } = await import(pathToFileURL(process.argv[1]).href);
            const { chromePath, ffmpegPath, ffprobePath } = testContext();
            console.log(JSON.stringify([chromePath, ffmpegPath, ffprobePath]));
        "#;
        let mut node = std::process::Command::new("node");
        node.args(["--input-type=module", "-e", find]);
        let found = node.arg(packages.join("engine-api/src/test-tools.ts"));
        let found = found.output().unwrap();
        let tools: [PathBuf; 3] = serde_json::from_slice(&found.stdout)
            .unwrap_or_else(|_| panic!("{}", String::from_utf8_lossy(&found.stderr)));

        let script = packages.join("helper/src/main.ts");
        let folder = tempfile::tempdir().unwrap();
        let shipped = packages.join("engine-hyperframes/fonts");
        for font in files_in(&shipped).unwrap().0 {
            let copied = folder.path().join("fonts").join(&font);
            fs::create_dir_all(copied.parent().unwrap()).unwrap();
            fs::copy(shipped.join(font), copied).unwrap();
        }
        let [chrome, ffmpeg, ffprobe] = &tools;
        Test::start_with(folder, rate, script, [chrome, ffmpeg, ffprobe])
    }

    /// Makes each starter graphic as the window does, and draws a frame of it.
    async fn offers_the_starter_graphics(rate: FrameRate, lengths: [Frames; 4]) {
        let test = start_for_real(rate);
        let listed = templates(&test.programs).await.unwrap();
        let listed: Vec<_> = { listed.iter() }
            .map(|from| (&*from.template.id, &*from.template.name))
            .collect();
        let starters = [
            ("opening-title", "Opening title"),
            ("name-label", "Name label"),
            ("call-out", "Call-out"),
            ("end-card", "End card"),
        ];
        assert_eq!(listed, starters);

        let (programs, engines) = (&test.programs, &test.engines);
        let context = engines.context(&programs.tools().unwrap()).await.unwrap();
        assert_eq!(context["fontsDir"], json!(test.folder.path().join("fonts")));
        let mut without_fonts = context.clone();
        without_fonts["fontsDir"] = json!(test.folder.path().join("empty"));
        fs::create_dir(test.folder.path().join("empty")).unwrap();
        let helper = programs.helper().await.unwrap();

        let mut start = 0;
        for ((id, name), length) in starters.into_iter().zip(lengths) {
            let (disk, project) = (&test.disk, &test.project);
            let adding = add(disk, programs, engines, project, id, test.place(start));
            let state = timeout(FOR_REAL, adding).await.unwrap().unwrap();
            assert_eq!(state.problems, [], "{id}");
            let clip = graphics_track(&state.project).clips.last().unwrap();
            assert_eq!((clip.start, clip.length), (start, length), "{id}");
            start += length;

            let ClipSource::Graphic { graphic_id } = clip.source else {
                panic!("{id} is not a graphic");
            };
            let mut graphics = state.graphics.iter();
            let graphic = graphics.find(|graphic| graphic.id == graphic_id).unwrap();
            assert_eq!((&*graphic.name, graphic.length), (name, length));

            // The same frame twice with the fonts of the app, and once with the computer's.
            let mut stills = Vec::new();
            for context in [&context, &context, &without_fonts] {
                let output = test
                    .folder
                    .path()
                    .join(format!("{id} {}.png", stills.len()));
                let request = json!({
                    "folder": project.graphic_folder(graphic_id).unwrap(),
                    "projectFolder": project.folder(),
                    "values": {},
                    "size": { "width": 640, "height": 360 },
                    "frameRate": rate,
                    "frame": length / 2,
                    "output": output,
                });
                let params = json!({ "engine": "hyperframes", "ctx": context, "request": request });
                let drawing = helper.request("engine/still", params);
                timeout(FOR_REAL, drawing).await.unwrap().unwrap();
                stills.push(fs::read(output).unwrap());
            }
            assert!(stills[0] == stills[1], "{id} is drawn the same each time");
            assert!(stills[0] != stills[2], "{id} is in the computer's font");
        }
    }

    #[tokio::test]
    async fn the_starter_graphics_are_offered_at_30_frames_a_second() {
        offers_the_starter_graphics(THIRTY, [120, 120, 90, 120]).await;
    }

    #[tokio::test]
    async fn the_starter_graphics_are_offered_at_23_976_frames_a_second() {
        let rate = FrameRate {
            num: 24000,
            den: 1001,
        };
        // 95.904 and 71.928 frames.
        offers_the_starter_graphics(rate, [96, 96, 72, 96]).await;
    }

    #[tokio::test]
    async fn the_real_engine_makes_a_graphic() {
        let test = start_for_real(FrameRate {
            num: 30000,
            den: 1001,
        });
        // This template is never listed, so it is asked for by hand.
        let from = Start {
            version: "0.1.0".into(),
            template: GraphicTemplate {
                engine: "hyperframes".into(),
                id: "engine-test".into(),
                name: "Engine test".into(),
                seconds: 3.0,
            },
        };
        let (programs, engines) = (&test.programs, &test.engines);
        let making = make(
            &test.disk,
            programs,
            engines,
            &test.project,
            from,
            test.place(7),
        );
        let state = timeout(FOR_REAL, making).await.unwrap();
        let state = state.unwrap();
        let graphic = &state.graphics[0];
        // 89.91 frames.
        assert_eq!((graphic.length, graphic.settings.len()), (90, 9));
        assert_eq!(
            graphic.value("headline"),
            Some(SettingValue::Text("Hello".into()))
        );
        assert_eq!(state.problems, []);
        let clip = &graphics_track(&state.project).clips[0];
        assert_eq!((clip.start, clip.length, clip.fade_out), (7, 90, 12));
        // Nothing of the work is left, and the folder has only what belongs in it.
        assert!(names_in(&test.folder.path().join("work")).is_empty());
        let folder = test.project.graphic_folder(graphic.id).unwrap();
        assert_eq!(names_in(&folder), ["graphic.json", "src"]);

        let id = copy(&*test.disk, &test.project, graphic.id).unwrap();
        let copied = test.project.graphic_folder(id).unwrap();
        assert!(copied.join("src/index.html").is_file());
    }
}
