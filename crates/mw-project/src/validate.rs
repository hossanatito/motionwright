//! The rules a file must keep beyond having the right shape.
//!
//! Only what one file can show on its own is checked here. Whether a graphic
//! that a project names exists, and how long it is, is known once its folder
//! has been read.

use std::collections::{HashMap, HashSet};
use std::hash::Hash;

use serde::{Deserialize, Serialize};

use crate::{
    Clip, ClipSource, FORMAT_VERSION, FrameRate, Graphic, MediaId, MediaItem, MediaKind, Project,
    Setting, SettingKind, SettingValue, Track, TrackKind,
};

/// One broken rule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    /// Where, such as `tracks[0].clips[2].length`.
    pub path: String,
    pub message: String,
}

#[derive(Default)]
struct Problems(Vec<Problem>);

impl Problems {
    fn add(&mut self, path: impl Into<String>, message: impl Into<String>) {
        self.0.push(Problem {
            path: path.into(),
            message: message.into(),
        });
    }

    fn version(&mut self, found: u32) {
        if found != FORMAT_VERSION {
            self.add(
                "formatVersion",
                "The format number is not one this app writes.",
            );
        }
    }

    fn unique<T: Eq + Hash>(&mut self, seen: &mut HashSet<T>, id: T, path: impl Into<String>) {
        if !seen.insert(id) {
            self.add(path, "This id is used more than once.");
        }
    }
}

pub fn validate_project(project: &Project) -> Vec<Problem> {
    let mut problems = Problems::default();
    problems.version(project.format_version);
    check_frame_rate(&mut problems, project.frame_rate);
    check_sizes(&mut problems, project);

    let mut media = HashMap::new();
    for (i, item) in project.media.iter().enumerate() {
        if media.insert(item.id, item).is_some() {
            problems.add(format!("media[{i}].id"), "This id is used more than once.");
        }
        if !(item.file.starts_with("media/") && is_safe_path(&item.file)) {
            problems.add(
                format!("media[{i}].file"),
                "The file must be inside the project's media folder.",
            );
        }
        if item.kind != MediaKind::Image && item.length == Some(0) {
            problems.add(format!("media[{i}].length"), "This file has no length.");
        }
        for (side, pixels) in [("width", item.width), ("height", item.height)] {
            if pixels == Some(0) {
                problems.add(format!("media[{i}].{side}"), "This file has no size.");
            }
        }
    }

    let mut track_ids = HashSet::new();
    let mut clip_ids = HashSet::new();
    for (t, track) in project.tracks.iter().enumerate() {
        problems.unique(&mut track_ids, track.id, format!("tracks[{t}].id"));
        for (c, clip) in track.clips.iter().enumerate() {
            let path = format!("tracks[{t}].clips[{c}]");
            problems.unique(&mut clip_ids, clip.id, format!("{path}.id"));
            check_clip(&mut problems, &path, track.kind, clip, &media);
        }
        check_overlaps(&mut problems, t, track);
    }
    problems.0
}

fn check_frame_rate(problems: &mut Problems, rate: FrameRate) {
    let (num, den) = (u64::from(rate.num), u64::from(rate.den));
    if num == 0 {
        problems.add("frameRate.num", "The frame rate cannot be zero.");
    } else if den == 0 {
        problems.add("frameRate.den", "The frame rate cannot be divided by zero.");
    } else if num < den || num > 240 * den {
        problems.add(
            "frameRate",
            "The frame rate must be from 1 to 240 frames a second.",
        );
    }
}

fn check_sizes(problems: &mut Problems, project: &Project) {
    if project.sizes.is_empty() {
        problems.add("sizes", "A project needs at least one size.");
    }
    let mut ids = HashSet::new();
    for (i, size) in project.sizes.iter().enumerate() {
        if !is_plain_name(&size.id) {
            problems.add(format!("sizes[{i}].id"), BAD_NAME);
        }
        problems.unique(&mut ids, size.id.as_str(), format!("sizes[{i}].id"));
        // H.264, which the export writes, needs even sides.
        for (side, pixels) in [("width", size.width), ("height", size.height)] {
            if !(16..=8192).contains(&pixels) || pixels % 2 != 0 {
                problems.add(
                    format!("sizes[{i}].{side}"),
                    "Width and height must be even numbers from 16 to 8192.",
                );
            }
        }
    }
}

