//! Undo and redo, for as long as a project is open.

use std::collections::{BTreeMap, VecDeque};
use std::sync::Arc;

use crate::{
    Document, EditError, EditRequest, Graphic, GraphicId, MediaItem, Project, Track, apply,
};

/// How many steps can be undone.
const STEPS: usize = 200;

/// The document now, and what it was before and after each step.
pub struct History {
    present: Arc<Document>,
    /// The same as `present`.
    kept: Kept,
    /// The latest last, each with the document before it.
    done: VecDeque<Step>,
    /// The next to redo last, each with the document after it.
    undone: Vec<Step>,
}

struct Step {
    label: String,
    document: Kept,
}

/// A document in parts. Those that a step did not change are the same in memory as in the
/// document before it, so that 200 steps take little more than what they changed.
struct Kept {
    /// Without its tracks and media.
    project: Project,
    tracks: Vec<Arc<Track>>,
    media: Arc<Vec<MediaItem>>,
    graphics: BTreeMap<GraphicId, Arc<Graphic>>,
}

impl Kept {
    fn new(document: &Document) -> Self {
        let nothing = Self {
            project: head(&document.project),
            tracks: Vec::new(),
            media: Arc::default(),
            graphics: BTreeMap::new(),
        };
        nothing.next(document)
    }

    /// The parts of a later document, sharing those that are the same.
    fn next(&self, document: &Document) -> Self {
        let Document { project, graphics } = document;
        let earlier: BTreeMap<_, _> = self.tracks.iter().map(|track| (track.id, track)).collect();
        let tracks = project.tracks.iter();
        let graphics = graphics.iter();
        Self {
            project: head(project),
            tracks: tracks
                .map(|track| share(earlier.get(&track.id).copied(), track))
                .collect(),
            media: share(Some(&self.media), &project.media),
            graphics: graphics
                .map(|(id, graphic)| (*id, share(self.graphics.get(id), graphic)))
                .collect(),
        }
    }

    fn document(&self) -> Document {
        let tracks = self.tracks.iter();
        let graphics = self.graphics.iter();
        Document {
            project: Project {
                tracks: tracks.map(|track| Track::clone(track)).collect(),
                media: self.media.to_vec(),
                ..self.project.clone()
            },
            graphics: graphics
                .map(|(id, graphic)| (*id, Graphic::clone(graphic)))
                .collect(),
        }
    }
}

fn head(project: &Project) -> Project {
    Project {
        format_version: project.format_version,
        id: project.id,
        name: project.name.clone(),
        frame_rate: project.frame_rate,
        sizes: project.sizes.clone(),
        tracks: Vec::new(),
        media: Vec::new(),
    }
}

fn share<T: Clone + PartialEq>(earlier: Option<&Arc<T>>, part: &T) -> Arc<T> {
    match earlier {
        Some(earlier) if **earlier == *part => earlier.clone(),
        _ => Arc::new(part.clone()),
    }
}

impl History {
    pub fn new(document: Document) -> Self {
        Self {
            kept: Kept::new(&document),
            present: Arc::new(document),
            done: VecDeque::new(),
            undone: Vec::new(),
        }
    }

    pub fn present(&self) -> &Arc<Document> {
        &self.present
    }

    /// What undo would take back.
    pub fn undo_label(&self) -> Option<&str> {
        self.done.back().map(|step| step.label.as_str())
    }

    /// What redo would do again.
    pub fn redo_label(&self) -> Option<&str> {
        self.undone.last().map(|step| step.label.as_str())
    }

    /// Makes the edits as one step. The answer says whether there is a new step: a request
    /// without edits makes none.
    pub fn apply(&mut self, request: &EditRequest) -> Result<bool, EditError> {
        if request.edits.is_empty() {
            return Ok(false);
        }
        let next = apply(&self.present, request)?;
        self.step(&request.label, next);
        Ok(true)
    }

    /// Adds a graphic and makes the edits that use it, as one step.
    pub fn add_graphic_with(
        &mut self,
        graphic: Graphic,
        request: &EditRequest,
    ) -> Result<(), EditError> {
        let mut document = Document::clone(&self.present);
        document.graphics.insert(graphic.id, graphic);
        let next = apply(&document, request)?;
        self.step(&request.label, next);
        Ok(())
    }

    /// Adds a graphic that no undo takes away: it is there before and after every step.
    pub fn add_graphic(&mut self, graphic: Graphic) {
        let shared = Arc::new(graphic.clone());
        let steps = self.done.iter_mut().chain(&mut self.undone);
        let documents = steps.map(|step| &mut step.document);
        for document in documents.chain([&mut self.kept]) {
            document.graphics.insert(graphic.id, shared.clone());
        }
        let present = Arc::make_mut(&mut self.present);
        present.graphics.insert(graphic.id, graphic);
    }

    /// The answer says whether there was a step to undo.
    pub fn undo(&mut self) -> bool {
        let Some(Step { label, document }) = self.done.pop_back() else {
            return false;
        };
        self.present = Arc::new(document.document());
        let document = std::mem::replace(&mut self.kept, document);
        self.undone.push(Step { label, document });
        true
    }

    /// The answer says whether there was a step to redo.
    pub fn redo(&mut self) -> bool {
        let Some(Step { label, document }) = self.undone.pop() else {
            return false;
        };
        self.present = Arc::new(document.document());
        let document = std::mem::replace(&mut self.kept, document);
        self.done.push_back(Step { label, document });
        true
    }

    fn step(&mut self, label: &str, next: Document) {
        self.undone.clear();
        if self.done.len() == STEPS {
            self.done.pop_front();
        }
        let kept = self.kept.next(&next);
        let document = std::mem::replace(&mut self.kept, kept);
        self.present = Arc::new(next);
        let label = label.to_owned();
        self.done.push_back(Step { label, document });
    }
}
