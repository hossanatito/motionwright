//! The project rules: what can only be checked with the whole folder at hand. None of them
//! stops a project from opening.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::Path;

use crate::disk::is_there;
use crate::{
    Clip, ClipId, ClipSource, Document, Graphic, GraphicId, MediaKind, Problem, SettingKind,
    SettingValue,
};

/// A graphic's folder that could not be used.
#[derive(Debug, Clone)]
pub(crate) struct Unusable {
    /// The folder's name in `graphics/`.
    pub folder: String,
    /// If it could be read at all.
    pub id: Option<GraphicId>,
    pub message: String,
}

/// The clips whose graphic, or whose transition's, is not in the document or is too short.
pub(crate) fn clips_without_graphic(document: &Document) -> BTreeSet<ClipId> {
    let Document { project, graphics } = document;
    let clips = project.tracks.iter().flat_map(|track| &track.clips);
    let without = clips.filter(|clip| {
        let shows_nothing = match &clip.source {
            ClipSource::Media { .. } => false,
            ClipSource::Graphic { graphic_id } => {
                let graphic = graphics.get(graphic_id);
                graphic.is_none_or(|graphic| runs_past(clip, graphic))
            }
        };
        let matte = clip.transition_in.map(|transition| transition.matte);
        shows_nothing || matte.is_some_and(|matte| !graphics.contains_key(&matte))
    });
    without.map(|clip| clip.id).collect()
}

fn runs_past(clip: &Clip, graphic: &Graphic) -> bool {
    // In hundredths of a frame, so that speed needs no rounding.
    let needed = u128::from(clip.trim_start) * 100
        + u128::from(clip.length) * u128::from(clip.speed_percent);
    needed > u128::from(graphic.length) * 100
}

/// What the project rules find. `folders` has the name of each graphic's folder.
///
/// Two rules need what the engines and the app's fonts bring, and are not checked here: that a
/// font is there, and that a graphic's engine is.
pub(crate) fn find_problems(
    document: &Document,
    root: &Path,
    folders: &BTreeMap<GraphicId, String>,
    unusable: &[Unusable],
) -> Vec<Problem> {
    let Document { project, graphics } = document;
    let mut problems = Vec::new();
    let mut add = |path: String, message: String| problems.push(Problem { path, message });

    let missing_media: HashMap<_, _> = project
        .media
        .iter()
        .filter(|item| !is_there(root, &item.file))
        .map(|item| (item.id, item))
        .collect();
    let missing_pictures: HashMap<_, _> = graphics
        .values()
        .filter_map(|graphic| {
            let folder = format!("graphics/{}", folders.get(&graphic.id)?);
            let mut pictures = graphic.settings.iter().filter_map(|setting| {
                match (&setting.kind, graphic.value(&setting.id)) {
                    (SettingKind::Image { .. }, Some(SettingValue::Text(file))) => Some(file),
                    _ => None,
                }
            });
            let missing = pictures.find(|file| {
                let inside = if file.starts_with("media/") {
                    file.clone()
                } else {
                    format!("{folder}/{file}")
                };
                !file.is_empty() && !is_there(root, &inside)
            })?;
            Some((graphic.id, missing))
        })
        .collect();
    // Why a graphic that a clip names cannot be shown.
    let no_graphic = |id: &GraphicId| {
        let unusable = unusable.iter().find(|unusable| unusable.id == Some(*id));
        let message = unusable.map(|unusable| unusable.message.as_str());
        message.unwrap_or("The graphic is missing.").to_owned()
    };

    for (t, track) in project.tracks.iter().enumerate() {
        for (c, clip) in track.clips.iter().enumerate() {
            let path = format!("tracks[{t}].clips[{c}]");
            match &clip.source {
                ClipSource::Media { media_id } => {
                    if let Some(item) = missing_media.get(media_id) {
                        let what = match item.kind {
                            MediaKind::Video => "video",
                            MediaKind::Audio => "sound",
                            MediaKind::Image => "picture",
                        };
                        let file = item.file.strip_prefix("media/").unwrap_or(&item.file);
                        let message = format!("The {what} {file} is missing.");
                        add(format!("{path}.source"), message);
                    }
                }
                ClipSource::Graphic { graphic_id } => match graphics.get(graphic_id) {
                    None => add(format!("{path}.source"), no_graphic(graphic_id)),
                    Some(graphic) => {
                        if runs_past(clip, graphic) {
                            add(
                                format!("{path}.length"),
                                "The clip is longer than its graphic, which holds its last frame."
                                    .into(),
                            );
                        }
                        if let Some(file) = missing_pictures.get(graphic_id) {
                            let message = format!("The picture {file} is missing.");
                            add(format!("{path}.source"), message);
                        }
                    }
                },
            }
            if let Some(transition) = &clip.transition_in {
                let path = format!("{path}.transitionIn.matte");
                if !graphics.contains_key(&transition.matte) {
                    add(path, no_graphic(&transition.matte));
                }
            }
        }
    }

    // What no clip has reported yet: a folder that is second to another with the same id, and
    // one that no clip uses or that cannot be told apart.
    let clips = || project.tracks.iter().flat_map(|track| &track.clips);
    let is_reported = |id: &GraphicId| {
        !graphics.contains_key(id)
            && clips().any(|clip| {
                matches!(&clip.source, ClipSource::Graphic { graphic_id } if graphic_id == id)
                    || clip
                        .transition_in
                        .is_some_and(|transition| transition.matte == *id)
            })
    };
    for Unusable {
        folder,
        id,
        message,
    } in unusable
    {
        if !id.as_ref().is_some_and(is_reported) {
            add(format!("graphics/{folder}"), message.clone());
        }
    }
    problems
}