fn check_clip(
    problems: &mut Problems,
    path: &str,
    track: TrackKind,
    clip: &Clip,
    media: &HashMap<MediaId, &MediaItem>,
) {
    if clip.length == 0 {
        problems.add(format!("{path}.length"), "A clip cannot be empty.");
    }
    if clip.start.checked_add(clip.length).is_none() {
        problems.add(
            format!("{path}.length"),
            "The clip ends too far along the timeline.",
        );
    }
    if !(10..=1000).contains(&clip.speed_percent) {
        problems.add(
            format!("{path}.speedPercent"),
            "Speed must be from 10% to 1000%.",
        );
    }
    if clip.volume_percent > 200 {
        problems.add(
            format!("{path}.volumePercent"),
            "Volume can be 200% at most.",
        );
    }
    if clip.fade_in > clip.length {
        problems.add(
            format!("{path}.fadeIn"),
            "The fade is longer than the clip.",
        );
    } else if u64::from(clip.fade_in) + u64::from(clip.fade_out) > u64::from(clip.length) {
        problems.add(
            format!("{path}.fadeOut"),
            "The fades are longer than the clip.",
        );
    }
    if let Some(transition) = clip.transition_in {
        if track == TrackKind::Sound {
            problems.add(
                format!("{path}.transitionIn"),
                "Sound cannot have a transition. Use a fade.",
            );
        } else if transition.length == 0 || transition.length > clip.length {
            problems.add(
                format!("{path}.transitionIn.length"),
                "A transition must be at least one frame and no longer than its clip.",
            );
        }
    }
    check_source(problems, path, track, clip, media);
}

fn check_source(
    problems: &mut Problems,
    path: &str,
    track: TrackKind,
    clip: &Clip,
    media: &HashMap<MediaId, &MediaItem>,
) {
    let source = format!("{path}.source");
    let media_id = match clip.source {
        ClipSource::Graphic { .. } => {
            if track == TrackKind::Sound {
                problems.add(source, "A graphic cannot go on a sound track.");
            }
            return;
        }
        ClipSource::Media { media_id } => media_id,
    };
    let Some(item) = media.get(&media_id) else {
        problems.add(
            format!("{source}.mediaId"),
            "The file this clip uses is not in the project.",
        );
        return;
    };
    // Otherwise a graphics track and a footage track hold the same things.
    if track == TrackKind::Sound {
        if item.kind == MediaKind::Image || !item.has_audio {
            problems.add(source, "This file has no sound.");
        }
    } else if item.kind == MediaKind::Audio {
        problems.add(source, "Sounds go on a sound track.");
    }
    // A picture can be shown for any length of time.
    if item.kind == MediaKind::Image {
        return;
    }
    if let Some(available) = item.length {
        // In hundredths of a frame, so that speed needs no rounding.
        let needed = u128::from(clip.trim_start) * 100
            + u128::from(clip.length) * u128::from(clip.speed_percent);
        if needed > u128::from(available) * 100 {
            problems.add(
                format!("{path}.length"),
                "The clip runs past the end of its file.",
            );
        }
    }
}

/// Clips on a track may not overlap, except a clip with a transition, which
/// may begin exactly its transition's length before the earlier clip ends.
fn check_overlaps(problems: &mut Problems, t: usize, track: &Track) {
    let mut order: Vec<(usize, &Clip)> = track
        .clips
        .iter()
        .enumerate()
        .filter(|(_, clip)| clip.length > 0)
        .collect();
    order.sort_by_key(|&(_, clip)| clip.start);

    // Of the clips that began earlier: the start and end of the one that ends
    // last, and the next latest end. That is enough to check each clip once.
    let mut latest: Option<(u64, u64)> = None;
    let mut next_end = 0;
    for (c, clip) in order {
        let start = u64::from(clip.start);
        let end = start + u64::from(clip.length);
        let overlaps = latest.is_some_and(|(_, earlier_end)| earlier_end > start);
        let path = format!("tracks[{t}].clips[{c}]");

        match clip.transition_in {
            Some(transition) if track.kind != TrackKind::Sound => {
                if latest.is_none_or(|(_, earlier_end)| earlier_end < start) {
                    problems.add(
                        format!("{path}.transitionIn"),
                        "A transition needs a clip just before it.",
                    );
                } else if overlaps {
                    let fits = latest.is_some_and(|(earlier_start, earlier_end)| {
                        next_end <= start
                            && earlier_start < start
                            && earlier_end <= end
                            && earlier_end - start == u64::from(transition.length)
                    });
                    if !fits {
                        problems.add(
                            format!("{path}.start"),
                            "Clips may only overlap by the length of the transition.",
                        );
                    }
                }
            }
            _ if overlaps => {
                problems.add(format!("{path}.start"), "This clip overlaps another.");
            }
            _ => {}
        }

        match latest {
            Some((_, earlier_end)) if end <= earlier_end => next_end = next_end.max(end),
            _ => {
                next_end = latest.map_or(0, |(_, earlier_end)| earlier_end);
                latest = Some((start, end));
            }
        }
    }
}

pub fn validate_graphic(graphic: &Graphic) -> Vec<Problem> {
    let mut problems = Problems::default();
    problems.version(graphic.format_version);
    if !is_plain_name(&graphic.engine.id) {
        problems.add("engine.id", BAD_NAME);
    }
    if graphic.engine.version.is_empty() {
        problems.add("engine.version", "The engine's version is missing.");
    }
    if graphic.length == 0 {
        problems.add("length", "A graphic cannot be empty.");
    }

    let mut settings: HashMap<&str, &Setting> = HashMap::new();
    for (i, setting) in graphic.settings.iter().enumerate() {
        let path = format!("settings[{i}]");
        if !is_plain_name(&setting.id) {
            problems.add(format!("{path}.id"), BAD_NAME);
        }
        if settings.contains_key(setting.id.as_str()) {
            problems.add(format!("{path}.id"), "This id is used more than once.");
        } else {
            settings.insert(&setting.id, setting);
        }
        check_definition(&mut problems, &path, &setting.kind);
    }

    for (id, value) in &graphic.values {
        let path = format!("values.{id}");
        match settings.get(id.as_str()) {
            None => problems.add(path, "There is no setting with this name."),
            Some(setting) => {
                if let Err(message) = fits(&setting.kind, value) {
                    problems.add(path, message);
                }
            }
        }
    }
    for id in &graphic.edited_by_hand {
        let path = format!("editedByHand.{id}");
        if !settings.contains_key(id.as_str()) {
            problems.add(path, "There is no setting with this name.");
        } else if !graphic.values.contains_key(id) {
            problems.add(path, "The value changed by hand is missing.");
        }
    }
    problems.0
}

