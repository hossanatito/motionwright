//! Undo and redo, for as long as a project is open.

use std::collections::VecDeque;
use std::sync::Arc;

use crate::{Document, EditError, EditRequest, Graphic, apply};

/// How many steps can be undone.
const STEPS: usize = 200;

/// The document now, and what it was before and after each step.
pub struct History {
    present: Arc<Document>,
    /// The latest last, each with the document before it.
    done: VecDeque<Step>,
    /// The next to redo last, each with the document after it.
    undone: Vec<Step>,
}

struct Step {
    label: String,
    document: Arc<Document>,
}

impl History {
    pub fn new(document: Document) -> Self {
        Self {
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
        let steps = self.done.iter_mut().chain(&mut self.undone);
        let documents = steps.map(|step| &mut step.document);
        for document in documents.chain([&mut self.present]) {
            let graphics = &mut Arc::make_mut(document).graphics;
            graphics.insert(graphic.id, graphic.clone());
        }
    }

    /// The answer says whether there was a step to undo.
    pub fn undo(&mut self) -> bool {
        let Some(Step { label, document }) = self.done.pop_back() else {
            return false;
        };
        let document = std::mem::replace(&mut self.present, document);
        self.undone.push(Step { label, document });
        true
    }

    /// The answer says whether there was a step to redo.
    pub fn redo(&mut self) -> bool {
        let Some(Step { label, document }) = self.undone.pop() else {
            return false;
        };
        let document = std::mem::replace(&mut self.present, document);
        self.done.push_back(Step { label, document });
        true
    }

    fn step(&mut self, label: &str, next: Document) {
        self.undone.clear();
        if self.done.len() == STEPS {
            self.done.pop_front();
        }
        let document = std::mem::replace(&mut self.present, Arc::new(next));
        let label = label.to_owned();
        self.done.push_back(Step { label, document });
    }
}
