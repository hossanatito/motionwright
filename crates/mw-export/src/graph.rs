//! What FFmpeg is asked to draw: a stretch of the timeline as one graph of filters.
//!
//! Nothing that a project's author wrote is in a graph. Files are named by their numbers, and all
//! else is numbers and our own words.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fmt::Write;
use std::ops::Range;
use std::path::{Path, PathBuf};

use mw_media::{Clock, PictureFormat, Video, input_arguments};
use mw_project::{Fit, FrameRate, Frames};

use crate::plan::{ExportPlan, Layer, Matte, Size, Source};
use crate::timing::{micros_at, source_frame};

/// A stretch is not longer than this, so that what FFmpeg holds in memory does not grow with the
/// film. In frames.
const LONGEST: Frames = 1800;
/// A stretch does not read more files than this, however little they weigh, unless more are seen at
/// one moment.
const MOST_INPUTS: usize = 8;
/// The encoder orders frames in its own way at the beginning of each stretch. From three frames on
/// it begins each in the same way, so that they can be joined as they are.
const SHORTEST: Frames = 3;

/// Marks frames as BT.709 in limited range.
const BT709: &str = "setparams=range=tv:colorspace=bt709:color_trc=bt709:color_primaries=bt709";
/// How frames are laid over each other: every pixel has its own colour, so that nothing is lost
/// before the last step, and alpha is not multiplied in.
const OVER: &str = "eof_action=pass:repeatlast=0:format=yuv444:alpha=straight";

/// A file that is seen, and what there is to know of it.
#[derive(Debug, Clone, PartialEq)]
pub enum Material {
    Video {
        file: PathBuf,
        /// Upright and with square pixels, as all sizes here.
        size: Size,
        video: Box<Video>,
        clock: Clock,
        /// How long before a moment to begin reading, in millionths of a second.
        run_up: u64,
    },
    Picture {
        file: PathBuf,
        size: Size,
        format: PictureFormat,
    },
    /// What an engine has rendered: exactly as large as the MP4, and at its frame rate.
    Graphic { file: PathBuf },
}

/// How long before a moment to begin reading a file that has an index of its key frames. The
/// second makes up for files that round their times and for frames that lie out of order.
pub const RUN_UP: u64 = 1_000_000;

impl Material {
    /// About how much memory FFmpeg takes for each file of this kind that is open while it draws,
    /// in MB. A file that waits for its turn, or has had it, takes as much as one that is seen.
    ///
    /// Measured with FFmpeg 9.0.2 and the threads of a computer with 16 cores.
    fn weight(&self, canvas: Size) -> f64 {
        let millions = |size: Size| f64::from(size.width) * f64::from(size.height) / 1e6;
        match self {
            // Its frames wait as they are in the file, and as large as they are drawn. Those that
            // are brought to BT.709 with floats are far larger.
            Self::Video { size, video, .. } => {
                let drawn = if video.colour.takes_floats() {
                    80.0
                } else {
                    21.0
                };
                27.0 * millions(*size) + drawn * millions(canvas)
            }
            // It is read once.
            Self::Picture { size, .. } => 0.5 * millions(*size) + 15.0 * millions(canvas),
            Self::Graphic { .. } => 54.0 * millions(canvas),
        }
    }
}

/// How much the files of a stretch may weigh together. With what the encoder takes, an export
/// stays under 2 GB in Full HD and under 4 GB in 4K.
fn most_weight(canvas: Size) -> f64 {
    700.0 + 241.0 * f64::from(canvas.width) * f64::from(canvas.height) / 1e6
}

