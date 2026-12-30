//! Reading the two files. Nothing here writes to disk.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{FORMAT_VERSION, Graphic, Problem, Project, validate_graphic, validate_project};

/// Why a file could not be opened. The text holds nothing out of the file, so it may be logged.
/// What the user reads is in `OpenError`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, thiserror::Error)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum LoadError {
    /// Not JSON, or not the shape of a MotionWright file.
    #[error("This file is damaged and cannot be opened.")]
    Damaged {
        /// For bug reports.
        detail: String,
    },
    #[error("This project was made with a newer MotionWright. Update the app to open it.")]
    TooNew { found: u32, supported: u32 },
    #[error("This file has mistakes and cannot be opened.")]
    Invalid { problems: Vec<Problem> },
}

/// Reads and checks the text of `motionwright.json`.
pub fn parse_project(json: &str) -> Result<Project, LoadError> {
    parse(json, validate_project)
}

/// Reads and checks the text of a `graphic.json`.
pub fn parse_graphic(json: &str) -> Result<Graphic, LoadError> {
    parse(json, validate_graphic)
}

fn parse<T: DeserializeOwned>(
    json: &str,
    validate: fn(&T) -> Vec<Problem>,
) -> Result<T, LoadError> {
    // Some Windows editors start a UTF-8 file with a byte order mark.
    let json = json.strip_prefix('\u{feff}').unwrap_or(json);
    check_version(json)?;
    let file: T = serde_json::from_str(json).map_err(damaged)?;
    let problems = validate(&file);
    if problems.is_empty() {
        Ok(file)
    } else {
        Err(LoadError::Invalid { problems })
    }
}

/// Looks at `formatVersion` alone: the rest of a newer file may have any shape.
fn check_version(json: &str) -> Result<(), LoadError> {
    let value: Value = serde_json::from_str(json).map_err(damaged)?;
    let found = value
        .get("formatVersion")
        .and_then(Value::as_u64)
        .filter(|&version| version > 0)
        .ok_or_else(|| damaged("no format number"))?;
    if found > u64::from(FORMAT_VERSION) {
        return Err(LoadError::TooNew {
            found: u32::try_from(found).unwrap_or(u32::MAX),
            supported: FORMAT_VERSION,
        });
    }
    Ok(())
}

fn damaged(detail: impl ToString) -> LoadError {
    LoadError::Damaged {
        detail: detail.to_string(),
    }
}
