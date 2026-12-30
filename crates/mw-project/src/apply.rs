//! Applying edits. `docs/agreements/project-format.md` says what each one does.

use std::collections::{BTreeMap, BTreeSet};

use crate::{
    Clip, ClipId, ClipSource, Edit, EditRequest, Frames, Graphic, GraphicId, MediaItem, Problem,
    Project, SettingKind, SettingValue, Track, TrackId, is_same_file, validate_graphic,
    validate_project,
};

/// Everything that edits change: the timeline, and the settings of the graphics.
#[derive(Debug, Clone, PartialEq)]
pub struct Document {
    pub project: Project,
    pub graphics: BTreeMap<GraphicId, Graphic>,
}

/// Why an edit was refused. The text is shown to the user.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum EditError {
    #[error("What you tried to change is no longer there.")]
    Gone,
    #[error("There is no such place for a track.")]
    NoSuchPlace,
    /// There is a clip of the file itself.
    #[error("This file is still used in the project. Delete its clips from the timeline first.")]
    StillUsed,
    /// Only a graphic names the file, such as an end card with a logo.
    #[error(
        "This file is still used in the project. A graphic shows it, so choose another picture \
         there first."
    )]
    StillShown,
    #[error("A clip can only be split inside it.")]
    SplitOutside,
    #[error("The clip runs too far into its source.")]
    TooFarIntoSource,
    #[error("This clip does not show a graphic.")]
    NotAGraphic,
    /// The project would break these file rules. There is at least one.
    #[error("{}", .0[0].message)]
    Invalid(Vec<Problem>),
    /// The project was closed before the edit came.
    #[error("The project has been closed.")]
    Closed,
}

/// The document after all the edits, or why there is none. The file rules have to hold only for
/// the end of the request, not between its edits.
pub fn apply(document: &Document, request: &EditRequest) -> Result<Document, EditError> {
    let mut next = document.clone();
    let mut touched = BTreeSet::new();
    for edit in &request.edits {
        apply_edit(&mut next, edit)?;
        if let Edit::SetGraphicValue { graphic_id, .. }
        | Edit::ResetGraphicValue { graphic_id, .. } = edit
        {
            touched.insert(graphic_id);
        }
    }
    let mut problems = validate_project(&next.project);
    for id in touched {
        problems.extend(validate_graphic(&next.graphics[id]));
    }
    if problems.is_empty() {
        Ok(next)
    } else {
        Err(EditError::Invalid(problems))
    }
}

fn apply_edit(document: &mut Document, edit: &Edit) -> Result<(), EditError> {
    let Document { project, graphics } = document;
    match edit {
        Edit::RenameProject { name } => project.name.clone_from(name),
        Edit::SetSizes { sizes } => project.sizes.clone_from(sizes),
        Edit::AddTrack { index, track } => {
            let index = *index as usize;
            if index > project.tracks.len() {
                return Err(EditError::NoSuchPlace);
            }
            project.tracks.insert(index, track.clone());
        }
        Edit::RemoveTrack { track_id } => {
            let at = track_index(project, *track_id)?;
            project.tracks.remove(at);
        }
        Edit::MoveTrack { track_id, index } => {
            let from = track_index(project, *track_id)?;
            let index = *index as usize;
            if index >= project.tracks.len() {
                return Err(EditError::NoSuchPlace);
            }
            let track = project.tracks.remove(from);
            project.tracks.insert(index, track);
        }
        Edit::UpdateTrack {
            track_id,
            name,
            muted,
            hidden,
        } => {
            let track = find_track(project, *track_id)?;
            change(&mut track.name, name);
            change(&mut track.muted, muted);
            change(&mut track.hidden, hidden);
        }
        Edit::AddMedia { item } => project.media.push(item.clone()),
        Edit::RemoveMedia { media_id } => {
            let mut media = project.media.iter();
            let at = media.position(|item| item.id == *media_id);
            let at = at.ok_or(EditError::Gone)?;
            check_unused(&project.media[at], project, graphics)?;
            project.media.remove(at);
        }
        Edit::AddClip { track_id, clip } => {
            find_track(project, *track_id)?.clips.push(clip.clone());
        }
        Edit::RemoveClip { clip_id } => {
            let (track, at) = find_clip_place(project, *clip_id)?;
            track.clips.remove(at);
        }
        Edit::MoveClip {
            clip_id,
            track_id,
            start,
        } => {
            find_track(project, *track_id)?;
            let (from, at) = find_clip_place(project, *clip_id)?;
            from.clips[at].start = *start;
            if from.id != *track_id {
                let clip = from.clips.remove(at);
                find_track(project, *track_id)?.clips.push(clip);
            }
        }
        Edit::TrimClip {
            clip_id,
            start,
            length,
            trim_start,
        } => {
            let clip = find_clip(project, *clip_id)?;
            clip.start = *start;
            clip.length = *length;
            clip.trim_start = *trim_start;
        }
        Edit::SplitClip {
            clip_id,
            at,
            new_clip_id,
        } => {
            let (track, index) = find_clip_place(project, *clip_id)?;
            let second = split(&mut track.clips[index], *at, *new_clip_id)?;
            track.clips.insert(index + 1, second);
        }
        Edit::UpdateClip {
            clip_id,
            speed_percent,
            volume_percent,
            fade_in,
            fade_out,
            fit,
        } => {
            let clip = find_clip(project, *clip_id)?;
            change(&mut clip.speed_percent, speed_percent);
            change(&mut clip.volume_percent, volume_percent);
            change(&mut clip.fade_in, fade_in);
            change(&mut clip.fade_out, fade_out);
            change(&mut clip.fit, fit);
        }
        Edit::SetTransition {
            clip_id,
            transition,
        } => find_clip(project, *clip_id)?.transition_in = *transition,
        Edit::SetClipGraphic {
            clip_id,
            graphic_id,
        } => match &mut find_clip(project, *clip_id)?.source {
            ClipSource::Graphic { graphic_id: shown } => *shown = *graphic_id,
            ClipSource::Media { .. } => return Err(EditError::NotAGraphic),
        },
        Edit::SetGraphicValue {
            graphic_id,
            setting_id,
            value,
        } => {
            let graphic = find_graphic(graphics, *graphic_id, setting_id)?;
            graphic.values.insert(setting_id.clone(), value.clone());
            graphic.edited_by_hand.insert(setting_id.clone());
        }
        Edit::ResetGraphicValue {
            graphic_id,
            setting_id,
        } => {
            let graphic = find_graphic(graphics, *graphic_id, setting_id)?;
            graphic.values.remove(setting_id);
            graphic.edited_by_hand.remove(setting_id);
        }
    }
    Ok(())
}