/// Cuts the timeline into stretches that FFmpeg draws one after the other.
pub fn stretches<'a>(
    plan: &ExportPlan,
    material: impl Fn(Source) -> &'a Material,
) -> Vec<Range<Frames>> {
    // When each file is needed, and what it weighs.
    let mut files = Vec::new();
    for layer in &plan.layers {
        let start = layer.clip.start;
        let mut add = |source, end| {
            files.push((start..end, material(source).weight(plan.pixels())));
        };
        add(layer.source, layer.end());
        if let Some(matte) = layer.matte {
            add(
                Source::Graphic(matte.graphic),
                start.saturating_add(matte.length),
            );
        }
    }
    files.sort_by_key(|(seen, _)| seen.start);

    let mut stretches = Vec::new();
    let mut from = 0;
    while from < plan.length {
        let to = end_of_stretch(plan, &files, from);
        stretches.push(from..to);
        from = to;
    }
    stretches
}

/// `files` are in the order in which they begin to be needed.
fn end_of_stretch(plan: &ExportPlan, files: &[(Range<Frames>, f64)], from: Frames) -> Frames {
    let mut to = plan.length.min(from.saturating_add(LONGEST));
    let (mut open, mut weight) = (0, 0.0);
    for (seen, more) in files.iter().filter(|(seen, _)| seen.end > from) {
        if seen.start >= to {
            break;
        }
        open += 1;
        weight += more;
        let is_too_much = open > MOST_INPUTS || weight > most_weight(plan.pixels());
        // It ends before the first file that is too much. What is seen at its first frame has to
        // be open in any case.
        if is_too_much && seen.start > from {
            to = to.min(seen.start.max(from.saturating_add(SHORTEST)));
            break;
        }
    }
    // Nor is what is left after it too short.
    if plan.length - to < SHORTEST {
        to = plan.length;
    }
    to
}

/// What to give FFmpeg to draw a stretch.
#[derive(Debug, Default)]
pub struct Drawing {
    /// The files and how to read them, one after the other.
    pub inputs: Vec<Vec<OsString>>,
    /// The filters. The finished frames come out at `[out]`, numbered from 0.
    pub graph: String,
    /// What each input has to give, in the order of `inputs`.
    pub needs: Vec<Need>,
}

/// Up to where a source has to have pictures. The graph says on the way where they are: see
/// `Reached`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Need {
    pub source: Source,
    /// The last of its frames that is shown. Before it, the last picture that came is held.
    pub last: u64,
}

/// Reads from FFmpeg's output how far the pictures of each input went. For each frame that passes,
/// the graph prints a line with its number, and one that names the input.
#[derive(Debug, Default)]
pub struct Reached {
    frame: Option<u64>,
    /// The last frame of each input that came.
    pub inputs: BTreeMap<usize, u64>,
}

impl Reached {
    pub fn hear(&mut self, line: &str) {
        if line.starts_with("frame:") {
            let mut words = line.split_whitespace();
            let number = words.find_map(|word| word.strip_prefix("pts:"));
            // It is below 0 only for what lies before the start of a file.
            self.frame = number
                .and_then(|number| number.parse::<i64>().ok())
                .map(|n| n.max(0) as u64);
        } else if let Some((input, _)) = line
            .strip_prefix(MARK)
            .and_then(|line| line.split_once('='))
            && let (Ok(input), Some(frame)) = (input.parse(), self.frame)
        {
            self.inputs.insert(input, frame);
        }
    }
}

/// How the lines begin that name an input.
const MARK: &str = "input";

/// Draws a stretch of the timeline. `material` finds the file of a source.
pub fn draw<'a>(
    plan: &ExportPlan,
    stretch: &Range<Frames>,
    material: impl Fn(Source) -> &'a Material,
) -> Drawing {
    let mut artist = Artist {
        frame_rate: plan.frame_rate,
        canvas: plan.pixels(),
        drawing: Drawing::default(),
    };
    let black = artist.black(stretch.end - stretch.start);
    artist.line(format!("{black}[under0]"));
    let mut under = 0;
    for layer in &plan.layers {
        let seen = layer.clip.start.max(stretch.start)..layer.end().min(stretch.end);
        if seen.is_empty() {
            continue;
        }
        let matte = layer.matte.map(|matte| {
            let of_matte = material(Source::Graphic(matte.graphic));
            (matte, of_matte)
        });
        let (x, y) = artist.layer(under, layer, &seen, material(layer.source), matte);
        let offset = seen.start - stretch.start;
        let above = under + 1;
        artist.line(format!(
            "[layer{under}]setpts=PTS+{offset}[placed{under}];\
             [under{under}][placed{under}]overlay=x={x}:y={y}:{OVER}[under{above}]"
        ));
        under = above;
    }
    // Footage got a colour for every pixel by repeating its own, so this gives back exactly what
    // it had.
    artist.line(format!(
        "[under{under}]scale=flags=area,format=yuv420p,{BT709}[out]"
    ));
    artist.drawing
}

