//! The rules a file must keep beyond having the right shape.

use serde::{Deserialize, Serialize};

use crate::{Graphic, Project};

/// One broken rule.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    /// Where, such as `tracks[0].clips[2].length`.
    pub path: String,
    pub message: String,
}

pub fn validate_project(_project: &Project) -> Vec<Problem> {
    Vec::new()
}

pub fn validate_graphic(_graphic: &Graphic) -> Vec<Problem> {
    Vec::new()
}
