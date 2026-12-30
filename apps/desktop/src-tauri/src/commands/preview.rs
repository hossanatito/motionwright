//! Showing graphics in the preview: live at first, then as they will be exported.

//!
//! Each graphic near the playhead has a live page, which the preview server gives to the window,
//! and is rendered into the project's cache, one graphic at a time.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use mw_project::{
    EditError, Graphic, GraphicId, Project, ProjectId, SettingKind, SettingValue, is_graphic_file,
};
use mw_runtime::{HelperError, files};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use specta::Type;
use tauri::{AppHandle, Manager, State, Wry};
use tauri_specta::Event;
use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::engines::{Engines, as_text, sentence};
use super::graphics::{Work, for_the_log, for_the_user};
use super::project::{CurrentProject, ProjectHandle, in_background};
use crate::preview_server::{Address, PreviewServer};
use crate::programs::Programs;

/// Where a project keeps its rendered graphics.
const CACHE: [&str; 3] = [".motionwright", "cache", "graphics"];
/// What the name of a render ends with until it is whole. FFmpeg goes by the last part of it.
const PART: &str = ".part.webm";
/// How long a render waits, so that someone who is still typing starts none that is given up at
/// once, and so that the command has answered before anything is said of its render.
const WAIT: Duration = Duration::from_millis(150);
/// How many pages are kept for graphics that may be near the playhead. The window asks again for
/// one that comes near.
const PAGES: usize = 24;

const FAILED: &str = "This graphic could not be rendered.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GraphicPreview {
    /// Names what the graphic looks like now. It changes with every change to the graphic, and
    /// is the same again when a change is undone. No two graphics have the same key.
    pub key: String,
    /// The page to show in a sandboxed frame. It speaks the messages of
    /// `docs/agreements/engine-interface.md`. Nothing if there can be no live pages, because the
    /// computer let the app have no port. The render comes all the same.
    pub live_url: Option<String>,
    /// The video that `GraphicRendered` would bring, if this key has been rendered already. No
    /// event follows then.
    pub rendered_url: Option<String>,
}

/// A graphic has been rendered. This or `GraphicFailed` is sent once for a key, after
/// `prepare_graphic` has answered with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct GraphicRendered {
    pub graphic_id: GraphicId,
    /// The `key` of the `GraphicPreview` that this is a render of. If the graphic has a newer key
    /// by now, this render is out of date.
    pub key: String,
    /// A transparent video of the whole graphic, at the project's frame rate.
    pub url: String,
}

/// A graphic could not be rendered.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Event)]
#[serde(rename_all = "camelCase")]
pub struct GraphicFailed {
    pub graphic_id: GraphicId,
    /// As in `GraphicRendered`.
    pub key: String,
    /// Written for the user.
    pub reason: String,
}

/// Who hears of renders.
trait Window: Send + Sync {
    fn rendered(&self, event: GraphicRendered);
    fn failed(&self, event: GraphicFailed);
}

impl Window for AppHandle {
    fn rendered(&self, event: GraphicRendered) {
        // This fails only when the window is closing.
        let _ = event.emit(self);
    }

    fn failed(&self, event: GraphicFailed) {
        let _ = event.emit(self);
    }
}

/// The live pages and the renders of the open project's graphics.
pub struct Previews {
    window: Arc<dyn Window>,
    programs: Arc<Programs>,
    engines: Arc<Engines>,
    server: Arc<PreviewServer>,
    pages: Mutex<HashMap<GraphicId, Page>>,
    /// Held while a graphic is prepared, so that the newest look is always the last to be made.
    turns: Mutex<HashMap<GraphicId, Arc<tokio::sync::Mutex<()>>>>,
    renders: Mutex<Renders>,
    /// Something was added to `renders`.
    more: Notify,
    /// Whether the project is closed that was the last one here.
    open: tokio::sync::Mutex<Option<CancellationToken>>,
}

/// A live page. Its folder is deleted with it.
struct Page {
    key: String,
    address: Option<Address>,
    root: PathBuf,
    closed: CancellationToken,
    asked: Instant,
}

impl Drop for Page {
    fn drop(&mut self) {
        // First it is served no more.
        self.address = None;
        let root = std::mem::take(&mut self.root);
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = files::remove_folder(&root) {
                // The next start of the app clears the work folder.
                log::warn!(
                    "A preview's folder could not be deleted: {:?}",
                    error.kind()
                );
            }
        });
    }
}

#[derive(Default)]
struct Renders {
    /// The next one is the last.
    waiting: Vec<Render>,
    now: Option<Now>,
}

/// The render that is being made, or that is still stopping.
struct Now {
    graphic: GraphicId,
    key: String,
    given_up: CancellationToken,
    /// Of its project. One that was opened again since has another.
    closed: CancellationToken,
}

struct Render {
    project: ProjectHandle,
    look: Look,
    /// Cancelled once nobody wants it any more.
    given_up: CancellationToken,
}

impl Render {
    fn is_unwanted(&self) -> bool {
        self.given_up.is_cancelled() || self.project.closed().is_cancelled()
    }
}

/// All that a graphic looks like, and the key that stands for it.
#[derive(Clone)]
struct Look {
    graphic: Graphic,
    folder: PathBuf,
    project_id: ProjectId,
    engine_version: String,
    /// What every request about the graphic begins with.
    target: Value,
    key: String,
}

impl Previews {
    fn new(
        window: impl Window + 'static,
        programs: Arc<Programs>,
        engines: Arc<Engines>,
        server: Arc<PreviewServer>,
    ) -> Previews {
        Previews {
            window: Arc::new(window),
            programs,
            engines,
            server,
            pages: Mutex::default(),
            turns: Mutex::default(),
            renders: Mutex::default(),
            more: Notify::new(),
            open: tokio::sync::Mutex::default(),
        }
    }

    async fn prepare(
        self: &Arc<Self>,
        project: &ProjectHandle,
        id: GraphicId,
    ) -> Result<GraphicPreview, String> {
        self.begin(project).await?;
        let turn = lock(&self.turns).entry(id).or_default().clone();
        let _turn = turn.lock().await;
        let look = self.look(project, id).await?;
        let key = look.key.clone();
        self.give_up_others(id, &key);
        let live_url = match self.page(id, &key) {
            Some(url) => Some(url),
            None if !self.server.has_port() => None,
            None => Some(self.make_page(project, &look).await?),
        };
        let file = rendered_file(project.folder(), &key);
        let is_there = in_background(move || Ok(is_whole(&file))).await?;
        let rendered_url = is_there.then(|| address_of(look.project_id, &key));
        if !is_there {
            self.render_next(Render {
                project: project.clone(),
                look,
                given_up: CancellationToken::new(),
            });
        }
        Ok(GraphicPreview {
            key,
            live_url,
            rendered_url,
        })
    }