/// Which frames of a source are shown, and when. Frame `i` of a clip shows the source's frame
/// `first + floor(i × num ÷ den)`.
struct Pace {
    first: u64,
    num: u64,
    den: u64,
    /// The first frame of the clip that is drawn.
    from: Frames,
    /// The frame of the source that it shows.
    source_from: u64,
    /// How many frames go by before the picture stands still.
    moving: Frames,
    /// How many frames are drawn.
    length: Frames,
    /// How many frames the source has, if it is known.
    all: Option<Frames>,
}

impl Pace {
    /// The last frame of the source that is shown.
    fn source_last(&self) -> u64 {
        let i = u64::from(self.from + self.moving.max(1) - 1);
        let shown = self.first + i * self.num / self.den;
        self.all
            .map_or(shown, |all| shown.min(u64::from(all.max(1)) - 1))
    }

    fn of_clip(layer: &Layer, seen: &Range<Frames>) -> Pace {
        let clip = &layer.clip;
        let length = seen.end - seen.start;
        // A clip that is held past its end shows its own last frame.
        let from = (seen.start - clip.start).min(clip.length - 1);
        let last = layer.source_length.map_or(u64::MAX, |all| all.into());
        Pace {
            first: clip.trim_start.into(),
            num: clip.speed_percent.into(),
            den: 100,
            from,
            source_from: source_frame(clip, from).min(last.saturating_sub(1)),
            moving: (clip.length - from).min(length),
            length,
            all: layer.source_length,
        }
    }

    fn of_matte(matte: &Matte, from: Frames, length: Frames) -> Pace {
        let (num, den) = (matte.graphic_length.into(), matte.length.into());
        Pace {
            first: 0,
            num,
            den,
            from,
            source_from: u64::from(from) * num / den,
            moving: length,
            length,
            all: Some(matte.graphic_length),
        }
    }
}

/// Where a picture lies on the canvas.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Place {
    x: u32,
    y: u32,
    size: Size,
}

/// How large a picture is drawn, and what of it is seen where. All numbers are even, because that
/// is what 4:2:0 can do.
#[derive(Debug, PartialEq, Eq)]
struct Fitted {
    drawn: Size,
    /// The corner of the part that is seen.
    cut: (u32, u32),
    place: Place,
}

fn fitted(source: Size, canvas: Size, fit: Fit) -> Fitted {
    let across = f64::from(canvas.width) / f64::from(source.width.max(1));
    let down = f64::from(canvas.height) / f64::from(source.height.max(1));
    let times = match fit {
        Fit::Cover => across.max(down),
        Fit::Contain => across.min(down),
    };
    let side = |source: u32, canvas: u32| {
        let side = (f64::from(source.max(1)) * times / 2.0).round() as u32 * 2;
        match fit {
            Fit::Cover => side.max(canvas),
            Fit::Contain => side.clamp(2, canvas),
        }
    };
    let drawn = Size {
        width: side(source.width, canvas.width),
        height: side(source.height, canvas.height),
    };
    let size = Size {
        width: drawn.width.min(canvas.width),
        height: drawn.height.min(canvas.height),
    };
    let middle = |outer: u32, inner: u32| (outer - inner) / 4 * 2;
    Fitted {
        cut: (
            middle(drawn.width, size.width),
            middle(drawn.height, size.height),
        ),
        place: Place {
            x: middle(canvas.width, size.width),
            y: middle(canvas.height, size.height),
            size,
        },
        drawn,
    }
}

