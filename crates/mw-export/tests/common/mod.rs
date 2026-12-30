//! What the tests share: a project to put clips in, things to put in it, and ways to look at an MP4.
#![allow(dead_code, reason = "not every test file uses all of it")]

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mw_export::{ExportError, Places, Progress, export, plan};
use mw_project::*;
use mw_runtime::{Helper, HelperConfig, Tools};
use serde_json::json;
use tempfile::TempDir;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

/// Far longer than anything here should take, even on a slow machine.
pub const PATIENCE: Duration = Duration::from_secs(300);

/// A project of 320×180. Its folder is made when something is put there.
pub struct Film {
    pub document: Document,
    folder: Option<TempDir>,
}

impl Film {
    pub fn new() -> Film {
        Film {
            document: Document {
                project: Project {
                    format_version: FORMAT_VERSION,
                    id: ProjectId(Uuid::new_v4()),
                    name: "My film".into(),
                    frame_rate: FrameRate::default(),
                    sizes: vec![OutputSize {
                        id: "16x9".into(),
                        width: 320,
                        height: 180,
                    }],
                    tracks: Vec::new(),
                    media: Vec::new(),
                },
                graphics: BTreeMap::new(),
            },
            folder: None,
        }
    }

    pub fn track(&mut self, kind: TrackKind, clips: Vec<Clip>) {
        self.document.project.tracks.push(Track {
            id: TrackId(Uuid::new_v4()),
            kind,
            name: "Track".into(),
            muted: false,
            hidden: false,
            clips,
        });
    }

    /// Adds the file that a source names, unless it is there or names a graphic.
    pub fn media(&mut self, source: ClipSource, kind: MediaKind) {
        let ClipSource::Media { media_id: id } = source else {
            return;
        };
        let media = &mut self.document.project.media;
        if media.iter().any(|item| item.id == id) {
            return;
        }
        media.push(MediaItem {
            id,
            file: format!("media/{}.mp4", media.len()),
            kind,
            length: None,
            width: Some(320),
            height: Some(180),
            has_audio: kind != MediaKind::Image,
        });
    }

    pub fn video(&mut self, length: Frames) -> ClipSource {
        let source = ClipSource::Media {
            media_id: MediaId(Uuid::new_v4()),
        };
        self.media(source, MediaKind::Video);
        self.document.project.media.last_mut().unwrap().length = Some(length);
        source
    }

    /// Adds the graphic that a source names, unless it is there or names a file.
    pub fn graphic(&mut self, source: ClipSource, length: Frames) {
        let ClipSource::Graphic { graphic_id: id } = source else {
            return;
        };
        self.document.graphics.entry(id).or_insert(Graphic {
            format_version: FORMAT_VERSION,
            id,
            name: "Title".into(),
            engine: EngineRef {
                id: "fake".into(),
                version: "1.0.0".into(),
            },
            length,
            settings: Vec::new(),
            values: BTreeMap::new(),
            edited_by_hand: BTreeSet::new(),
        });
    }

    pub fn new_graphic(&mut self, length: Frames) -> ClipSource {
        let source = ClipSource::Graphic {
            graphic_id: GraphicId(Uuid::new_v4()),
        };
        self.graphic(source, length);
        source
    }
}

pub fn clip(source: ClipSource, start: Frames, length: Frames) -> Clip {
    Clip {
        id: ClipId(Uuid::new_v4()),
        source,
        start,
        length,
        trim_start: 0,
        speed_percent: 100,
        volume_percent: 100,
        fade_in: 0,
        fade_out: 0,
        fit: Fit::Cover,
        transition_in: None,
    }
}

pub trait Revealed {
    fn revealed_by(self, matte: ClipSource, length: Frames) -> Self;
}

impl Revealed for Clip {
    fn revealed_by(mut self, matte: ClipSource, length: Frames) -> Clip {
        let ClipSource::Graphic { graphic_id: matte } = matte else {
            panic!("a matte is a graphic");
        };
        self.transition_in = Some(Transition { matte, length });
        self
    }
}

