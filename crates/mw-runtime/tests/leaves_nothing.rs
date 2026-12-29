//! No program that MotionWright starts, nor any that those start, may outlive its work.

use std::ffi::OsString;
use std::path::Path;
use std::time::Duration;

use mw_runtime::{Helper, HelperConfig, HelperError, ToolError, run_tool};
use serde_json::Value;
use tokio::io::AsyncReadExt;
use tokio::net::{TcpListener, TcpStream};
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

/// Far longer than anything here should take, even on a slow machine.
const PATIENCE: Duration = Duration::from_secs(30);

/// Connections that programs hold open for as long as they run.
struct Watched(TcpListener);

impl Watched {
    async fn new() -> Watched {
        Watched(TcpListener::bind("127.0.0.1:0").await.unwrap())
    }

    fn port(&self) -> u16 {
        self.0.local_addr().unwrap().port()
    }

    async fn next(&self) -> TcpStream {
        let accepted = timeout(PATIENCE, self.0.accept()).await;
        accepted.expect("the program did not start").unwrap().0
    }
}

async fn ended(mut connection: TcpStream) {
    // Windows reports the end of a killed program as a reset, which is an error here.
    let read = timeout(Duration::from_secs(5), connection.read(&mut [0; 1]))
        .await
        .expect("a program is still running");
    assert!(matches!(read, Ok(0) | Err(_)));
}