fn change<T: Clone>(field: &mut T, to: &Option<T>) {
    if let Some(value) = to {
        field.clone_from(value);
    }
}

fn track_index(project: &Project, id: TrackId) -> Result<usize, EditError> {
    let mut tracks = project.tracks.iter();
    tracks
        .position(|track| track.id == id)
        .ok_or(EditError::Gone)
}

fn find_track(project: &mut Project, id: TrackId) -> Result<&mut Track, EditError> {
    let at = track_index(project, id)?;
    Ok(&mut project.tracks[at])
}

/// The track that holds a clip, and the clip's place in its list.
fn find_clip_place(project: &mut Project, id: ClipId) -> Result<(&mut Track, usize), EditError> {
    let mut tracks = project.tracks.iter_mut();
    tracks
        .find_map(|track| {
            let at = track.clips.iter().position(|clip| clip.id == id)?;
            Some((track, at))
        })
        .ok_or(EditError::Gone)
}

fn find_clip(project: &mut Project, id: ClipId) -> Result<&mut Clip, EditError> {
    let (track, at) = find_clip_place(project, id)?;
    Ok(&mut track.clips[at])
}

/// The graphic, if it has the setting.
fn find_graphic<'a>(
    graphics: &'a mut BTreeMap<GraphicId, Graphic>,
    id: GraphicId,
    setting_id: &str,
) -> Result<&'a mut Graphic, EditError> {
    let graphic = graphics.get_mut(&id).ok_or(EditError::Gone)?;
    let known = graphic.settings.iter().any(|s| s.id == setting_id);
    known.then_some(graphic).ok_or(EditError::Gone)
}

/// Shortens `clip` to what comes before `at`, and gives back the rest as a clip of its own.
fn split(clip: &mut Clip, at: Frames, new_id: ClipId) -> Result<Clip, EditError> {
    let first = at.saturating_sub(clip.start);
    if first == 0 || first >= clip.length {
        return Err(EditError::SplitOutside);
    }
    let rest = clip.length - first;
    let used = u64::from(first) * u64::from(clip.speed_percent) / 100;
    let trim_start = u32::try_from(u64::from(clip.trim_start) + used)
        .map_err(|_| EditError::TooFarIntoSource)?;
    let second = Clip {
        id: new_id,
        start: at,
        length: rest,
        trim_start,
        fade_in: 0,
        fade_out: clip.fade_out.min(rest),
        transition_in: None,
        ..clip.clone()
    };
    clip.length = first;
    clip.fade_in = clip.fade_in.min(first);
    clip.fade_out = 0;
    if let Some(transition) = &mut clip.transition_in {
        transition.length = transition.length.min(first);
    }
    Ok(second)
}

/// Refuses if a clip shows the file, or if a graphic that a clip or a transition uses names it.
fn check_unused(
    item: &MediaItem,
    project: &Project,
    graphics: &BTreeMap<GraphicId, Graphic>,
) -> Result<(), EditError> {
    let names = |id: &GraphicId| {
        graphics.get(id).is_some_and(|graphic| {
            graphic.settings.iter().any(|setting| {
                let SettingKind::Image { default } = &setting.kind else {
                    return false;
                };
                let value = match graphic.values.get(&setting.id) {
                    Some(SettingValue::Text(file)) => Some(file),
                    _ => None,
                };
                let mut files = default.iter().chain(value);
                files.any(|file| is_same_file(file, &item.file))
            })
        })
    };
    let mut clips = project.tracks.iter().flat_map(|track| &track.clips);
    let has_clips = clips
        .clone()
        .any(|clip| matches!(&clip.source, ClipSource::Media { media_id } if *media_id == item.id));
    if has_clips {
        return Err(EditError::StillUsed);
    }
    let is_shown = clips.any(|clip| {
        matches!(&clip.source, ClipSource::Graphic { graphic_id } if names(graphic_id))
            || clip.transition_in.is_some_and(|t| names(&t.matte))
    });
    if is_shown {
        return Err(EditError::StillShown);
    }
    Ok(())
}