/// The programs that `MW_FFMPEG_PATH` and `MW_FFPROBE_PATH` name, or those on the path.
pub fn tools() -> Tools {
    let named = |name| std::env::var_os(name).map(PathBuf::from);
    let ffmpeg = named("MW_FFMPEG_PATH");
    // On GitHub only the first is named. The other lies beside it.
    let probe = if cfg!(windows) {
        "ffprobe.exe"
    } else {
        "ffprobe"
    };
    let beside = ffmpeg.as_ref().map(|ffmpeg| ffmpeg.with_file_name(probe));
    Tools {
        chrome: "chrome".into(),
        ffmpeg: ffmpeg.unwrap_or("ffmpeg".into()),
        ffprobe: named("MW_FFPROBE_PATH")
            .or(beside)
            .unwrap_or("ffprobe".into()),
    }
}

/// Runs FFmpeg with these arguments, separated by spaces, between the inputs and the output.
pub fn ffmpeg(inputs: &[&Path], arguments: &str, to: &Path) {
    let mut command = Command::new(tools().ffmpeg);
    command.args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y"]);
    let (before, after) = arguments.split_once(" INPUTS").unwrap_or(("", arguments));
    command.args(before.split_whitespace());
    for input in inputs {
        command.arg("-i").arg(input);
    }
    let output = command.args(after.split_whitespace()).arg(to).output();
    let output = output.expect("FFmpeg should be there");
    let log = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{arguments}: {log}");
}

/// The stand-in for the helper, with these environment variables.
pub async fn helper(env: &[(&str, &Path)]) -> Helper {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/engine.mjs");
    let mut config = HelperConfig::new("node".into(), script);
    let env = env.iter();
    config.env = env
        .map(|(name, path)| (name.to_string(), path.to_str().unwrap().to_owned()))
        .collect();
    config.start_timeout = PATIENCE;
    Helper::start(config).await.unwrap()
}

impl Film {
    pub fn folder(&mut self) -> PathBuf {
        let folder = self.folder.get_or_insert_with(|| {
            let folder = tempfile::tempdir().unwrap();
            fs::create_dir(folder.path().join("media")).unwrap();
            fs::create_dir(folder.path().join("saved")).unwrap();
            folder
        });
        folder.path().to_owned()
    }

    /// Where the MP4 goes.
    pub fn target(&mut self) -> PathBuf {
        self.folder().join("saved/My film.mp4")
    }

    pub fn rate(&self) -> FrameRate {
        self.document.project.frame_rate
    }

    /// Has a file made in the project's media folder, and puts it on the list.
    pub fn file(&mut self, name: &str, kind: MediaKind, make: impl FnOnce(&Path)) -> ClipSource {
        let folder = self.folder();
        let file = format!("media/{name}");
        make(&folder.join(&file));
        let source = ClipSource::Media {
            media_id: MediaId(Uuid::new_v4()),
        };
        self.media(source, kind);
        let item = self.document.project.media.last_mut().unwrap();
        item.file = file;
        item.has_audio = false;
        source
    }

    /// A video of `frames` pictures, each of which shows its number.
    pub fn numbered(
        &mut self,
        name: &str,
        frames: usize,
        rate: FrameRate,
        output: &str,
    ) -> ClipSource {
        let raw = tempfile::NamedTempFile::new().unwrap();
        let pictures: Vec<u8> = (0..frames).flat_map(numbered_picture).collect();
        fs::write(raw.path(), pictures).unwrap();
        let arguments = format!(
            "-f rawvideo -pix_fmt yuv420p -s 320x180 -r {}/{} INPUTS -pix_fmt yuv420p {output}",
            rate.num, rate.den
        );
        self.file(name, MediaKind::Video, |to| {
            ffmpeg(&[raw.path()], &arguments, to);
        })
    }

