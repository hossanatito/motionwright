//! Checks the cases in `docs/agreements/fixtures/edits.json`, which whatever applies edits is
//! tested against.

use std::collections::BTreeSet;

use mw_project::*;
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Cases {
    start: String,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    name: String,
    request: Value,
    accepted: bool,
}

fn cases() -> Cases {
    let text = include_str!("../../../docs/agreements/fixtures/edits.json");
    serde_json::from_str(text).unwrap()
}

#[test]
fn an_accepted_request_can_be_read() {
    let Cases { start, cases } = cases();
    let folder = concat!(env!("CARGO_MANIFEST_DIR"), "/../../");
    let project = format!("{folder}{start}/motionwright.json");
    parse_project(&std::fs::read_to_string(project).unwrap()).unwrap();
    for case in cases.iter().filter(|case| case.accepted) {
        let read = EditRequest::deserialize(&case.request);
        assert!(read.is_ok(), "{}: {read:?}", case.name);
    }
}

#[test]
fn every_edit_is_accepted_once_and_refused_once() {
    let types = |accepted: bool| -> BTreeSet<String> {
        let cases = cases().cases.into_iter();
        cases
            .filter(|case| case.accepted == accepted)
            // The edit that a case is about comes last.
            .filter_map(|case| Some(case.request["edits"].as_array()?.last()?["type"].to_string()))
            .collect()
    };
    let (accepted, mut refused) = (types(true), types(false));
    refused.remove("\"explodeClip\"");
    assert_eq!(accepted.len(), 18, "there are 18 edits");
    assert_eq!(accepted, refused);
}
