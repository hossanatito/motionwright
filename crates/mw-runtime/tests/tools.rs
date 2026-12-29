use std::ffi::OsString;
use std::path::Path;
use std::time::{Duration, Instant};

use mw_runtime::{ToolError, run_tool};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

/// Far longer than anything here should take, even on a slow machine.
const PATIENCE: Duration = Duration::from_secs(30);

/// Runs a piece of JavaScript as the tool, and gives its lines back with how it ended.
async fn run_script(script: &str, more: &[&str]) -> (Vec<String>, Result<(), ToolError>) {
    let mut args = vec![OsString::from("-e"), script.into()];
    args.extend(more.iter().map(OsString::from));
    let mut lines = Vec::new();
    let run = run_tool(Path::new("node"), &args, CancellationToken::new(), |line| {
        lines.push(line.to_string())
    });
    let result = timeout(PATIENCE, run).await.expect("it should not hang");
    (lines, result)
}

#[tokio::test]
async fn gives_every_line_of_the_output() {
    let script = r#"process.stdout.write("one\r\n\nZoë 🎬\nno ending")"#;
    let (lines, result) = run_script(script, &[]).await;
    result.unwrap();
    assert_eq!(lines, ["one", "", "Zoë 🎬", "no ending"]);
}

#[tokio::test]
async fn a_long_output_arrives_whole() {
    let script = r#"for (let n = 0; n < 50000; n++) console.log("line " + n);"#;
    let (lines, result) = run_script(script, &[]).await;
    result.unwrap();
    assert_eq!(lines.len(), 50_000);
    assert_eq!(lines.last().unwrap(), "line 49999");
}

/// The tool prints a line, then waits until the test has heard it before it prints the next.
#[tokio::test]
async fn gives_each_line_as_it_comes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let script = format!(
        r#"console.log("first");
        require("node:net").connect({port}, "127.0.0.1").once("data", () => {{
          console.log("second");
          process.exit();
        }});"#
    );
    let (heard, mut lines) = mpsc::unbounded_channel();
    let args = ["-e".into(), script.into()];
    let run = run_tool(
        Path::new("node"),
        &args,
        CancellationToken::new(),
        move |line| heard.send(line.to_string()).unwrap(),
    );
    let answer = async {
        assert_eq!(lines.recv().await.unwrap(), "first");
        let (mut connection, _) = listener.accept().await.unwrap();
        connection.write_all(b"go on").await.unwrap();
        assert_eq!(lines.recv().await.unwrap(), "second");
    };
    let (result, ()) = timeout(PATIENCE, async { tokio::join!(run, answer) })
        .await
        .expect("the first line should come while the tool still runs");
    result.unwrap();
}

#[tokio::test]
async fn a_failure_keeps_the_last_lines_of_the_log() {
    let script = r#"console.log("ordinary output");
        for (let n = 1; n <= 30; n++) console.error("problem " + n);
        process.exitCode = 3;"#;
    let (lines, result) = run_script(script, &[]).await;
    assert_eq!(lines, ["ordinary output"]);
    let Err(ToolError::Failed { code, last_lines }) = result else {
        panic!("expected a failure, got {result:?}");
    };
    assert_eq!(code, Some(3));
    let kept: Vec<&str> = last_lines.lines().collect();
    assert_eq!(kept.len(), 20);
    assert_eq!(kept.first(), Some(&"problem 11"));
    assert_eq!(kept.last(), Some(&"problem 30"));
}

#[tokio::test]
async fn a_program_that_is_not_there_cannot_start() {
    let missing = Path::new(env!("CARGO_MANIFEST_DIR")).join("no-such-tool");
    let result = run_tool(&missing, &[], CancellationToken::new(), |_| {}).await;
    assert!(
        matches!(&result, Err(ToolError::CannotStart(why)) if why.contains("no-such-tool")),
        "{result:?}"
    );
}

