# What the app asks its helper

The helper is a Node program that loads the engine plugins. Rust starts it and asks it for work. This document names the methods. The messages themselves are described in `packages/helper/src/protocol.ts` and `crates/mw-runtime/src/protocol.rs`, and the types named here in `packages/engine-api/src/types.ts`.

## The messages

They are JSON-RPC 2.0: one JSON object on each line, requests on the helper's standard input and answers on its standard output. Logs go to standard error.

Only a line on standard error that starts with `[helper] ` is kept in the app's log file, so such a line must hold nothing of the user's project but the names of files. Whatever else is printed, by HyperFrames or by a page, can hold the user's text. The helper puts something else before each line of it, and the file is told only how long the line was.

```json
{ "jsonrpc": "2.0", "id": 7, "method": "engine/still", "params": {} }
{ "jsonrpc": "2.0", "method": "job/progress", "params": { "requestId": 7, "done": 12, "total": 90 } }
{ "jsonrpc": "2.0", "method": "job/cancel", "params": { "requestId": 7 } }
{ "jsonrpc": "2.0", "id": 7, "error": { "code": -32001, "message": "cancelled" } }
```

- `job/progress` goes from the helper to the app. It has no answer.
- `job/cancel` goes from the app to the helper. It has no answer of its own: the request is answered with the error `-32001` once its work has stopped, or with `-32002` if it has not. That comes as soon as the engine says that it could not stop everything (`stopped` in its `RenderCancelled` is false), and after 6 seconds in any case. After `-32002` the work may still be running and using its files.
- Requests may overlap, and are answered in any order.

## The log

Standard error is for logs. The app keeps only lines that begin with `[helper] ` in its log file; of any other line it notes the length alone.

- An engine's own words (`ctx.log`) are written as `[helper] <engine>: <text>`.
- What a graphic or a tool said (`ctx.logGraphic`) is written as `graphic: <text>`.

Text of several lines has the beginning on every line. So a graphic that writes `[helper] ` itself gives `graphic: [helper] …`, and no text from a user's project reaches the file.

## The methods

| Method | Params | Answer |
| --- | --- | --- |
| `helper/hello` | `{ protocol }` | `{ protocol, helperVersion, nodeVersion }`. Asked first, once |
| `helper/ping` | None | `null`, at once. It shows that the helper is not stuck |
| `engine/list` | None | A list of `EngineManifest`, one for each engine that can be loaded. Why one cannot is in the log |
| `engine/create` | `{ engine, ctx, request: CreateRequest }` | `null` |
| `engine/describe` | `{ engine, ctx, request: DescribeRequest }` | `GraphicDescription` |
| `engine/preparePreview` | `{ engine, ctx, request: GraphicTarget }` | `PreparedPreview` |
| `engine/render` | `{ engine, ctx, request: RenderRequest }` | `{ frames }`. Sends progress, in frames |
| `engine/still` | `{ engine, ctx, request: StillRequest }` | `null` |

- `engine` is the `id` in the engine's manifest. An engine that is not there is refused by name.
- `ctx` is `EngineContext` without `log` and `logGraphic`: `chromePath`, `ffmpegPath`, `ffprobePath`, `fontsDir` and `workDir`, all full paths. The helper adds the two, which write to standard error as below.
- Every `request` is passed on to the engine as it is.
- An engine that fails is answered with the error `-32603` and its message. A graphic whose source is broken is not a failure: `engine/describe` answers with the problems.

## Asking from Rust

A command gets the helper, and the paths for `ctx`, from the app's state:

```rust
#[tauri::command]
pub async fn some_command(
    programs: State<'_, Arc<Programs>>,
    engines: State<'_, Arc<Engines>>,
) -> Result<(), String> {
    let tools = programs.tools()?; // Chrome, FFmpeg and FFprobe. Fails at once if they are not ready.
    let ctx = engines.context(&tools).await?; // As in the table above.
    let helper = programs.helper().await?; // Waits for a helper that is starting.
    …
}
```

All three fail with a sentence for the user. `Engines` is in `commands/engines.rs`; its `work_folder()` is for temporary files of the app's own. The app empties that folder when it starts. Ask for the helper again for each piece of work and do not keep it: one that has stopped is replaced, and the old one refuses all work. Work in the background can wait for `programs.tools_when_ready()`.

While the helper has work, Rust sends it `helper/ping` every 10 seconds. After 60 seconds without an answer the helper is ended, with Chrome and FFmpeg, and its jobs fail with `HelperError::Stuck`. A new one is started. So nothing in the helper may keep Node busy for that long.

When the app closes, the helper's input closes and it has 7 seconds to leave. Programs that Rust runs with `run_tool` are ended at once, and answer `ToolError::Cancelled`. None can be started any more.

`Helper::request` waits for a short answer; dropping it cancels the work. For a render, use `Helper::job`:

```rust
let mut job = helper.job("engine/render", params);
while let Some(progress) = job.progress().recv().await {
    // Tell the window. Call `job.cancel()` to stop; this loop then ends when the work has.
}
let answer = job.finished().await;
```

After `cancel`, `finished` answers `HelperError::Cancelled` once the work has stopped, or `HelperError::NotStopped` if it has not, after 6 seconds at the latest. If the work was done before the cancel arrived, the result comes as usual.