    /// Does once for each opened project what comes before its first graphic.
    async fn begin(self: &Arc<Self>, project: &ProjectHandle) -> Result<(), String> {
        let mut open = self.open.lock().await;
        let closed = project.closed();
        if closed.is_cancelled() {
            return Err(EditError::Closed.to_string());
        }
        // One project is open at a time, so this can only be the same.
        if open.as_ref().is_some_and(|open| !open.is_cancelled()) {
            return Ok(());
        }
        *open = Some(closed.clone());
        let previews = self.clone();
        tokio::spawn(async move {
            closed.cancelled().await;
            lock(&previews.pages).retain(|_, page| !page.closed.is_cancelled());
            lock(&previews.turns).clear();
            let mut renders = lock(&previews.renders);
            renders.waiting.retain(|render| !render.is_unwanted());
        });
        let folder = project.folder().to_owned();
        in_background(move || {
            clear_parts(&folder);
            Ok(())
        })
        .await
    }

    async fn look(&self, project: &ProjectHandle, id: GraphicId) -> Result<Look, String> {
        let document = project.document();
        let (Some(graphic), Some(folder)) =
            (document.graphics.get(&id), project.graphic_folder(id))
        else {
            return Err("This graphic is not in the project any more.".into());
        };
        let engine = graphic.engine.id.clone();
        let engine_version = self.engine_version(&engine).await?;
        let target = target(&document.project, graphic, &folder, project.folder())?;
        let project_id = document.project.id;
        let (graphic, project_folder) = (graphic.clone(), project.folder().to_owned());
        in_background(move || {
            let mut look = Look {
                graphic,
                folder,
                project_id,
                engine_version,
                target,
                key: String::new(),
            };
            look.key = key_of(&look, &project_folder).map_err(|error| {
                log::error!("A graphic's files could not be read: {:?}", error.kind());
                format!(
                    "This graphic's files could not be read. {}",
                    sentence(&error)
                )
            })?;
            Ok(look)
        })
        .await
    }

    /// The plugin's version and that of the engine inside it.
    async fn engine_version(&self, engine: &str) -> Result<String, String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Manifest {
            id: String,
            version: String,
            engine_version: String,
        }
        let helper = self.programs.helper().await?;
        let list = helper.request("engine/list", json!(null)).await;
        let list = list.map_err(|error| told("engine/list", &error))?;
        let list = list.as_array().cloned().unwrap_or_default();
        list.into_iter()
            .filter_map(|manifest| serde_json::from_value::<Manifest>(manifest).ok())
            .find(|manifest| manifest.id == engine)
            .map(|manifest| format!("{} {}", manifest.version, manifest.engine_version))
            .ok_or_else(|| {
                log::error!("A graphic needs an engine that is not there");
                "The engine that this graphic was made with is not installed.".into()
            })
    }

    fn page(&self, id: GraphicId, key: &str) -> Option<String> {
        let mut pages = lock(&self.pages);
        let page = pages.get_mut(&id).filter(|page| page.key == key)?;
        page.asked = Instant::now();
        Some(page.address.as_ref()?.url.clone())
    }

    async fn make_page(
        self: &Arc<Self>,
        project: &ProjectHandle,
        look: &Look,
    ) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Prepared {
            root: PathBuf,
            entry: String,
        }
        let helper = self.programs.helper().await?;
        let closed = project.closed();
        let work = Work {
            helper: &helper,
            closed: closed.clone(),
            engine: &look.graphic.engine.id,
            context: self.engines.context(&self.programs.tools()?).await?,
        };
        let failed = || "This graphic could not be shown.".to_string();
        let prepared = work
            .ask("engine/preparePreview", look.target.clone())
            .await?;
        let prepared: Prepared = serde_json::from_value(prepared).map_err(|_| {
            log::error!("The engine did not say where the preview is");
            failed()
        })?;
        let (root, entry) = (prepared.root, prepared.entry);
        // It is served to a page that nobody trusts, and is deleted afterwards.
        if !is_inside(&root, &self.engines.work_folder().await?) {
            log::error!("A preview's folder is not in the work folder");
            return Err(failed());
        }
        let mut page = Page {
            key: look.key.clone(),
            address: None,
            root: root.clone(),
            closed,
            asked: Instant::now(),
        };
        let server = self.server.clone();
        let address = in_background(move || Ok(server.open(&root, &entry))).await?;
        let address = address.map_err(|reason| {
            log::error!("A preview could not be served: {reason}");
            failed()
        })?;
        let url = address.url.clone();
        page.address = Some(address);
        self.keep(look.graphic.id, page)?;
        Ok(url)
    }

    /// Puts a page in the place of the graphic's old one.
    fn keep(&self, id: GraphicId, page: Page) -> Result<(), String> {
        let mut pages = lock(&self.pages);
        // Looked at under the lock: whoever closes the project clears the pages after this.
        if page.closed.is_cancelled() {
            return Err(EditError::Closed.to_string());
        }
        pages.insert(id, page);
        if pages.len() > PAGES {
            let oldest = pages.iter().min_by_key(|(_, page)| page.asked);
            if let Some(oldest) = oldest.map(|(id, _)| *id) {
                pages.remove(&oldest);
            }
        }
        Ok(())
    }

    /// Nobody wants what the graphic looked like before.
    fn give_up_others(&self, id: GraphicId, key: &str) {
        let mut renders = lock(&self.renders);
        let is_old = |render: &Render| render.look.graphic.id == id && render.look.key != key;
        renders.waiting.retain(|render| !is_old(render));
        if let Some(now) = &renders.now
            && now.graphic == id
            && now.key != key
        {
            now.given_up.cancel();
        }
    }

    fn render_next(&self, render: Render) {
        let mut renders = lock(&self.renders);
        let (id, key) = (render.look.graphic.id, render.look.key.clone());
        let is_now = renders.now.as_ref().is_some_and(|now| {
            let is_ending = now.given_up.is_cancelled() || now.closed.is_cancelled();
            now.graphic == id && now.key == key && !is_ending
        });
        if is_now {
            return;
        }
        renders.waiting.retain(|other| other.look.graphic.id != id);
        renders.waiting.push(render);
        drop(renders);
        self.more.notify_one();
    }

    /// Renders what is asked for, one at a time and the newest first, for as long as the app runs.
    async fn render_all(self: Arc<Self>) {
        loop {
            while lock(&self.renders).waiting.is_empty() {
                self.more.notified().await;
            }
            tokio::time::sleep(WAIT).await;
            let next = {
                let mut renders = lock(&self.renders);
                let next = renders.waiting.pop();
                renders.now = next.as_ref().map(|render| Now {
                    graphic: render.look.graphic.id,
                    key: render.look.key.clone(),
                    given_up: render.given_up.clone(),
                    closed: render.project.closed(),
                });
                next
            };
            let Some(render) = next.filter(|render| !render.is_unwanted()) else {
                lock(&self.renders).now = None;
                continue;
            };
            let result = self.render(&render).await;
            lock(&self.renders).now = None;
            if render.is_unwanted() {
                continue;
            }
            let (graphic_id, key) = (render.look.graphic.id, render.look.key);
            match result {
                Ok(()) => {
                    let url = address_of(render.look.project_id, &key);
                    self.window.rendered(GraphicRendered {
                        graphic_id,
                        key,
                        url,
                    });
                }
                Err(reason) => self.window.failed(GraphicFailed {
                    graphic_id,
                    key,
                    reason,
                }),
            }
        }
    }

    async fn render(&self, render: &Render) -> Result<(), String> {
        let Render {
            project,
            look,
            given_up,
        } = render;
        let folder = project.folder().to_owned();
        let file = rendered_file(&folder, &look.key);
        // One that was given up may have been whole by then.
        if in_background(move || Ok(is_whole(&file))).await? {
            return Ok(());
        }
        // A name of its own each time: an engine that did not stop in time may still be writing.
        let part = format!("{}.{}{PART}", look.key, Uuid::new_v4().simple());
        let part = Part(cache_folder(&folder).join(part));
        in_background(move || {
            make_cache(&folder).map_err(|error| {
                log::error!(
                    "The cache for graphics could not be made: {:?}",
                    error.kind()
                );
                format!("{FAILED} {}", sentence(&error))
            })
        })
        .await?;

        let helper = self.programs.helper().await?;
        let mut request = look.target.clone();
        request["from"] = json!(0);
        request["to"] = json!(look.graphic.length);
        request["format"] = json!("webm-alpha");
        request["output"] = json!(as_text(&part.0)?);
        let context = self.engines.context(&self.programs.tools()?).await?;
        let params =
            json!({ "engine": look.graphic.engine.id, "ctx": context, "request": request });
        let mut job = helper.job("engine/render", params);
        let closed = project.closed();
        loop {
            tokio::select! {
                () = given_up.cancelled() => { job.cancel(); break }
                () = closed.cancelled() => { job.cancel(); break }
                // There is none any more once the work has ended.
                progress = job.progress().recv() => if progress.is_none() { break },
            }
        }
        match job.finished().await {
            Ok(_) => {}
            Err(HelperError::Cancelled) => return Err(FAILED.into()),
            Err(HelperError::NotStopped) => {
                log::warn!("A render did not stop in time, so its file may be left");
                return Err(FAILED.into());
            }
            Err(error) => return Err(told("engine/render", &error)),
        }

        let (look, folder) = (look.clone(), project.folder().to_owned());
        in_background(move || {
            // Its files may have been changed while it was being rendered.
            if key_of(&look, &folder).ok().as_ref() != Some(&look.key) {
                return Err("This graphic was changed while it was being rendered.".into());
            }
            keep_whole(&part.0, &rendered_file(&folder, &look.key)).map_err(|error| {
                log::error!("A render could not be kept: {:?}", error.kind());
                format!("{FAILED} {}", sentence(&error))
            })
        })
        .await
    }
}