    /// A graphic that the stand-in for the engine draws. See `tests/fixtures/engine.mjs`.
    pub fn drawn(&mut self, look: serde_json::Value, length: Frames) -> ClipSource {
        let source = self.new_graphic(length);
        let ClipSource::Graphic { graphic_id } = source else {
            unreachable!("it was just made");
        };
        let src = self.graphic_folder(graphic_id).join("src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("look.json"), look.to_string()).unwrap();
        source
    }

    pub fn graphic_folder(&mut self, id: GraphicId) -> PathBuf {
        self.folder().join("graphics").join(id.0.to_string())
    }

    pub fn places(&mut self) -> Places {
        let ids = Vec::from_iter(self.document.graphics.keys().copied());
        let graphics = ids.into_iter().map(|id| (id, self.graphic_folder(id)));
        let graphics = graphics.collect();
        let tools = tools();
        Places {
            project: self.folder(),
            graphics,
            to: self.target(),
            engine_context: json!({
                "chromePath": tools.chrome, "ffmpegPath": tools.ffmpeg,
                "ffprobePath": tools.ffprobe, "fontsDir": "fonts", "workDir": "work",
            }),
        }
    }

    pub async fn export_with(&mut self, helper: &Helper) -> Result<PathBuf, ExportError> {
        self.export_as(1, helper, CancellationToken::new(), |_| {})
            .await
    }

    pub async fn export_as(
        &mut self,
        scale: u32,
        helper: &Helper,
        cancel: CancellationToken,
        progress: impl FnMut(Progress) + Send,
    ) -> Result<PathBuf, ExportError> {
        let plan = plan(&self.document, scale);
        let places = self.places();
        let tools = tools();
        let work = export(plan, places, &tools, helper, cancel, progress);
        tokio::time::timeout(PATIENCE, work)
            .await
            .expect("it should not take that long")
    }

    /// Everything that is in the folders where an export works.
    pub fn leftovers(&mut self) -> Vec<String> {
        let folder = self.folder();
        let mut found = Vec::new();
        for place in ["saved", ".motionwright/cache/export"] {
            let entries = fs::read_dir(folder.join(place)).into_iter().flatten();
            let names = entries.map(|entry| entry.unwrap().file_name().into_string().unwrap());
            found.extend(names.map(|name| format!("{place}/{name}")));
        }
        found.sort();
        found
    }
}

/// Which fifth of the picture, from the top, shows the number of a numbered video.
pub const VIDEO_BAND: usize = 0;

/// A picture of 320×180 in 4:2:0. Its upper fifth shows the number: ten bits, the highest first.
fn numbered_picture(number: usize) -> Vec<u8> {
    let mut picture = vec![100; 320 * 180];
    for y in 0..36 {
        for x in 0..320 {
            let bit = number >> (9 - x / 32) & 1;
            picture[y * 320 + x] = if bit == 1 { 235 } else { 16 };
        }
    }
    picture.extend(vec![128; 160 * 90 * 2]);
    picture
}

/// The decoded pictures of an MP4.
pub struct Pictures {
    pub width: usize,
    pub height: usize,
    bytes: Vec<u8>,
}

impl Pictures {
    pub fn of(file: &Path) -> Pictures {
        let raw = tempfile::NamedTempFile::new().unwrap();
        ffmpeg(
            &[file],
            "-map 0:v -fps_mode passthrough -f rawvideo -pix_fmt yuv420p",
            raw.path(),
        );
        let size = asked(file, "v:0", "stream=width,height");
        Pictures {
            width: size["width"].parse().unwrap(),
            height: size["height"].parse().unwrap(),
            bytes: fs::read(raw.path()).unwrap(),
        }
    }

    pub fn count(&self) -> usize {
        self.bytes.len() / self.size()
    }

    fn size(&self) -> usize {
        self.width * self.height * 3 / 2
    }

    /// The colour at a place, whose parts go from 0 to 1.
    pub fn at(&self, frame: usize, x: f64, y: f64) -> [u8; 3] {
        let picture = &self.bytes[frame * self.size()..][..self.size()];
        let x = ((x * self.width as f64) as usize).min(self.width - 1);
        let y = ((y * self.height as f64) as usize).min(self.height - 1);
        let (all, half) = (self.width * self.height, self.width / 2);
        let chroma = y / 2 * half + x / 2;
        [
            picture[y * self.width + x],
            picture[all + chroma],
            picture[all + all / 4 + chroma],
        ]
    }

