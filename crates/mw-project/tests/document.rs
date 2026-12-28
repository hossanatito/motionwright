//! Keeps `docs/agreements/project-format.md` true to the code.

use std::collections::BTreeSet;
use std::path::Path;

use mw_project::*;
use serde::Serialize;
use serde_json::Value;

/// The bodies of the fenced blocks that open with "```json <mark>".
fn examples(mark: &str) -> Vec<String> {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/agreements/project-format.md");
    let text = std::fs::read_to_string(path).unwrap();
    let opening = format!("```json {mark}");
    let mut lines = text.lines();
    let mut found = Vec::new();
    while let Some(line) = lines.next() {
        if line.trim_end() == opening {
            let body: Vec<&str> = lines
                .by_ref()
                .take_while(|l| l.trim_end() != "```")
                .collect();
            found.push(body.join("\n"));
        }
    }
    assert!(!found.is_empty(), "no example marked {mark}");
    found
}

/// Equality also catches a misspelt optional field, which reading alone ignores.
#[track_caller]
fn assert_same<T: Serialize>(read: &T, written: &str) {
    assert_eq!(
        serde_json::to_value(read).unwrap(),
        serde_json::from_str::<Value>(written).unwrap()
    );
}

#[test]
fn project_examples_are_valid() {
    for example in examples("motionwright.json") {
        assert_same(&parse_project(&example).unwrap(), &example);
    }
}

#[test]
fn graphic_examples_are_valid_and_show_every_kind_of_setting() {
    let mut kinds = BTreeSet::new();
    for example in examples("graphic.json") {
        assert_same(&parse_graphic(&example).unwrap(), &example);
        let value: Value = serde_json::from_str(&example).unwrap();
        for setting in value["settings"].as_array().unwrap() {
            kinds.insert(setting["type"].as_str().unwrap().to_owned());
        }
    }
    let all = [
        "choice", "colour", "font", "image", "number", "text", "toggle",
    ];
    assert_eq!(kinds.into_iter().collect::<Vec<_>>(), all);
}

#[test]
fn every_edit_has_an_example() {
    let mut tags = BTreeSet::new();
    for example in examples("edit") {
        let edit: Edit =
            serde_json::from_str(&example).unwrap_or_else(|e| panic!("{e}: {example}"));
        assert_same(&edit, &example);
        tags.insert(
            serde_json::to_value(&edit).unwrap()["type"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    // The count of `Edit` variants; `edit.rs` lists them all.
    assert_eq!(tags.len(), 17, "{tags:?}");
}

#[test]
fn the_edit_request_example_reads() {
    for example in examples("editRequest") {
        let request: EditRequest = serde_json::from_str(&example).unwrap();
        assert_same(&request, &example);
    }
}