/// A script that connects to `port` and stays, and starts another program that does the same.
/// Both leave when the test closes its end, so that a test that fails leaves nothing either.
fn family(port: u16) -> String {
    format!(
        r#"const stay = `require("node:net").connect({port}, "127.0.0.1")
             .on("error", () => {{}}).on("close", () => process.exit());
             setInterval(() => {{}}, 1000);`;
           require("node:child_process").spawn(process.execPath, ["-e", stay], {{ stdio: "ignore" }});
           eval(stay);"#
    )
}

fn script(text: String) -> [OsString; 2] {
    ["-e".into(), text.into()]
}

async fn helper_with_a_child(watched: &Watched) -> Helper {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let config = HelperConfig {
        env: vec![("CHILD_PORT".into(), watched.port().to_string())],
        start_timeout: PATIENCE,
        ..HelperConfig::new("node".into(), fixtures.join("good.mjs"))
    };
    Helper::start(config).await.unwrap()
}

#[tokio::test]
async fn a_cancelled_program_takes_what_it_started_with_it() {
    let watched = Watched::new().await;
    let args = script(family(watched.port()));
    let cancel = CancellationToken::new();
    let run = run_tool(Path::new("node"), &args, cancel.clone(), |_| {});
    let interrupt = async {
        let both = (watched.next().await, watched.next().await);
        cancel.cancel();
        both
    };
    let (result, (one, other)) = timeout(PATIENCE, async { tokio::join!(run, interrupt) })
        .await
        .unwrap();
    assert!(matches!(result, Err(ToolError::Cancelled)), "{result:?}");
    ended(one).await;
    ended(other).await;
}

#[tokio::test]
async fn a_program_that_nobody_waits_for_takes_what_it_started_with_it() {
    let watched = Watched::new().await;
    let args = script(family(watched.port()));
    let (one, other) = tokio::select! {
        _ = run_tool(Path::new("node"), &args, CancellationToken::new(), |_| {}) => {
            panic!("it should stay")
        }
        both = async { (watched.next().await, watched.next().await) } => both,
    };
    ended(one).await;
    ended(other).await;
}

#[tokio::test]
async fn a_program_that_has_finished_leaves_nothing() {
    let watched = Watched::new().await;
    let port = watched.port();
    // It ends as soon as its child runs. The child holds on to its output.
    let text = format!(
        r#"const stay = `const c = require("node:net").connect({port}, "127.0.0.1");
             c.on("error", () => {{}}).on("close", () => process.exit());
             c.on("connect", () => process.send("runs"));
             setInterval(() => {{}}, 1000);`;
           require("node:child_process")
             .spawn(process.execPath, ["-e", stay], {{ stdio: ["ignore", 1, 2, "ipc"] }})
             .on("message", () => {{ console.log("done"); process.exit(); }});"#
    );
    let args = script(text);
    let mut lines = Vec::new();
    let run = run_tool(Path::new("node"), &args, CancellationToken::new(), |line| {
        lines.push(line.to_string());
    });
    let (result, child) = tokio::join!(timeout(PATIENCE, run), watched.next());
    result.unwrap().unwrap();
    assert_eq!(lines, ["done"]);
    ended(child).await;
}

#[tokio::test]
async fn a_dropped_helper_takes_what_it_started_with_it() {
    let watched = Watched::new().await;
    let helper = helper_with_a_child(&watched).await;
    let child = watched.next().await;
    drop(helper);
    ended(child).await;
}

#[tokio::test]
async fn a_stuck_helper_takes_what_it_started_with_it() {
    let watched = Watched::new().await;
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let config = HelperConfig {
        env: vec![("CHILD_PORT".into(), watched.port().to_string())],
        start_timeout: PATIENCE,
        ping_every: Duration::from_millis(100),
        ping_limit: Duration::from_secs(1),
        ..HelperConfig::new("node".into(), fixtures.join("good.mjs"))
    };
    let helper = Helper::start(config).await.unwrap();
    let child = watched.next().await;
    let stuck = timeout(PATIENCE, helper.request("get-stuck", Value::Null)).await;
    let stuck = stuck.expect("it should be noticed");
    assert!(matches!(stuck, Err(HelperError::Stuck)), "{stuck:?}");
    ended(child).await;
}

/// A helper that leaves without cleaning up, because of a fault or because the 6 seconds it
/// gives its jobs are over, may leave Chrome behind.
#[tokio::test]
async fn a_helper_that_leaves_takes_what_it_started_with_it() {
    let watched = Watched::new().await;
    let helper = helper_with_a_child(&watched).await;
    let child = watched.next().await;
    let left = timeout(PATIENCE, helper.request("leave", Value::Null)).await;
    let left = left.expect("it should be noticed");
    assert!(matches!(left, Err(HelperError::Stopped { .. })), "{left:?}");
    ended(child).await;
}

#[cfg(windows)]
mod on_windows {
    use std::collections::BTreeSet;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, IsWindowVisible,
    };
    use windows_sys::core::BOOL;

    use super::*;

    const APP_PORT: &str = "MW_TEST_APP_PORT";

    /// Stands for the app: it runs a helper and a tool, each with a child, until it is killed.
    #[tokio::test]
    #[ignore = "killing_the_app_leaves_nothing runs this in a program of its own"]
    async fn stands_for_the_app() {
        let Ok(port) = std::env::var(APP_PORT) else {
            return;
        };
        let port: u16 = port.parse().unwrap();
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        let ports = ["PORT", "CHILD_PORT"].map(|name| (name.to_string(), port.to_string()));
        let _helper = Helper::start(HelperConfig {
            env: ports.into(),
            start_timeout: PATIENCE,
            ..HelperConfig::new("node".into(), fixtures.join("good.mjs"))
        })
        .await
        .unwrap();
        let args = script(family(port));
        let _ = run_tool(Path::new("node"), &args, CancellationToken::new(), |_| {}).await;
    }

    #[tokio::test]
    async fn killing_the_app_leaves_nothing() {
        let watched = Watched::new().await;
        let mut app = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "on_windows::stands_for_the_app", "--ignored"])
            .env(APP_PORT, watched.port().to_string())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut programs = Vec::new();
        for _ in 0..4 {
            programs.push(watched.next().await);
        }
        // This is what Task Manager does.
        app.kill().unwrap();
        app.wait().unwrap();
        for program in programs {
            ended(program).await;
        }
    }

    /// The console windows on the screen now.
    fn console_windows() -> BTreeSet<isize> {
        unsafe extern "system" fn look(window: HWND, found: LPARAM) -> BOOL {
            let mut name = [0_u16; 64];
            // SAFETY: the buffer is as long as it says, and `found` is the set that
            // `console_windows` passes and keeps until `EnumWindows` returns.
            unsafe {
                let length = GetClassNameW(window, name.as_mut_ptr(), name.len() as i32);
                let name = String::from_utf16_lossy(&name[..length.max(0) as usize]);
                let is_console = ["ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS"];
                if IsWindowVisible(window) != 0 && is_console.contains(&name.as_str()) {
                    (*(found as *mut BTreeSet<isize>)).insert(window as isize);
                }
            }
            1
        }
        let mut found = BTreeSet::new();
        // SAFETY: `look` is called only until this returns, and `found` lives longer.
        unsafe { EnumWindows(Some(look), &raw mut found as LPARAM) };
        found
    }

    /// Whether a console window shows, even for a moment, while `work` goes on.
    async fn opens_a_console_window(work: impl Future<Output = ()>) -> bool {
        let done = Arc::new(AtomicBool::new(false));
        let before = console_windows();
        let watcher = std::thread::spawn({
            let done = done.clone();
            move || {
                while !done.load(Ordering::Relaxed) {
                    if !console_windows().is_subset(&before) {
                        return true;
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                false
            }
        });
        work.await;
        done.store(true, Ordering::Relaxed);
        watcher.join().unwrap()
    }

    // One test, so that the window that the second part opens is not seen by the first.
    #[tokio::test]
    async fn no_console_window_appears() {
        // As Puppeteer ends Chrome: with taskkill, through a command line, and asking for no
        // window to be hidden. The helper starts it, so it is a program's program's program.
        let text = r#"
            const { execSync, spawn } = require("node:child_process");
            for (let n = 0; n < 5; n++) {
              const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
              console.log(String(execSync(`taskkill /pid ${child.pid} /T /F`)).trim());
            }"#;
        let args = script(text.into());
        let mut killed = 0;
        let seen = opens_a_console_window(async {
            let run = run_tool(Path::new("node"), &args, CancellationToken::new(), |line| {
                killed += usize::from(line.contains("SUCCESS"));
            });
            timeout(PATIENCE, run).await.unwrap().unwrap();
        });
        assert!(!seen.await, "a console window appeared");
        // One line for each program that taskkill ended.
        assert!(killed >= 5, "taskkill ended only {killed}");

        // The watching itself works: this does open one.
        let seen = opens_a_console_window(async {
            let mut visible = Command::new("cmd.exe")
                .args(["/C", "ping -n 3 127.0.0.1"])
                .creation_flags(0x10) // CREATE_NEW_CONSOLE
                .spawn()
                .unwrap();
            tokio::task::spawn_blocking(move || visible.wait().unwrap())
                .await
                .unwrap();
        });
        assert!(seen.await, "a console window that is there was not seen");
    }
}