impl Fitted {
    /// The filters that cut off what is not seen.
    fn cut(&self) -> String {
        let (Size { width, height }, (x, y)) = (self.place.size, self.cut);
        if self.drawn == self.place.size {
            return "setsar=1".into();
        }
        format!("setsar=1,crop={width}:{height}:{x}:{y}")
    }
}

/// A stream whose picture moves, and how to find a moment in it.
struct Reading<'a> {
    source: Source,
    file: &'a Path,
    stream: &'a str,
    run_up: u64,
    clock: Clock,
}

impl Reading<'_> {
    fn graphic(source: Source, file: &Path) -> Reading<'_> {
        Reading {
            source,
            file,
            stream: "v:0",
            run_up: RUN_UP,
            clock: Clock::default(),
        }
    }
}

struct Artist {
    frame_rate: FrameRate,
    canvas: Size,
    drawing: Drawing,
}

impl Artist {
    fn line(&mut self, text: String) {
        let graph = &mut self.drawing.graph;
        if !graph.is_empty() {
            graph.push_str(";\n");
        }
        graph.push_str(&text);
    }

    /// `last` is the last frame of the source that is shown.
    fn input(&mut self, arguments: Vec<OsString>, source: Source, last: u64) -> usize {
        self.drawing.inputs.push(arguments);
        self.drawing.needs.push(Need { source, last });
        self.drawing.inputs.len() - 1
    }

    fn rate(&self) -> String {
        format!("{}/{}", self.frame_rate.num, self.frame_rate.den)
    }

    fn black(&self, frames: Frames) -> String {
        let Size { width, height } = self.canvas;
        let rate = self.rate();
        format!(
            "color=c=black:s={width}x{height}:r={rate},format=yuv444p,trim=end_frame={frames},\
             {BT709}"
        )
    }

    /// Draws a clip as `[layer…]`, whose frames are numbered from 0. The answer is where its
    /// corner goes.
    fn layer(
        &mut self,
        number: usize,
        layer: &Layer,
        seen: &Range<Frames>,
        material: &Material,
        matte: Option<(Matte, &Material)>,
    ) -> (u32, u32) {
        let pace = Pace::of_clip(layer, seen);
        let (mut steps, place, has_alpha) =
            self.picture(layer.source, material, layer.clip.fit, &pace);
        let corner = (place.x, place.y);

        let from = seen.start - layer.clip.start;
        // The matte, and how many of its frames fall into what is drawn.
        let matte = matte.and_then(|(matte, material)| {
            let length = matte.length.checked_sub(from)?.min(pace.length);
            let pace = Pace::of_matte(&matte, from, length);
            let source = Source::Graphic(matte.graphic);
            (length > 0).then_some((source, material, pace))
        });
        let fades = self.fades(number, layer, seen);
        if (fades.is_some() || matte.is_some()) && !has_alpha {
            steps += ",format=yuva444p";
        }
        if let Some(fades) = fades {
            steps = format!("{steps},{fades}");
        }
        let Some((source, material, of_matte)) = matte else {
            self.line(format!("{steps}[layer{number}]"));
            return corner;
        };
        self.line(format!(
            "{steps},split[whole{number}][copy{number}];[copy{number}]alphaextract[own{number}]"
        ));
        self.matte(number, (source, material), &of_matte, pace.length, place);
        self.line(format!(
            "[own{number}][matte{number}]blend=all_mode=multiply[alpha{number}];\
             [whole{number}][alpha{number}]alphamerge[layer{number}]"
        ));
        corner
    }