#[tokio::test]
async fn passes_arguments_on_as_they_are() {
    let given = ["Zoë Smith's \"film\".mp4", "", "a b", "$HOME", "%PATH%"];
    let script = r#"console.log(JSON.stringify(process.argv.slice(1)))"#;
    let (lines, result) = run_script(script, &given).await;
    result.unwrap();
    let heard: Vec<String> = serde_json::from_str(&lines[0]).unwrap();
    assert_eq!(heard, given);
}

/// A tool that waits for the keyboard would never end.
#[tokio::test]
async fn the_tool_has_no_input_to_wait_for() {
    let script = r#"process.stdin.on("end", () => console.log("no input")).resume();"#;
    let (lines, result) = run_script(script, &[]).await;
    result.unwrap();
    assert_eq!(lines, ["no input"]);
}

#[tokio::test]
async fn a_cancel_ends_the_program_at_once() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    // It stays, and does not heed a polite request to stop.
    let script = format!(
        r#"process.on("SIGTERM", () => {{}});
        require("node:net").connect({port}, "127.0.0.1").on("error", () => {{}});
        setInterval(() => console.log("still here"), 5);"#
    );
    let cancel = CancellationToken::new();
    let args = ["-e".into(), script.into()];
    let run = run_tool(Path::new("node"), &args, cancel.clone(), |_| {});
    let interrupt = async {
        let (connection, _) = listener.accept().await.unwrap();
        cancel.cancel();
        (connection, Instant::now())
    };
    let (result, (mut connection, asked)) =
        timeout(PATIENCE, async { tokio::join!(run, interrupt) })
            .await
            .expect("it should not hang");
    assert!(matches!(result, Err(ToolError::Cancelled)), "{result:?}");
    assert!(
        asked.elapsed() < Duration::from_secs(2),
        "{:?}",
        asked.elapsed()
    );
    // The program is gone by the time `run_tool` answers, so its connection has ended. Windows
    // reports that as an error.
    let read = timeout(Duration::from_secs(2), connection.read(&mut [0; 1]))
        .await
        .expect("the program is still running");
    assert!(matches!(read, Ok(0) | Err(_)));
}

#[tokio::test]
async fn a_cancel_before_the_start_runs_nothing() {
    let folder = tempfile::tempdir().unwrap();
    let mark = folder.path().join("mark");
    let cancel = CancellationToken::new();
    cancel.cancel();
    let script = r#"require("node:fs").writeFileSync(process.argv[1], "ran")"#;
    let args = ["-e".into(), script.into(), mark.clone().into()];
    let result = run_tool(Path::new("node"), &args, cancel, |_| {}).await;
    assert!(matches!(result, Err(ToolError::Cancelled)), "{result:?}");
    assert!(!mark.exists());
}

/// The app runs this on any thread. It fails to compile if that stops being possible.
#[tokio::test]
async fn can_move_between_threads() {
    fn movable<T: Send>(future: T) -> T {
        future
    }
    let args = ["--version".into()];
    let mut lines = 0;
    let run = run_tool(Path::new("node"), &args, CancellationToken::new(), |_| {
        lines += 1
    });
    movable(run).await.unwrap();
    assert_eq!(lines, 1);
}

/// Without care, Windows opens a black window for each program that a windowed app starts.
#[cfg(windows)]
#[tokio::test]
async fn opens_no_console_window() {
    let script = r#"
        $type = Add-Type -PassThru -Name Console -Namespace Test -MemberDefinition `
          '[DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();'
        Write-Output "window: $($type::GetConsoleWindow())""#;
    let args = ["-NoProfile".into(), "-Command".into(), script.into()];
    let mut lines = Vec::new();
    let run = run_tool(
        Path::new("powershell.exe"),
        &args,
        CancellationToken::new(),
        |line| lines.push(line.to_string()),
    );
    run.await.unwrap();
    assert_eq!(lines, ["window: 0"]);
}