/// A file that is not whole yet, and is deleted unless it has got another name by then.
struct Part(PathBuf);

impl Drop for Part {
    fn drop(&mut self) {
        let path = std::mem::take(&mut self.0);
        tauri::async_runtime::spawn_blocking(move || {
            if path.exists() && files::remove_file(&path).is_err() {
                // The next time the project is opened, it goes.
                log::warn!("Half a render could not be deleted");
            }
        });
    }
}

/// Logs why the helper could not do something, and answers with the sentence for the user.
fn told(method: &str, error: &HelperError) -> String {
    log::error!("{method} failed: {}", for_the_log(error));
    for_the_user(error)
}

fn target(
    project: &Project,
    graphic: &Graphic,
    folder: &Path,
    project_folder: &Path,
) -> Result<Value, String> {
    let Some(size) = project.sizes.first() else {
        return Err("This project has no size.".into());
    };
    Ok(json!({
        "folder": as_text(folder)?,
        "projectFolder": as_text(project_folder)?,
        "values": graphic.values,
        "size": { "width": size.width, "height": size.height },
        "frameRate": project.frame_rate,
    }))
}

/// Made from all that can change what a graphic looks like. The app's version stands for the
/// fonts and the Chrome that come with it.
fn key_of(look: &Look, project_folder: &Path) -> io::Result<String> {
    let mut hash = Sha256::new();
    // Every part has its length before it, so that no two lists of parts read the same.
    let add = |hash: &mut Sha256, part: &[u8]| {
        hash.update((part.len() as u64).to_le_bytes());
        hash.update(part);
    };
    let graphic = &look.graphic;
    let about = json!([
        env!("CARGO_PKG_VERSION"),
        look.engine_version,
        graphic.id,
        graphic.engine,
        graphic.length,
        graphic.settings,
        graphic.values,
        look.target["size"],
        look.target["frameRate"],
    ]);
    add(&mut hash, about.to_string().as_bytes());
    let mut names = Vec::new();
    list_files(&look.folder, "", &mut names)?;
    names.sort();
    for name in names {
        add(&mut hash, name.as_bytes());
        add_file(&mut hash, &look.folder.join(&name))?;
    }
    // Pictures from the project's media, which an engine finds by their path from its folder.
    for setting in &graphic.settings {
        let SettingKind::Image { .. } = setting.kind else {
            continue;
        };
        if let Some(SettingValue::Text(file)) = graphic.value(&setting.id)
            && file.starts_with("media/")
        {
            let path = project_folder.join(&file);
            // One that is missing is a problem of the graphic, which its page tells.
            add(&mut hash, &[u8::from(path.is_file())]);
            if path.is_file() {
                add_file(&mut hash, &path)?;
            }
        }
    }
    Ok(hash
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn add_file(hash: &mut Sha256, path: &Path) -> io::Result<()> {
    let mut file = File::open(path)?;
    hash.update(file.metadata()?.len().to_le_bytes());
    let mut piece = vec![0; 1 << 16];
    loop {
        match file.read(&mut piece)? {
            0 => return Ok(()),
            count => hash.update(&piece[..count]),
        }
    }
}

/// The files of a graphic, but not `graphic.json` and what a save has beside it: that is saved a
/// while after each change, and what counts of it is in the key already.
fn list_files(folder: &Path, before: &str, names: &mut Vec<String>) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let name = format!("{before}{}", entry.file_name().to_string_lossy());
        if is_graphic_file(&name) {
            continue;
        }
        let kind = entry.file_type()?;
        if kind.is_dir() {
            list_files(&entry.path(), &format!("{name}/"), names)?;
        } else if entry.path().is_file() {
            names.push(name);
        }
    }
    Ok(())
}

fn is_inside(folder: &Path, other: &Path) -> bool {
    let (Ok(folder), Ok(other)) = (fs::canonicalize(folder), fs::canonicalize(other)) else {
        return false;
    };
    folder != other && folder.starts_with(&other)
}

