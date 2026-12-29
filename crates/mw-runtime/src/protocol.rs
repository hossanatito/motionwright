//! The messages between the app and the helper: JSON-RPC 2.0, one message per line.
//! The helper's side of the same agreement is `packages/helper/src/protocol.ts`.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The protocol version this app speaks.
pub const PROTOCOL_VERSION: u32 = 1;

/// The job was cancelled, and its work has stopped.
pub(crate) const CANCELLED: i64 = -32001;
/// The job was cancelled, but its work had not stopped when the helper gave up waiting for it.
pub(crate) const NOT_STOPPED: i64 = -32002;

/// What the helper says about itself when it starts.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperInfo {
    pub protocol: u32,
    pub helper_version: String,
    pub node_version: String,
}

/// A request, or a notification when it has no id.
#[derive(Serialize)]
struct Outgoing<'a> {
    jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<u64>,
    method: &'a str,
    params: Value,
}

/// One message as a line, ready to write.
pub(crate) fn line(id: Option<u64>, method: &str, params: Value) -> Vec<u8> {
    let message = Outgoing {
        jsonrpc: "2.0",
        id,
        method,
        params,
    };
    // Writing a `Value` and plain strings to memory cannot fail.
    let mut line = serde_json::to_vec(&message).expect("a message is always valid JSON");
    line.push(b'\n');
    line
}

/// Anything the helper sends. Answers have an id and no method.
#[derive(Deserialize)]
pub(crate) struct Incoming {
    pub id: Option<u64>,
    pub method: Option<String>,
    #[serde(default)]
    pub params: Value,
    #[serde(default)]
    pub result: Value,
    pub error: Option<RemoteError>,
}

/// How far a job is, such as 12 of 90 frames.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
    pub message: Option<String>,
}

/// The params of `job/progress`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JobProgress {
    pub request_id: u64,
    #[serde(flatten)]
    pub progress: Progress,
}

#[derive(Deserialize)]
pub(crate) struct RemoteError {
    pub code: i64,
    pub message: String,
}