    /// The filters that make a clip see-through where it fades, if it does.
    fn fades(&self, number: usize, layer: &Layer, seen: &Range<Frames>) -> Option<String> {
        let opacity = |frame| layer.shown(frame).map_or(0.0, |shown| shown.opacity);
        let first = opacity(seen.start);
        let mut commands = Vec::new();
        let mut before = first;
        for frame in seen.clone().skip(1) {
            let now = opacity(frame);
            if now == before {
                continue;
            }
            before = now;
            // Half a frame early, so that no rounding puts it off to the next frame.
            let half_frames = u64::from(frame - seen.start) * 2 - 1;
            let time = seconds(micros_at(half_frames, self.frame_rate) / 2);
            commands.push(format!("{time} lutyuv@fade{number} a round(val*{now:.6})"));
        }
        if commands.is_empty() && first == 1.0 {
            return None;
        }
        // By itself this filter brings the colours into the usual range as well. A stretch without a
        // fade does not, and the colours of one clip would differ between them.
        let set = format!("lutyuv@fade{number}=y=val:u=val:v=val:a='round(val*{first:.6})'");
        Some(match commands.is_empty() {
            true => set,
            false => format!("sendcmd=c='{}',{set}", commands.join(";")),
        })
    }

    /// Reads a clip's picture and brings it to its size and to BT.709, with a colour for every
    /// pixel. The answer also tells where it goes, and whether it has alpha.
    fn picture(
        &mut self,
        source: Source,
        material: &Material,
        fit: Fit,
        pace: &Pace,
    ) -> (String, Place, bool) {
        let whole = Place {
            x: 0,
            y: 0,
            size: self.canvas,
        };
        let length = pace.length;
        match material {
            Material::Graphic { file } => {
                let steps = self.moving(&Reading::graphic(source, file), "", pace);
                let look = format!("{BT709},format=yuva444p");
                (format!("{steps},{look},{}", still(length)), whole, true)
            }
            Material::Video {
                file,
                size,
                video,
                clock,
                run_up,
            } => {
                let fitted = fitted(*size, self.canvas, fit);
                let Size { width, height } = fitted.drawn;
                let first = match video.is_interlaced {
                    true => "bwdif=mode=send_frame,",
                    false => "",
                };
                let stream = video.stream.to_string();
                let reading = Reading {
                    source,
                    file,
                    stream: &stream,
                    run_up: *run_up,
                    clock: clock.clone(),
                };
                let steps = self.moving(&reading, first, pace);
                let look = format!(
                    "scale={width}:{height},{},{},scale=flags=neighbor,format=yuv444p",
                    fitted.cut(),
                    video.colour.to_bt709()
                );
                let steps = format!("{steps},{look},{}", still(length));
                (steps, fitted.place, false)
            }
            Material::Picture { file, size, format } => {
                let input = self.input(input_arguments(file, Some(*format)), source, 0);
                let fitted = fitted(*size, self.canvas, fit);
                let Size { width, height } = fitted.drawn;
                let has_alpha = matches!(format, PictureFormat::Png | PictureFormat::Webp);
                let look = if has_alpha {
                    // A place that cannot be seen has a colour too, which must not mix into
                    // those beside it.
                    format!(
                        "format=gbrap16le,premultiply=inplace=1,scale={width}:{height},\
                         unpremultiply=inplace=1,scale=out_color_matrix=bt709:out_range=tv,\
                         format=yuva444p"
                    )
                } else {
                    format!(
                        "scale={width}:{height}:out_color_matrix=bt709:out_range=tv,\
                         format=yuv444p"
                    )
                };
                let steps = format!(
                    "[{input}:v:0]fps=fps={}:start_time=0,trim=end_frame=1,{},{look},{},{BT709},{}",
                    self.rate(),
                    told(input),
                    fitted.cut(),
                    still(length)
                );
                (steps, fitted.place, has_alpha)
            }
        }
    }

