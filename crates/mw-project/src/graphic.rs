//! The types of `graphic.json`.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize, Serializer};

use crate::{Frames, GraphicId};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Graphic {
    pub format_version: u32,
    pub id: GraphicId,
    pub name: String,
    pub engine: EngineRef,
    pub length: Frames,
    /// What can be edited, in the order the screen lists it.
    pub settings: Vec<Setting>,
    /// Values that differ from, or pin, the defaults, by setting id.
    pub values: BTreeMap<String, SettingValue>,
    /// Ids of the settings whose values the user chose.
    pub edited_by_hand: BTreeSet<String>,
}

impl Graphic {
    /// The stored value of a setting, else its default.
    ///
    /// `None` if there is no such setting, or it is an image with no picture.
    pub fn value(&self, setting_id: &str) -> Option<SettingValue> {
        let setting = self.settings.iter().find(|s| s.id == setting_id)?;
        if let Some(value) = self.values.get(setting_id) {
            return Some(value.clone());
        }
        match &setting.kind {
            SettingKind::Text { default, .. }
            | SettingKind::Colour { default }
            | SettingKind::Choice { default, .. }
            | SettingKind::Font { default } => Some(SettingValue::Text(default.clone())),
            SettingKind::Number { default, .. } => Some(SettingValue::Number(*default)),
            SettingKind::Toggle { default } => Some(SettingValue::Toggle(*default)),
            SettingKind::Image { default } => default.clone().map(SettingValue::Text),
        }
    }
}

/// The engine plugin that made a graphic.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct EngineRef {
    pub id: String,
    pub version: String,
}

/// One editable setting. Its kind's fields sit beside `id` in the JSON.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct Setting {
    pub id: String,
    pub label: String,
    pub group: SettingGroup,
    #[serde(flatten)]
    pub kind: SettingKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum SettingGroup {
    Text,
    Colour,
    Font,
    Timing,
    Other,
}

// Specta exports `f64` as `number | null`, because JSON has no NaN. Validation
// refuses such numbers, so the fields are exported as `i32` is, as `number`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SettingKind {
    Text {
        default: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        max_length: Option<u32>,
    },
    Number {
        #[serde(serialize_with = "number")]
        #[cfg_attr(feature = "specta", specta(type = i32))]
        default: f64,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            serialize_with = "optional_number"
        )]
        #[cfg_attr(feature = "specta", specta(type = Option<i32>))]
        min: Option<f64>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            serialize_with = "optional_number"
        )]
        #[cfg_attr(feature = "specta", specta(type = Option<i32>))]
        max: Option<f64>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            serialize_with = "optional_number"
        )]
        #[cfg_attr(feature = "specta", specta(type = Option<i32>))]
        step: Option<f64>,
    },
    Colour {
        default: String,
    },
    Toggle {
        default: bool,
    },
    Choice {
        default: String,
        options: Vec<ChoiceOption>,
    },
    Font {
        default: String,
    },
    Image {
        /// Must be written, as `null` for no picture.
        #[serde(deserialize_with = "Option::deserialize")]
        #[cfg_attr(feature = "specta", specta(type = Option<String>))]
        default: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub struct ChoiceOption {
    pub value: String,
    pub label: String,
}

/// A setting's value: a JSON string, number or boolean.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(untagged)]
pub enum SettingValue {
    Text(String),
    Number(
        #[serde(serialize_with = "number")]
        #[cfg_attr(feature = "specta", specta(type = i32))]
        f64,
    ),
    Toggle(bool),
}

/// Writes `80` rather than `80.0`, so a file reads the same after a save.
fn number<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    // Every whole number up to 2^53 is exact in both Rust and JavaScript.
    const EXACT: f64 = 9_007_199_254_740_992.0;
    if value.fract() == 0.0 && value.abs() <= EXACT {
        serializer.serialize_i64(*value as i64)
    } else {
        serializer.serialize_f64(*value)
    }
}

fn optional_number<S: Serializer>(value: &Option<f64>, serializer: S) -> Result<S::Ok, S::Error> {
    match value {
        Some(value) => number(value, serializer),
        None => serializer.serialize_none(),
    }
}