fn cache_folder(project: &Path) -> PathBuf {
    CACHE
        .iter()
        .fold(project.to_owned(), |path, part| path.join(part))
}

/// Makes the folder. A project can come from someone else, and a link in it would lead what is
/// written there out of the project.
fn make_cache(project: &Path) -> io::Result<()> {
    let mut path = project.to_owned();
    for part in CACHE {
        path.push(part);
        match fs::create_dir(&path) {
            Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
            _ => {}
        }
        // A junction on Windows is no folder here either.
        if !fs::symlink_metadata(&path)?.is_dir() {
            return Err(io::ErrorKind::NotADirectory.into());
        }
    }
    Ok(())
}

/// Deletes what renders that were cut short have left.
fn clear_parts(project: &Path) {
    let folder = cache_folder(project);
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().ends_with(PART) {
            // A render that did not stop may still have it open. Then it goes the next time.
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn rendered_file(project: &Path, key: &str) -> PathBuf {
    cache_folder(project).join(format!("{key}.webm"))
}

fn is_whole(file: &Path) -> bool {
    fs::symlink_metadata(file).is_ok_and(|file| file.is_file() && file.len() > 0)
}

/// Gives a render its name, once all of it is on the disk. So a file with that name is whole.
fn keep_whole(part: &Path, file: &Path) -> io::Result<()> {
    if !is_whole(part) {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    // Windows only lets go of what it holds back for a file that may be written.
    File::options().write(true).open(part)?.sync_all()?;
    files::rename(part, file)
}

/// The address of a rendered graphic, which the scheme of the media commands serves.
fn address_of(project: ProjectId, key: &str) -> String {
    // The name holds the key, so it changes with the look.
    mw_media::address_of(project, &format!("{}/{key}.webm", CACHE.join("/")), None)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn prepare(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder.plugin(
        tauri::plugin::Builder::<Wry>::new("previews")
            // Plugins are set up in order, and those of the log, the programs and the
            // engines come before.
            .setup(|app, _| {
                let server = app.state::<Arc<PreviewServer>>().inner().clone();
                if let Some(refusal) = server.refusal() {
                    log::error!("{refusal}");
                }
                let previews = Arc::new(Previews::new(
                    app.clone(),
                    app.state::<Arc<Programs>>().inner().clone(),
                    app.state::<Arc<Engines>>().inner().clone(),
                    server,
                ));
                app.manage(previews.clone());
                tauri::async_runtime::spawn(previews.render_all());
                Ok(())
            })
            .build(),
    )
}

/// Makes a graphic's live preview, and has it rendered unless that is done already. The graphic
/// asked for last is rendered first. If the graphic had another key before, its render is given up
/// and nothing is sent for it.
#[tauri::command]
pub async fn prepare_graphic(
    graphic_id: GraphicId,
    current: State<'_, Arc<CurrentProject>>,
    previews: State<'_, Arc<Previews>>,
) -> Result<GraphicPreview, String> {
    let project = current.get()?;
    previews.prepare(&project, graphic_id).await
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use mw_project::{FrameRate, Setting, parse_graphic};
    use mw_runtime::HelperConfig;
    use tempfile::TempDir;
    use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
    use tokio::task::JoinHandle;
    use tokio::time::{sleep, timeout};

    use super::*;
    use crate::commands::engines::tests::engines_in;
    use crate::helper_host::HelperHost;
    use crate::programs::Source;

    const PATIENCE: Duration = Duration::from_secs(30);

    /// Stands in for the helper. `how.json` beside it says what a render does, and may change
    /// while it runs. One that is cancelled takes `stopMs` to stop. It writes down each request in
    /// `asked.jsonl`, and answers one that is cancelled once its work has stopped, as the real one does.
    const HELPER: &str = r#"
        import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        import { createInterface } from "node:readline";
        const beside = (name) => new URL(name, import.meta.url);
        // Windows may refuse to open a file in the very moment that another takes its place.
        const how = () => {
          for (const end = Date.now() + 5000; ; ) {
            try {
              return JSON.parse(readFileSync(beside("how.json")));
            } catch (error) {
              if (Date.now() > end) throw error;
            }
          }
        };
        const note = (text) => appendFileSync(beside("asked.jsonl"), text + "\n");
        const send = (message) =>
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
        const cancelled = new Set();
        const pause = (ms) => new Promise((done) => setTimeout(done, ms));
        const METHODS = {
          "helper/hello": () => ({ protocol: 1, helperVersion: "1", nodeVersion: "v1" }),
          "helper/ping": () => null,
          "engine/list": () => [
            { id: "unfinished" },
            { id: "one", version: "0.3.0", engineVersion: how().engineVersion ?? "0.10.80" },
          ],
          "engine/preparePreview": ({ request, ctx }) => {
            const { page } = how();
            if (page === "refuse") throw new Error("The page cannot be read.");
            if (page === "elsewhere") return { root: request.folder, entry: "src/index.html" };
            const root = mkdtempSync(join(ctx.workDir, "preview-"));
            copyFileSync(join(request.folder, "src", "index.html"), join(root, "index.html"));
            return { root, entry: page === "missing" ? "gone.html" : "index.html" };
          },
          "engine/render": async ({ request }, id) => {
            writeFileSync(request.output, "half");
            for (;;) {
              const { render } = how();
              if (render === "refuse") throw new Error("This graphic takes too long to draw.");
              if (render === "empty") writeFileSync(request.output, "");
              if (render === "empty") return { frames: 0 };
              if (cancelled.has(id) && render !== "deaf") {
                await pause(how().stopMs ?? 0);
                throw new Error("cancelled");
              }
              if (!render) break;
              await pause(20);
            }
            writeFileSync(request.output, "whole");
            return { frames: request.to };
          },
        };
        createInterface({ input: process.stdin }).on("line", async (text) => {
          const { id, method, params } = JSON.parse(text);
          note(text);
          if (method === "job/cancel") {
            cancelled.add(params.requestId);
            // One that does not listen is given up, and goes on.
            const error = { code: -32002, message: "It did not stop" };
            if (how().render === "deaf") send({ id: params.requestId, error });
            return;
          }
          try {
            const result = await METHODS[method](params, id);
            note(JSON.stringify({ ended: id }));
            send({ id, result });
          } catch (error) {
            note(JSON.stringify({ ended: id }));
            const code = cancelled.has(id) ? -32001 : -32603;
            send({ id, error: { code, message: error.message } });
          }
        });
    "#;

    #[derive(Debug, PartialEq)]
    enum Told {
        Rendered(GraphicId, String, String),
        Failed(GraphicId, String, String),
    }

    /// That this is told next. If it is something else, it says what.
    macro_rules! assert_told {
        ($test:ident, $what:pat $(if $condition:expr)?) => {
            let told = $test.told().await;
            assert!(
                matches!(&told, $what $(if $condition)?),
                "it told something else: {told:?}"
            );
        };
    }

    struct Listener(UnboundedSender<Told>);

    impl Window for Listener {
        fn rendered(
            &self,
            GraphicRendered {
                graphic_id,
                key,
                url,
            }: GraphicRendered,
        ) {
            let _ = self.0.send(Told::Rendered(graphic_id, key, url));
        }

        fn failed(&self, event: GraphicFailed) {
            let told = Told::Failed(event.graphic_id, event.key, event.reason);
            let _ = self.0.send(told);
        }
    }

    struct Test {
        folder: TempDir,
        current: Arc<CurrentProject>,
        project: ProjectHandle,
        previews: Arc<Previews>,
        told: UnboundedReceiver<Told>,
        tasks: [JoinHandle<()>; 2],
    }

    impl Drop for Test {
        fn drop(&mut self) {
            // This ends the helper too.
            for task in &self.tasks {
                task.abort();
            }
        }
    }

    fn setting(id: &str, kind: SettingKind) -> Setting {
        let mut setting = json!({ "id": id, "label": id, "group": "text" });
        let kind = serde_json::to_value(kind).unwrap();
        let fields = kind.as_object().unwrap().clone();
        setting.as_object_mut().unwrap().extend(fields);
        serde_json::from_value(setting).unwrap()
    }

    fn graphic(name: &str) -> Graphic {
        let default = "Hello".into();
        let logo = SettingKind::Image { default: None };
        let settings = [
            setting(
                "headline",
                SettingKind::Text {
                    default,
                    max_length: None,
                },
            ),
            setting("logo", logo),
        ];
        let graphic = json!({
            "formatVersion": 1, "id": Uuid::new_v4(), "name": name,
            "engine": { "id": "one", "version": "0.3.0" },
            "length": 75, "settings": settings, "values": {}, "editedByHand": [],
        });
        parse_graphic(&graphic.to_string()).unwrap()
    }

    impl Test {
        fn start(how: Value) -> Test {
            let (server, listener) = PreviewServer::new(None);
            tokio::spawn(server.clone().serve(listener.unwrap()));
            Self::start_with(how, server)
        }

        fn start_with(how: Value, server: Arc<PreviewServer>) -> Test {
            let folder = tempfile::tempdir().unwrap();
            let script = folder.path().join("helper.mjs");
            fs::write(&script, HELPER).unwrap();
            fs::write(folder.path().join("how.json"), how.to_string()).unwrap();
            fs::write(folder.path().join("asked.jsonl"), "").unwrap();
            let (host, _) = HelperHost::new();
            let host = Arc::new(host);
            // Any files will do, as the helper only gets their names.
            let source = Source::Named([(); 3].map(|()| ("", Some(script.clone()))));
            let (programs, _) = Programs::new(host.clone(), source);
            let config = HelperConfig::new("node".into(), script);
            let helper = tokio::spawn(async move { host.run(config).await });
            let (sender, told) = unbounded_channel();
            let previews = Arc::new(Previews::new(
                Listener(sender),
                Arc::new(programs),
                Arc::new(engines_in(folder.path())),
                server,
            ));
            let renders = tokio::spawn(previews.clone().render_all());
            let thirty = FrameRate { num: 30, den: 1 };
            let current = CurrentProject::open_for_test(folder.path(), thirty);
            Test {
                project: current.get().unwrap(),
                current: Arc::new(current),
                previews,
                told,
                tasks: [helper, renders],
                folder,
            }
        }

        fn how(&self, how: Value) {
            // In one step, as the helper reads it all the time.
            let fresh = self.folder.path().join("how.new");
            fs::write(&fresh, how.to_string()).unwrap();
            files::rename(&fresh, &self.folder.path().join("how.json")).unwrap();
        }

        fn add(&self, name: &str) -> GraphicId {
            let graphic = graphic(name);
            let new = self.project.new_graphic(name).unwrap();
            fs::create_dir_all(new.folder().join("src")).unwrap();
            fs::write(new.folder().join("src/index.html"), name).unwrap();
            let text = serde_json::to_string(&graphic).unwrap();
            fs::write(new.folder().join("graphic.json"), text).unwrap();
            new.add(None).unwrap();
            graphic.id
        }

        fn set(&self, id: GraphicId, setting: &str, value: &str) {
            let request = json!({ "label": "Change", "edits": [{
                "type": "setGraphicValue", "graphicId": id, "settingId": setting, "value": value,
            }] });
            let request = serde_json::from_value(request).unwrap();
            self.project.apply(&request).unwrap();
        }

        async fn prepare(&self, id: GraphicId) -> Result<GraphicPreview, String> {
            let preparing = self.previews.prepare(&self.project, id);
            timeout(PATIENCE, preparing).await.expect("it should end")
        }

        /// The address of its live page.
        async fn live(&self, id: GraphicId) -> String {
            self.prepare(id).await.unwrap().live_url.unwrap()
        }

        async fn close(&self) {
            let current = self.current.clone();
            in_background(move || current.close()).await.unwrap();
        }

        /// Opens the project again that was closed.
        async fn reopen(&mut self) {
            let (current, folder) = (self.current.clone(), self.project.folder().to_owned());
            in_background(move || current.open(&folder)).await.unwrap();
            self.project = self.current.get().unwrap();
        }

        fn nothing_more_is_told(&mut self) {
            if let Ok(told) = self.told.try_recv() {
                panic!("it told something more: {told:?}");
            }
        }

        async fn told(&mut self) -> Told {
            let told = timeout(PATIENCE, self.told.recv()).await;
            told.expect("something should be told").unwrap()
        }

        async fn wait_until(&self, what: impl Fn() -> bool) {
            let waiting = async {
                while !what() {
                    sleep(Duration::from_millis(20)).await;
                }
            };
            timeout(PATIENCE, waiting).await.expect("it should happen");
        }

        /// All that the helper wrote down.
        fn notes(&self) -> Vec<Value> {
            let text = fs::read_to_string(self.folder.path().join("asked.jsonl")).unwrap();
            let whole = text
                .lines()
                .filter_map(|line| serde_json::from_str(line).ok());
            whole.collect()
        }

        fn asked(&self, method: &str) -> Vec<Value> {
            let notes = self.notes().into_iter();
            notes.filter(|note| note["method"] == method).collect()
        }

        /// The text of the graphic of each render, in their order.
        fn renders(&self) -> Vec<String> {
            let asked = self.asked("engine/render").into_iter();
            let folder = |asked: Value| asked["params"]["request"]["folder"].clone();
            let folders = asked.map(|asked| PathBuf::from(folder(asked).as_str().unwrap()));
            let name = |folder: PathBuf| folder.file_name().unwrap().to_str().unwrap().to_owned();
            folders.map(name).collect()
        }

        fn names_in(&self, folder: &str) -> Vec<String> {
            let folder = match folder {
                "cache" => cache_folder(self.project.folder()),
                folder => self.folder.path().join(folder),
            };
            let entries = fs::read_dir(folder).into_iter().flatten();
            let names = entries.map(|entry| entry.unwrap().file_name().into_string().unwrap());
            let mut names: Vec<_> = names.collect();
            names.sort();
            names
        }

        /// The folders that the engine has made for previews and that are still there.
        fn previews_made(&self) -> Vec<String> {
            let mut names = self.names_in("work");
            names.retain(|name| name.starts_with("preview-"));
            names
        }

        /// The status of an address of the preview server, and what it gives.
        async fn get(&self, url: &str) -> (u16, String) {
            let url = url.to_owned();
            let asking = tokio::task::spawn_blocking(move || {
                use std::io::Write;
                let (host, path) = url["http://".len()..].split_once('/').unwrap();
                // Only a browser knows for certain where names under `localhost` are.
                let port: u16 = host.split_once(':').unwrap().1.parse().unwrap();
                let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
                write!(
                    stream,
                    "GET /{path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
                )
                .unwrap();
                let mut text = String::new();
                stream.read_to_string(&mut text).unwrap();
                let (head, body) = text.split_once("\r\n\r\n").unwrap();
                (head[9..12].parse().unwrap(), body.to_owned())
            });
            asking.await.unwrap()
        }
    }

    #[tokio::test]
    async fn a_graphic_gets_a_page_at_once_and_its_render_later() {
        let mut test = Test::start(json!({}));
        let id = test.add("Title");
        let preview = test.prepare(id).await.unwrap();
        assert_eq!(preview.rendered_url, None);
        let live_url = preview.live_url.clone().unwrap();
        assert_eq!(test.get(&live_url).await, (200, "Title".into()));

        let Told::Rendered(told_id, key, url) = test.told().await else {
            panic!("it should be rendered");
        };
        assert_eq!((told_id, &key), (id, &preview.key));
        let project_id = test.project.document().project.id.0;
        let base = if cfg!(windows) {
            "http://mwmedia.localhost"
        } else {
            "mwmedia://localhost"
        };
        let expected = format!("{base}/{project_id}/.motionwright/cache/graphics/{key}.webm");
        assert_eq!(url, expected);
        // The half file has gone.
        assert_eq!(test.names_in("cache"), [format!("{key}.webm")]);
        let file = rendered_file(test.project.folder(), &key);
        assert_eq!(fs::read_to_string(file).unwrap(), "whole");

        // Nothing is made twice.
        let again = test.prepare(id).await.unwrap();
        let rendered_url = Some(expected);
        assert_eq!(
            again,
            GraphicPreview {
                rendered_url,
                ..preview
            }
        );
        assert_eq!(test.asked("engine/preparePreview").len(), 1);

        // What the engine was asked.
        let folder = test.project.graphic_folder(id).unwrap();
        let target = json!({
            "folder": folder, "projectFolder": test.project.folder(), "values": {},
            "size": { "width": 1920, "height": 1080 }, "frameRate": { "num": 30, "den": 1 },
        });
        let asked = &test.asked("engine/preparePreview")[0]["params"];
        assert_eq!(
            (&asked["engine"], &asked["request"]),
            (&json!("one"), &target)
        );
        let renders = test.asked("engine/render");
        assert_eq!(renders.len(), 1);
        let mut request = renders[0]["params"]["request"].clone();
        let output = request.as_object_mut().unwrap().remove("output").unwrap();
        assert!(output.as_str().unwrap().ends_with(PART));
        let mut expected = target;
        expected["from"] = json!(0);
        expected["to"] = json!(75);
        expected["format"] = json!("webm-alpha");
        assert_eq!(request, expected);
        assert_eq!(renders[0]["params"]["ctx"], asked["ctx"]);
    }

    #[tokio::test]
    async fn the_key_stands_for_all_that_changes_the_look() {
        let test = Test::start(json!({}));
        let id = test.add("Title");
        let folder = test.project.graphic_folder(id).unwrap();
        fs::create_dir_all(test.project.folder().join("media")).unwrap();
        let media = test.project.folder().join("media/logo.png");
        let look = async || test.previews.look(&test.project, id).await.unwrap();
        let mut keys = vec![look().await.key];
        let mut expect_new = |key: String, why: &str| {
            assert!(!keys.contains(&key), "{why}");
            keys.push(key);
        };
        fs::write(folder.join("src/index.html"), "Other").unwrap();
        expect_new(look().await.key, "a file has changed");
        fs::create_dir_all(folder.join("src/deep")).unwrap();
        fs::write(folder.join("src/deep/a.js"), "").unwrap();
        expect_new(look().await.key, "a file was added");
        fs::rename(folder.join("src/deep/a.js"), folder.join("src/deep/b.js")).unwrap();
        expect_new(look().await.key, "a file has another name");
        test.set(id, "headline", "New");
        expect_new(look().await.key, "a value has changed");
        test.set(id, "logo", "media/logo.png");
        expect_new(look().await.key, "a picture was chosen");
        fs::write(&media, "one").unwrap();
        expect_new(look().await.key, "the picture is there");
        fs::write(&media, "two").unwrap();
        expect_new(look().await.key, "the picture has changed");
        test.how(json!({ "engineVersion": "0.10.81" }));
        expect_new(look().await.key, "the engine is newer");

        // What a test cannot change in an open project.
        let same = look().await;
        let mut other = same.clone();
        let key_of = |look: &Look| key_of(look, test.project.folder()).unwrap();
        assert_eq!(key_of(&other), same.key);
        other.graphic.length = 76;
        expect_new(key_of(&other), "the length");
        other.target["size"]["width"] = json!(1080);
        expect_new(key_of(&other), "the size");
        other.target["frameRate"]["num"] = json!(25);
        expect_new(key_of(&other), "the frame rate");
        other.graphic.settings.pop();
        expect_new(key_of(&other), "the settings");

        // Neither its name nor who chose the values is on the screen, nor when it was saved.
        let mut other = same.clone();
        other.graphic.name = "Another name".into();
        other.graphic.edited_by_hand.clear();
        fs::write(folder.join("graphic.json"), "{}").unwrap();
        assert_eq!(key_of(&other), same.key);
        // Nor what a save under way has beside it. Further down, such a file is the graphic's own.
        for name in ["graphic.json.new", "graphic.json.newer"] {
            fs::write(folder.join(name), "half").unwrap();
            assert_eq!(key_of(&other), same.key, "{name}");
            fs::write(folder.join("src").join(name), "whole").unwrap();
            expect_new(key_of(&other), name);
            fs::remove_file(folder.join("src").join(name)).unwrap();
        }
    }

    #[tokio::test]
    async fn saves_go_on_while_the_key_is_made() {
        let test = Test::start(json!({}));
        let id = test.add("Title");
        let folder = test.project.graphic_folder(id).unwrap();
        let look = test.previews.look(&test.project, id).await.unwrap();
        let is_over = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let new = folder.join("graphic.json.new");
                while !is_over.load(Ordering::Relaxed) {
                    let _ = fs::write(&new, "{}");
                    let _ = files::rename(&new, &folder.join("graphic.json"));
                }
            });
            // In any of these it can be there when the files are listed and gone when they are read.
            let keys: Vec<_> = (0..500)
                .map(|_| key_of(&look, test.project.folder()).map_err(|error| error.kind()))
                .collect();
            is_over.store(true, Ordering::Relaxed);
            assert!(
                keys.iter().all(|key| key.as_ref() == Ok(&look.key)),
                "{keys:?}"
            );
        });
    }

    #[tokio::test]
    async fn the_one_asked_for_last_is_rendered_first_and_one_at_a_time() {
        let mut test = Test::start(json!({ "render": "wait" }));
        let ids = ["A", "B", "C"].map(|name| test.add(name));
        test.prepare(ids[0]).await.unwrap();
        test.wait_until(|| test.renders() == ["A"]).await;
        for id in [ids[1], ids[2], ids[1], ids[2], ids[0]] {
            test.prepare(id).await.unwrap();
        }
        sleep(Duration::from_millis(500)).await;
        assert_eq!(test.renders(), ["A"]);
        test.how(json!({}));
        for id in [ids[0], ids[2], ids[1]] {
            let Told::Rendered(told, ..) = test.told().await else {
                panic!("it should be rendered");
            };
            assert_eq!(told, id);
        }
        assert_eq!(test.renders(), ["A", "C", "B"]);
        // Each ended before the next began.
        let notes = test.notes().into_iter();
        let ids: Vec<_> = test
            .asked("engine/render")
            .iter()
            .map(|a| a["id"].clone())
            .collect();
        let steps: Vec<_> = notes
            .filter_map(|note| {
                let is_start = ids.contains(&note["id"]) && note["method"] == "engine/render";
                let is_end = ids.contains(&note["ended"]);
                (is_start || is_end).then_some(is_start)
            })
            .collect();
        assert_eq!(steps, [true, false, true, false, true, false]);
    }

    #[tokio::test]
    async fn a_newer_look_ends_the_render_and_the_page_of_the_old_one() {
        let mut test = Test::start(json!({ "render": "wait" }));
        let id = test.add("Title");
        let old = test.prepare(id).await.unwrap();
        test.wait_until(|| test.renders().len() == 1).await;
        let old_folders = test.previews_made();
        test.set(id, "headline", "New");
        let new = test.prepare(id).await.unwrap();
        assert_ne!((&new.key, &new.live_url), (&old.key, &old.live_url));
        test.wait_until(|| test.renders().len() == 2).await;
        assert_eq!(test.asked("job/cancel").len(), 1);
        assert_eq!(test.get(old.live_url.as_ref().unwrap()).await.0, 403);
        assert_eq!(test.get(new.live_url.as_ref().unwrap()).await.0, 200);
        test.wait_until(|| test.previews_made().len() == 1).await;
        assert_ne!(test.previews_made(), old_folders);

        test.how(json!({}));
        // Nothing is said of the old one.
        let expected = address_of(test.project.document().project.id, &new.key);
        assert_eq!(
            test.told().await,
            Told::Rendered(id, new.key.clone(), expected)
        );
        test.wait_until(|| test.names_in("cache").len() == 1).await;
        test.nothing_more_is_told();

        // What was there before needs no second render, and what was given up does.
        let values = test.asked("engine/render").len();
        test.set(id, "headline", "Newer");
        test.prepare(id).await.unwrap();
        test.set(id, "headline", "New");
        assert!(test.prepare(id).await.unwrap().rendered_url.is_some());
        sleep(WAIT * 3).await;
        assert_eq!(test.asked("engine/render").len(), values);
        test.nothing_more_is_told();
    }

    #[tokio::test]
    async fn a_render_that_was_given_up_is_made_when_it_is_wanted_again() {
        let mut test = Test::start(json!({ "render": "wait" }));
        let id = test.add("Title");
        test.set(id, "headline", "One");
        let one = test.prepare(id).await.unwrap();
        test.wait_until(|| test.renders().len() == 1).await;
        test.set(id, "headline", "Two");
        test.prepare(id).await.unwrap();
        test.set(id, "headline", "One");
        let again = test.prepare(id).await.unwrap();
        assert_eq!(again.key, one.key);
        test.how(json!({}));
        assert_told!(test, Told::Rendered(_, key, _) if *key == one.key);
        test.nothing_more_is_told();
    }

    #[tokio::test]
    async fn a_file_that_may_still_be_written_is_never_used_again() {
        let mut test = Test::start(json!({ "render": "deaf" }));
        let id = test.add("Title");
        test.prepare(id).await.unwrap();
        test.wait_until(|| test.renders().len() == 1).await;
        test.set(id, "headline", "New");
        test.prepare(id).await.unwrap();
        test.wait_until(|| test.renders().len() == 2).await;
        test.how(json!({}));
        assert_told!(test, Told::Rendered(..));
        let asked = test.asked("engine/render").into_iter();
        let output = |asked: Value| asked["params"]["request"]["output"].clone();
        let outputs: Vec<_> = asked.map(output).collect();
        assert_ne!(outputs[0], outputs[1]);
        test.nothing_more_is_told();
    }

    #[tokio::test]
    async fn a_render_that_fails_says_so_and_is_tried_again_when_it_is_wanted() {
        let mut test = Test::start(json!({ "render": "refuse" }));
        let id = test.add("Title");
        let preview = test.prepare(id).await.unwrap();
        let reason = "This graphic takes too long to draw.".to_owned();
        assert_eq!(
            test.told().await,
            Told::Failed(id, preview.key.clone(), reason)
        );
        test.how(json!({ "render": "empty" }));
        assert_eq!(test.prepare(id).await.unwrap(), preview);
        assert_told!(test, Told::Failed(_, _, reason) if reason.contains(FAILED));
        test.wait_until(|| test.names_in("cache").is_empty()).await;

        test.how(json!({}));
        assert_eq!(test.prepare(id).await.unwrap(), preview);
        assert_told!(test, Told::Rendered(..));
    }

    #[tokio::test]
    async fn a_render_of_files_that_changed_meanwhile_does_not_count() {
        let mut test = Test::start(json!({ "render": "wait" }));
        let id = test.add("Title");
        test.prepare(id).await.unwrap();
        test.wait_until(|| test.renders().len() == 1).await;
        let folder = test.project.graphic_folder(id).unwrap();
        fs::write(folder.join("src/index.html"), "Other").unwrap();
        test.how(json!({}));
        assert_told!(test, Told::Failed(..));
        test.wait_until(|| test.names_in("cache").is_empty()).await;
    }

    #[tokio::test]
    async fn half_a_render_does_not_count_and_goes_when_the_project_is_next_used() {
        let mut test = Test::start(json!({}));
        let id = test.add("Title");
        let key = test.previews.look(&test.project, id).await.unwrap().key;
        make_cache(test.project.folder()).unwrap();
        let cache = cache_folder(test.project.folder());
        fs::write(cache.join(format!("{key}.1{PART}")), "half").unwrap();
        fs::write(cache.join(format!("{key}.webm")), "").unwrap();
        fs::write(cache.join("other.webm"), "whole").unwrap();
        assert_eq!(test.prepare(id).await.unwrap().rendered_url, None);
        assert_told!(test, Told::Rendered(..));
        let mut expected = [format!("{key}.webm"), "other.webm".into()];
        expected.sort();
        assert_eq!(test.names_in("cache"), expected);
    }

    #[tokio::test]
    async fn closing_the_project_ends_everything_without_a_word() {
        let mut test = Test::start(json!({ "render": "wait" }));
        let ids = ["A", "B"].map(|name| test.add(name));
        let a = test.prepare(ids[0]).await.unwrap();
        test.prepare(ids[1]).await.unwrap();
        test.wait_until(|| test.renders().len() == 1).await;
        test.close().await;
        test.wait_until(|| test.asked("job/cancel").len() == 1)
            .await;
        test.wait_until(|| test.previews_made().is_empty()).await;
        test.wait_until(|| test.names_in("cache").is_empty()).await;
        assert_eq!(test.get(&a.live_url.unwrap()).await.0, 403);
        assert_eq!(
            test.prepare(ids[0]).await,
            Err(EditError::Closed.to_string())
        );
        sleep(WAIT * 3).await;
        assert_eq!(test.renders().len(), 1);
        test.nothing_more_is_told();
    }

    #[tokio::test]
    async fn a_project_opened_again_gets_a_render_that_is_still_stopping() {
        let mut test = Test::start(json!({ "render": "wait", "stopMs": 1500 }));
        let id = test.add("Title");
        let before = test.prepare(id).await.unwrap();
        test.wait_until(|| test.renders().len() == 1).await;
        test.close().await;
        test.wait_until(|| test.asked("job/cancel").len() == 1)
            .await;
        test.reopen().await;
        let again = test.prepare(id).await.unwrap();
        assert_eq!((&again.key, &again.rendered_url), (&before.key, &None));
        test.how(json!({}));
        assert_told!(test, Told::Rendered(_, key, _) if *key == before.key);
        assert_eq!(test.renders().len(), 2);
        test.nothing_more_is_told();
    }

    #[tokio::test]
    async fn the_page_asked_for_longest_ago_makes_room_for_another() {
        let test = Test::start(json!({ "render": "wait" }));
        let mut urls = Vec::new();
        let mut ids = Vec::new();
        for number in 0..PAGES {
            let id = test.add(&format!("Title {number}"));
            urls.push(test.live(id).await);
            ids.push(id);
        }
        // The first is asked for again, so now the second has waited longest.
        assert_eq!(test.live(ids[0]).await, urls[0]);
        assert_eq!(test.previews_made().len(), PAGES);
        test.prepare(test.add("One more")).await.unwrap();
        assert_eq!(test.get(&urls[1]).await.0, 403);
        for url in [&urls[0], &urls[2], &urls[PAGES - 1]] {
            assert_eq!(test.get(url).await.0, 200);
        }
        test.wait_until(|| test.previews_made().len() == PAGES)
            .await;
        // It comes back when it is wanted.
        let back = test.live(ids[1]).await;
        assert_eq!(test.get(&back).await.0, 200);
    }

    #[tokio::test]
    async fn a_page_that_is_ready_after_the_project_closed_is_not_kept() {
        let test = Test::start(json!({}));
        let id = test.add("Title");
        let closed = test.project.closed();
        let root = test.folder.path().join("work").join("preview-late");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("index.html"), "Late").unwrap();
        let address = test.previews.server.open(&root, "index.html").unwrap();
        let url = address.url.clone();
        let page = Page {
            key: "late".into(),
            address: Some(address),
            root: root.clone(),
            closed,
            asked: Instant::now(),
        };
        assert_eq!(test.get(&url).await.0, 200);
        test.close().await;
        let refusal = test.previews.keep(id, page).unwrap_err();
        assert_eq!(refusal, EditError::Closed.to_string());
        assert!(lock(&test.previews.pages).is_empty());
        assert_eq!(test.get(&url).await.0, 403);
        test.wait_until(|| !root.exists()).await;
    }

    #[tokio::test]
    async fn without_a_port_a_graphic_is_still_rendered() {
        let mut test = Test::start_with(json!({}), PreviewServer::without_port());
        let id = test.add("Title");
        let preview = test.prepare(id).await.unwrap();
        assert_eq!((&preview.live_url, &preview.rendered_url), (&None, &None));
        let Told::Rendered(_, key, url) = test.told().await else {
            panic!("it should be rendered");
        };
        assert_eq!(key, preview.key);
        // And shown at once from then on.
        let again = test.prepare(id).await.unwrap();
        assert_eq!((again.live_url, again.rendered_url), (None, Some(url)));
        // Nobody could load a page, so none is made.
        assert!(test.asked("engine/preparePreview").is_empty());
    }

    #[tokio::test]
    async fn a_page_that_cannot_be_made_is_refused_with_a_sentence() {
        let test = Test::start(json!({ "page": "refuse" }));
        let id = test.add("Title");
        let refusal = test.prepare(id).await.unwrap_err();
        assert_eq!(refusal, "The page cannot be read.");
        // A folder that is not in the work folder is neither served nor deleted.
        for page in ["elsewhere", "missing"] {
            test.how(json!({ "page": page }));
            let refusal = test.prepare(id).await.unwrap_err();
            assert_eq!(refusal, "This graphic could not be shown.");
        }
        let folder = test.project.graphic_folder(id).unwrap();
        assert!(folder.join("src/index.html").is_file());
        test.wait_until(|| test.previews_made().is_empty()).await;
        assert!(test.asked("engine/render").is_empty());
        let gone = test.prepare(GraphicId(Uuid::new_v4())).await.unwrap_err();
        assert_eq!(gone, "This graphic is not in the project any more.");
    }

    #[cfg(unix)]
    #[test]
    fn a_cache_that_leads_out_of_the_project_is_not_used() {
        let folder = tempfile::tempdir().unwrap();
        let project = folder.path().join("project");
        fs::create_dir_all(project.join(CACHE[0])).unwrap();
        let elsewhere = folder.path().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, project.join(".motionwright/cache")).unwrap();
        assert!(make_cache(&project).is_err());
        assert!(fs::read_dir(&elsewhere).unwrap().next().is_none());
    }
}