    /// Reads the frames that a clip shows of a file whose picture moves, each at its time.
    fn moving(&mut self, reading: &Reading, first: &str, pace: &Pace) -> String {
        let Reading {
            source,
            file,
            stream,
            run_up,
            ref clock,
        } = *reading;
        let start = micros_at(pace.source_from, self.frame_rate);
        let mut arguments = Vec::new();
        if start > run_up {
            // It then begins at a key frame before that, and in rare files far earlier. What
            // comes too early is dropped below, however much it is.
            arguments.extend(["-noaccurate_seek", "-ss"].map(OsString::from));
            let place = clock.seek((start - run_up) as f64 / 1_000_000.0);
            arguments.push(format!("{place:.6}").into());
        }
        arguments.extend(input_arguments(file, None));
        let last = pace.source_last();
        let input = self.input(arguments, source, last);

        let rate = self.rate();
        // As for the copy that the preview plays: a frame shows the last picture at or before its
        // time, and a millisecond later is still in time. Times count from the file's own start,
        // without what its clock leaves out.
        let mut steps = format!(
            "[{input}:{stream}]{first}{},setpts=PTS-1000,fps=fps={rate}:round=up,{}",
            clock.picture(),
            told(input)
        );
        let Pace {
            first,
            num,
            den,
            from,
            moving,
            ..
        } = pace;
        // The last picture that there is goes on for ever, whatever comes. This has to be done
        // before the frames get new numbers, or the last ones are lost.
        steps += ",tpad=stop=-1:stop_mode=clone";
        // From the number of a frame in the source to that in the clip where it is first shown.
        // Of several with one number, such as all that come too early, the last is shown. The first
        // is also shown before its time.
        // Writing to a text does not fail.
        let _ = write!(
            steps,
            ",setpts='max(ceil((PTS-{first})*{den}/{num})-{from},0)',fps=fps={rate}:start_time=0,\
             trim=end_frame={moving}"
        );
        steps
    }

    /// Draws how much of a clip is seen as `[matte…]`: white where all of it is, black where
    /// nothing is. After the transition it is all white.
    fn matte(
        &mut self,
        number: usize,
        (source, material): (Source, &Material),
        pace: &Pace,
        length: Frames,
        place: Place,
    ) {
        let Material::Graphic { file } = material else {
            // A matte is always a graphic.
            unreachable!("a matte that is not a graphic");
        };
        let moving = self.moving(&Reading::graphic(source, file), "", pace);
        let under = self.black(pace.length);
        let still_matte = still(pace.length);
        self.line(format!(
            "{moving},{BT709},format=yuva444p,{still_matte}[bright{number}];\
             {under}[dark{number}]"
        ));
        let Place { x, y, size } = place;
        let Size { width, height } = size;
        // Where the matte is see-through, the black under it counts.
        self.line(format!(
            "[dark{number}][bright{number}]overlay={OVER},crop={width}:{height}:{x}:{y},\
             tpad=stop=-1:stop_mode=add:color=white,trim=end_frame={length},setpts=N,\
             extractplanes=y,lut=c0='clip(round((val-16)*255/219),0,255)'[matte{number}]"
        ));
    }
}

/// The filters that tell of each frame that comes from an input: see `Reached`.
fn told(input: usize) -> String {
    let key = format!("{MARK}{input}");
    // Each line goes out by itself, because FFmpeg tells its progress in the same place.
    format!("metadata=mode=add:key={key}:value=1,metadata=mode=print:key={key}:file=-:direct=1")
}

/// The filters that hold the last frame until there are so many, and number them from 0.
fn still(length: Frames) -> String {
    format!("tpad=stop=-1:stop_mode=clone,setpts=N,trim=end_frame={length}")
}

/// As FFmpeg reads a time.
fn seconds(micros: u64) -> String {
    format!("{}.{:06}", micros / 1_000_000, micros % 1_000_000)
}