/// Checks a setting's own limits and default.
fn check_definition(problems: &mut Problems, path: &str, kind: &SettingKind) {
    let default = match kind {
        SettingKind::Text { default, .. } | SettingKind::Colour { default } => {
            Some(SettingValue::Text(default.clone()))
        }
        SettingKind::Choice { default, options } => {
            if options.is_empty() {
                problems.add(format!("{path}.options"), "There is nothing to choose.");
                return;
            }
            let mut seen = HashSet::new();
            for (i, option) in options.iter().enumerate() {
                if !seen.insert(&option.value) {
                    problems.add(
                        format!("{path}.options[{i}].value"),
                        "This choice is listed twice.",
                    );
                }
            }
            Some(SettingValue::Text(default.clone()))
        }
        SettingKind::Number {
            default,
            min,
            max,
            step,
        } => {
            let mut sound = true;
            for (name, limit) in [("min", min), ("max", max), ("step", step)] {
                if limit.is_some_and(|limit| !limit.is_finite()) {
                    problems.add(format!("{path}.{name}"), "This is not a number.");
                    sound = false;
                }
            }
            if step.is_some_and(|step| step <= 0.0) {
                problems.add(format!("{path}.step"), "The step must be above zero.");
            }
            if matches!((min, max), (Some(min), Some(max)) if min > max) {
                problems.add(format!("{path}.max"), "The largest is below the smallest.");
                sound = false;
            }
            sound.then_some(SettingValue::Number(*default))
        }
        SettingKind::Image { default } => default.clone().map(SettingValue::Text),
        SettingKind::Toggle { .. } | SettingKind::Font { .. } => None,
    };
    if let Some(default) = default
        && let Err(message) = fits(kind, &default)
    {
        problems.add(format!("{path}.default"), message);
    }
}

/// Whether a value suits a setting, or why not.
fn fits(kind: &SettingKind, value: &SettingValue) -> Result<(), &'static str> {
    use SettingValue::{Number, Text, Toggle};
    let (ok, message) = match (kind, value) {
        (SettingKind::Text { max_length, .. }, Text(text)) => (
            max_length.is_none_or(|max| text.chars().count() as u64 <= u64::from(max)),
            "This text is too long.",
        ),
        (SettingKind::Number { min, max, .. }, Number(number)) => (
            number.is_finite()
                && min.is_none_or(|min| *number >= min)
                && max.is_none_or(|max| *number <= max),
            "This number is outside what is allowed.",
        ),
        (SettingKind::Colour { .. }, Text(text)) => (
            is_colour(text),
            "A colour is written as #RRGGBB or #RRGGBBAA.",
        ),
        (SettingKind::Choice { options, .. }, Text(text)) => (
            options.iter().any(|option| option.value == *text),
            "This is not one of the choices.",
        ),
        // Empty text means no picture.
        (SettingKind::Image { .. }, Text(text)) => (
            text.is_empty() || is_safe_path(text),
            "The picture must be a file inside the project.",
        ),
        (SettingKind::Toggle { .. }, Toggle(_)) | (SettingKind::Font { .. }, Text(_)) => {
            return Ok(());
        }
        _ => (false, "This is the wrong kind of value for this setting."),
    };
    if ok { Ok(()) } else { Err(message) }
}

const BAD_NAME: &str =
    "An id is 1 to 64 letters, digits, dots, dashes or underscores, and does not start with a dot.";

fn is_plain_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

fn is_colour(text: &str) -> bool {
    text.strip_prefix('#')
        .is_some_and(|hex| matches!(hex.len(), 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// A relative path with `/` separators that stays inside the folder it starts
/// from and names an ordinary file on Windows.
pub(crate) fn is_safe_path(path: &str) -> bool {
    path.split('/').all(|part| {
        !part.is_empty()
            // Windows drops these, so ".. " would become "..".
            && !part.ends_with(['.', ' '])
            && !part.contains(|c: char| c.is_control() || r#"\:*?"<>|"#.contains(c))
            && !is_device_name(part)
    })
}

/// Windows opens a device, not a file, for names such as `CON` and `nul.txt`.
pub(crate) fn is_device_name(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or(part);
    let stem = stem.trim_end_matches(' ').to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let Some(number) = stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
    else {
        return false;
    };
    matches!(
        number,
        "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
    )
}