    /// The number that a fifth of the picture shows.
    pub fn number(&self, frame: usize, band: usize) -> usize {
        let y = (band as f64 + 0.5) / 5.0;
        let bits = (0..10).map(|bit| self.at(frame, (bit as f64 + 0.5) / 10.0, y)[0]);
        bits.fold(0, |number, bit| number * 2 + usize::from(bit > 125))
    }
}

#[track_caller]
pub fn assert_colour(found: [u8; 3], expected: [u8; 3], most: u8, about: &str) {
    let off = found.iter().zip(expected).map(|(a, b)| a.abs_diff(b));
    assert!(
        off.max().unwrap() <= most,
        "{about}: {found:?}, not {expected:?}"
    );
}

/// What FFprobe says of a file.
pub fn asked(file: &Path, stream: &str, entries: &str) -> BTreeMap<String, String> {
    lines_of(file, stream, entries)
        .iter()
        .filter_map(|line| line.split_once('='))
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect()
}

pub fn lines_of(file: &Path, stream: &str, entries: &str) -> Vec<String> {
    let output = Command::new(tools().ffprobe)
        .args(["-v", "error", "-select_streams", stream])
        .args(["-show_entries", entries, "-of", "default=nw=1"])
        .arg(file)
        .output()
        .expect("FFprobe should be there");
    let text = String::from_utf8(output.stdout).unwrap();
    text.lines().map(str::to_owned).collect()
}

/// The left side of a file's sound, at 48 kHz.
pub fn heard(file: &Path) -> Vec<i16> {
    let raw = tempfile::NamedTempFile::new().unwrap();
    ffmpeg(&[file], "-map 0:a -f s16le -ar 48000 -ac 2", raw.path());
    let bytes = fs::read(raw.path()).unwrap();
    let samples = bytes.as_chunks::<4>().0.iter();
    samples
        .map(|[a, b, _, _]| i16::from_le_bytes([*a, *b]))
        .collect()
}

/// The project as an import sees it.
#[derive(Clone)]
struct Shelf {
    folder: PathBuf,
    document: Arc<Document>,
    added: Arc<Mutex<Vec<MediaItem>>>,
}

impl mw_media::Library for Shelf {
    fn folder(&self) -> &Path {
        &self.folder
    }

    fn document(&self) -> Arc<Document> {
        self.document.clone()
    }

    fn closed(&self) -> CancellationToken {
        CancellationToken::new()
    }

    fn add(&self, _: &str, item: MediaItem) -> Result<(), String> {
        self.added.lock().unwrap().push(item);
        Ok(())
    }
}

impl Film {
    /// Brings a file into the project as the app does it, with the length that it finds.
    pub async fn import(&mut self, file: &Path) -> ClipSource {
        let shelf = Shelf {
            folder: self.folder(),
            document: Arc::new(self.document.clone()),
            added: Arc::default(),
        };
        let done = mw_media::import(&shelf, &tools(), file, |_| {}).await;
        let media_id = done.unwrap();
        let item = shelf.added.lock().unwrap().remove(0);
        self.document.project.media.push(item);
        ClipSource::Media { media_id }
    }

    /// Has the copies made that the preview shows in place of an item, and answers with all that is
    /// in the cache then.
    pub async fn prepare_preview(&mut self, source: ClipSource) -> Vec<PathBuf> {
        let ClipSource::Media { media_id } = source else {
            panic!("a graphic has no copies");
        };
        let shelf = Shelf {
            folder: self.folder(),
            document: Arc::new(self.document.clone()),
            added: Arc::default(),
        };
        let cache = mw_media::cache_folder(&shelf.folder);
        let views = mw_media::Views::new(shelf, |_| {});
        let ready = async {
            while views.view(media_id, Some(tools())).unwrap().preparing {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        tokio::time::timeout(PATIENCE, ready).await.unwrap();
        let files = fs::read_dir(cache).unwrap();
        files.map(|file| file.unwrap().path()).collect()
    }

    /// The left side of an item's sound at a speed, as the preview plays it too.
    pub async fn sound_at(&mut self, source: ClipSource, speed_percent: u32) -> Vec<i16> {
        let folder = self.folder();
        let mut items = self.document.project.media.iter();
        let item = items.find(|item| source == ClipSource::Media { media_id: item.id });
        let (tools, go) = (tools(), CancellationToken::new());
        let item = item.expect("a graphic has no sound");
        let sound = mw_media::sound_at_speed(&tools, &folder, item, speed_percent, go);
        heard(&sound.await.unwrap())
    }
}

/// Writes a WAV file at 48 kHz that has the same on both sides.
pub fn write_wav(file: &Path, samples: &[i16]) {
    let bytes = samples.len() as u32 * 4;
    let mut wav = Vec::from(*b"RIFF");
    wav.extend((36 + bytes).to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x02\0");
    wav.extend(48_000_u32.to_le_bytes());
    wav.extend(192_000_u32.to_le_bytes());
    wav.extend(b"\x04\0\x10\0data");
    wav.extend(bytes.to_le_bytes());
    for sample in samples {
        wav.extend([*sample; 2].iter().flat_map(|sample| sample.to_le_bytes()));
    }
    fs::write(file, wav).unwrap();
}