#[cfg(test)]
mod tests {
    #![expect(
        clippy::single_range_in_vec_init,
        reason = "a film can have a single clip"
    )]

    use mw_media::Colour;
    use mw_project::{Clip, ClipId, ClipSource, GraphicId, MediaId};
    use uuid::Uuid;

    use super::*;

    fn size(width: u32, height: u32) -> Size {
        Size { width, height }
    }

    #[test]
    fn cover_fills_the_frame_and_contain_shows_the_whole_picture() {
        let wide = size(1920, 1080);
        let tall = size(1080, 1920);
        let covered = fitted(wide, tall, Fit::Cover);
        assert_eq!(covered.drawn, size(3414, 1920));
        assert_eq!(covered.cut, (1166, 0));
        assert_eq!((covered.place.x, covered.place.y), (0, 0));
        assert_eq!(covered.place.size, tall);

        let contained = fitted(wide, tall, Fit::Contain);
        assert_eq!(contained.drawn, size(1080, 608));
        assert_eq!(contained.cut, (0, 0));
        assert_eq!((contained.place.x, contained.place.y), (0, 656));
        assert_eq!(contained.place.size, contained.drawn);

        for fit in [Fit::Cover, Fit::Contain] {
            let same = fitted(size(3840, 2160), wide, fit);
            assert_eq!((same.drawn, same.place.size), (wide, wide));
        }
    }

    #[test]
    fn odd_and_extreme_sizes_stay_even_and_inside() {
        for source in [size(1, 1), size(641, 361), size(4000, 3), size(3, 4000)] {
            for canvas in [size(1920, 1080), size(1080, 1080), size(16, 8192)] {
                for fit in [Fit::Cover, Fit::Contain] {
                    let Fitted { drawn, cut, place } = fitted(source, canvas, fit);
                    let numbers = [drawn.width, drawn.height, cut.0, cut.1, place.x, place.y];
                    assert!(numbers.iter().all(|number| number % 2 == 0));
                    assert!(cut.0 + place.size.width <= drawn.width);
                    assert!(cut.1 + place.size.height <= drawn.height);
                    assert!(place.x + place.size.width <= canvas.width);
                    assert!(place.y + place.size.height <= canvas.height);
                    assert!(place.size.width > 0 && place.size.height > 0);
                }
            }
        }
    }

    /// A plan of clips that begin and end at these frames.
    fn plan_of(clips: &[Range<Frames>]) -> ExportPlan {
        let layer = |seen: &Range<Frames>| Layer {
            clip: Clip {
                id: ClipId(Uuid::nil()),
                source: ClipSource::Media {
                    media_id: MediaId(Uuid::nil()),
                },
                start: seen.start,
                length: seen.end - seen.start,
                trim_start: 0,
                speed_percent: 100,
                volume_percent: 100,
                fade_in: 0,
                fade_out: 0,
                fit: Fit::Cover,
                transition_in: None,
            },
            source: Source::Media(MediaId(Uuid::nil())),
            source_length: None,
            hold: 0,
            matte: None,
        };
        ExportPlan {
            scale: 1,
            size: size(16, 16),
            frame_rate: FrameRate { num: 30, den: 1 },
            length: clips.iter().map(|clip| clip.end).max().unwrap_or(0),
            layers: clips.iter().map(layer).collect(),
            sounds: Vec::new(),
            graphics: Vec::new(),
            media: Vec::new(),
            missing: Vec::new(),
        }
    }

    #[test]
    fn how_far_each_input_went_is_read_between_the_lines_of_progress() {
        let mut reached = Reached::default();
        for line in [
            "frame:0    pts:7       pts_time:0.233333",
            "input0=1",
            "frame=12",
            "frame:1    pts:8       pts_time:0.266667",
            "input0=1",
            "frame:0    pts:-3      pts_time:-0.1",
            "input12=1",
            "out_time_us=400000",
            "progress=continue",
        ] {
            reached.hear(line);
        }
        assert_eq!(reached.inputs, BTreeMap::from([(0, 8), (12, 0)]));
    }

    fn footage(size: Size, is_hdr: bool) -> Material {
        let name = |name: &str| name.to_owned();
        let colour = match is_hdr {
            true => Colour {
                transfer: name("arib-std-b67"),
                matrix: name("bt2020nc"),
                primaries: name("bt2020"),
                range: name("tv"),
                lines: size.height,
            },
            false => Colour::default(),
        };
        let video = Video {
            stream: 0,
            codec: name("hevc"),
            pixels: name("yuv420p10le"),
            is_turned: false,
            is_interlaced: false,
            file_start: 0,
            has_square_pixels: true,
            colour,
            is_mp4: true,
            starts_after: 0.0,
            average_rate: None,
        };
        Material::Video {
            file: PathBuf::new(),
            size,
            video: Box::new(video),
            clock: Clock::default(),
            run_up: RUN_UP,
        }
    }

    /// How many files of each kind are open at once, at most. Each holds pictures in memory as
    /// long as the stretch lasts, and one of HDR far more than others.
    #[test]
    fn what_a_stretch_holds_open_goes_by_what_it_weighs() {
        let (small, hd, uhd) = (size(1280, 720), size(1920, 1080), size(3840, 2160));
        let title = Material::Graphic {
            file: PathBuf::new(),
        };
        // The size of the MP4, the footage, HDR or not, how long each cut is, how many graphics
        // lie over all of them, and how many cuts are open at most.
        for (canvas, of, is_hdr, each, graphics, most) in [
            (uhd, uhd, true, 48, 0, 3),
            (uhd, uhd, true, 48, 2, 2),
            (uhd, uhd, true, 12, 2, 2),
            // The frame that is left at the end does not stand alone.
            (uhd, uhd, true, 1, 0, 4),
            (uhd, uhd, false, 48, 0, 6),
            (uhd, uhd, false, 12, 2, 4),
            (hd, uhd, true, 12, 0, 3),
            (hd, uhd, true, 12, 2, 2),
            (hd, uhd, false, 12, 2, 3),
            // What is usual is as it was.
            (hd, hd, false, 12, 0, 8),
            (small, hd, false, 12, 2, 6),
        ] {
            let cuts = (0..40).map(|n| n * each..(n + 1) * each);
            let mut clips = Vec::from_iter(cuts.clone());
            clips.extend(vec![0..40 * each; graphics]);
            let mut plan = plan_of(&clips);
            plan.size = canvas;
            for layer in plan.layers.iter_mut().skip(40) {
                layer.source = Source::Graphic(GraphicId(Uuid::nil()));
            }
            let footage = footage(of, is_hdr);
            let all = stretches(&plan, |source| match source {
                Source::Media(_) => &footage,
                Source::Graphic(_) => &title,
            });
            let open = |stretch: &Range<Frames>| {
                let open = cuts.clone();
                open.filter(|cut| cut.start < stretch.end && cut.end > stretch.start)
                    .count()
            };
            let about = format!("{canvas:?} {of:?} {is_hdr} {each} {graphics}");
            assert_eq!(all.iter().map(open).max(), Some(most), "{about}");
            // They go on where the one before ended, and begin with a cut.
            assert_eq!(all.last().map(|last| last.end), Some(plan.length));
            for (before, stretch) in all.iter().zip(&all[1..]) {
                assert_eq!(before.end, stretch.start);
                assert!(stretch.end - stretch.start >= SHORTEST, "{about}");
                if each > 1 {
                    assert!(stretch.start.is_multiple_of(each), "{about}");
                }
            }
        }
    }

    #[test]
    fn stretches_cover_everything_and_stay_small() {
        let light = Material::Graphic {
            file: PathBuf::new(),
        };
        let short = Vec::from_iter((0..300).map(|n| n * 11..(n + 1) * 11));
        let long = 0..108_000;
        let at_once = vec![0..5000; 20];
        for (clips, most) in [
            (short, MOST_INPUTS),
            (vec![long.clone()], 1),
            (vec![long, 100_000..100_001], 2),
            (at_once, 20),
            // What is left at the end is too short to stand alone.
            (vec![0..LONGEST + 5], 1),
        ] {
            let plan = plan_of(&clips);
            let all = stretches(&plan, |_| &light);
            let mut at = 0;
            for stretch in &all {
                assert_eq!(stretch.start, at);
                at = stretch.end;
                let length = stretch.end - stretch.start;
                assert!((SHORTEST..LONGEST + SHORTEST).contains(&length));
                let open = clips
                    .iter()
                    .filter(|clip| clip.start < stretch.end && clip.end > stretch.start);
                assert!(open.count() <= most, "{stretch:?}");
            }
            assert_eq!(at, plan.length);
        }
        assert_eq!(stretches(&plan_of(&[0..1]), |_| &light), vec![0..1]);
    }
}
