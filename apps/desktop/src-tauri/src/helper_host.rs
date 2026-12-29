//! Keeps the Node helper running and knows how it is doing.

use std::sync::Arc;
use std::time::{Duration, Instant};

use mw_runtime::{Helper, HelperConfig, HelperError, end_all};
use serde_json::Value;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::sync::{Notify, watch};

use crate::commands::app::HelperStatus;

/// How long closing the app may wait for its programs. A little longer than the 7 seconds
/// `Helper::stop` gives the helper to leave before killing it, and short enough that everything
/// is gone within the 10 seconds that `check-window.ps1` allows.
const STOP_LIMIT: Duration = Duration::from_secs(8);
/// A helper that ran this long before it stopped is started again. One that stops sooner after a
/// restart would most likely go on doing so.
const STEADY: Duration = Duration::from_secs(60);

pub struct HelperHost {
    now: watch::Sender<Now>,
    changes: UnboundedSender<HelperStatus>,
    steady: Duration,
    retry: Notify,
    closing: watch::Sender<bool>,
    finished: Notify,
}

enum Now {
    Starting,
    Ready(Arc<Helper>),
    Failed { reason: String },
    Closing,
}

impl HelperHost {
    /// The receiver gets each new status, in order.
    pub fn new() -> (HelperHost, UnboundedReceiver<HelperStatus>) {
        let (changes, receiver) = unbounded_channel();
        let host = HelperHost {
            now: watch::Sender::new(Now::Starting),
            changes,
            steady: STEADY,
            retry: Notify::new(),
            closing: watch::Sender::new(false),
            finished: Notify::new(),
        };
        (host, receiver)
    }

    pub fn status(&self) -> HelperStatus {
        status(&self.now.borrow())
    }

    /// The helper that runs now, after waiting for one that is starting. The error is a sentence
    /// for the user.
    ///
    /// Ask for it again for each piece of work, and do not keep it: a helper that has stopped is
    /// replaced by a new one, and the old one refuses all work.
    pub async fn helper(&self) -> Result<Arc<Helper>, String> {
        let mut now = self.now.subscribe();
        // One that has just stopped is about to be replaced.
        let settled = |now: &Now| match now {
            Now::Starting => false,
            Now::Ready(helper) => !helper.has_stopped(),
            Now::Failed { .. } | Now::Closing => true,
        };
        match now.wait_for(settled).await.as_deref() {
            Ok(Now::Ready(helper)) => Ok(helper.clone()),
            Ok(Now::Failed { reason }) => Err(reason.clone()),
            _ => Err("MotionWright is closing.".into()),
        }
    }

    /// Starts the helper again if it has failed.
    pub fn retry(&self) {
        let asked = self.change_if(|now| matches!(now, Now::Failed { .. }), || Now::Starting);
        if asked {
            self.retry.notify_one();
        }
    }

    /// Starts the helper and looks after it until `stop` is called.
    pub async fn run(&self, config: HelperConfig) {
        while let Some(error) = self.run_until_it_fails(&config).await {
            let reason = reason(&error);
            self.set(Now::Failed { reason });
            tokio::select! {
                () = self.retry.notified() => {}
                () = self.closing() => break,
            }
        }
        self.finished.notify_one();
    }

    /// Ends every program of ours for good, because the app is closing: the helper, and tools
    /// such as FFmpeg. The app must not end before this has.
    pub async fn stop(&self) {
        end_all(self.stop_helper(), STOP_LIMIT).await;
    }

    /// Stops the helper for good. This gives its jobs time to clean up, which they would not get
    /// if the app just ended.
    async fn stop_helper(&self) {
        // The window is not told, because it is closing too.
        self.now.send_replace(Now::Closing);
        self.closing.send_replace(true);
        self.finished.notified().await;
    }

    async fn closing(&self) {
        // `self` holds the sender, so this cannot fail.
        let _ = self.closing.subscribe().wait_for(|closing| *closing).await;
    }

    /// Starts the helper again when it stops, unless it does so soon after a restart. One that is
    /// stuck is always started again: it took a while to notice, so this cannot go round fast. A
    /// helper that cannot start at all is not tried again, because the user would wait twice as
    /// long to hear about it. The answer is `None` if the app is closing.
    async fn run_until_it_fails(&self, config: &HelperConfig) -> Option<HelperError> {
        let mut restarted = None::<Instant>;
        loop {
            let started = tokio::select! {
                // First, because a start that fails while the app is closing is no failure.
                biased;
                // The unfinished start is dropped, which kills the process. `stop` sees to it
                // that this has happened before the app ends.
                () = self.closing() => return None,
                started = Helper::start(config.clone()) => started,
            };
            let helper = match started {
                Ok(helper) => Arc::new(helper),
                Err(error) => {
                    log_failure(&error);
                    return Some(error);
                }
            };
            self.set(Now::Ready(helper.clone()));

            let stopped = tokio::select! {
                error = why_it_stopped(&helper) => Some(error),
                () = self.closing() => None,
            };
            let Some(error) = stopped else {
                helper.stop().await;
                return None;
            };
            log_failure(&error);
            let too_soon = restarted.is_some_and(|then| then.elapsed() < self.steady);
            if too_soon && !matches!(error, HelperError::Stuck) {
                return Some(error);
            }
            restarted = Some(Instant::now());
            self.set(Now::Starting);
        }
    }

    fn set(&self, new: Now) {
        // Once the app is closing, nothing else counts.
        self.change_if(|now| !matches!(now, Now::Closing), || new);
    }

    /// Sends the change while the state is still locked, so that changes arrive in the order they
    /// happen.
    fn change_if(&self, wanted: impl FnOnce(&Now) -> bool, new: impl FnOnce() -> Now) -> bool {
        self.now.send_if_modified(|now| {
            if !wanted(now) {
                return false;
            }
            *now = new();
            // This fails only if nobody listens.
            let _ = self.changes.send(status(now));
            true
        })
    }
}

fn status(now: &Now) -> HelperStatus {
    match now {
        Now::Starting | Now::Closing => HelperStatus::Starting,
        Now::Ready(helper) => HelperStatus::Ready {
            helper_version: helper.info().helper_version.clone(),
            node_version: helper.info().node_version.clone(),
        },
        Now::Failed { reason } => HelperStatus::Failed {
            reason: reason.clone(),
        },
    }
}

/// What the user is not told: the paths, and what the system said. What the helper itself said is
/// left out, because that can hold the user's own text.
fn log_failure(error: &HelperError) {
    match error {
        HelperError::Stopped { code, .. } => log::error!("The helper stopped with code {code:?}"),
        HelperError::Remote { code, .. } => log::error!("The helper refused with code {code}"),
        error => log::error!("The helper failed: {error:?}"),
    }
}

async fn why_it_stopped(helper: &Helper) -> HelperError {
    helper.stopped().await;
    // Every request to a helper that has stopped is answered with the reason.
    match helper.request("helper/hello", Value::Null).await {
        Err(error) => error,
        Ok(_) => HelperError::Stopped {
            code: None,
            last_log: String::new(),
        },
    }
}

/// Explains an error to the user: a plain sentence, then what the helper last logged.
fn reason(error: &HelperError) -> String {
    if let HelperError::Stopped { last_log, .. } = error
        && let Some(line) = telling_line(last_log)
    {
        return format!("{error} It last reported: {line}");
    }
    error.to_string()
}

/// The last line of a log, or the error itself if Node ended with one: Node writes where the
/// error happened and its own version after it.
fn telling_line(log: &str) -> Option<&str> {
    let mut lines = log
        .lines()
        .rev()
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let last = lines.clone().next()?;
    if !last.starts_with("Node.js v") {
        return Some(last);
    }
    lines.find(|line| names_an_error(line)).or(Some(last))
}

/// Whether a line starts as Node reports an error: `TypeError: ...`, or
/// `Error [ERR_MODULE_NOT_FOUND]: ...` for one with a code.
fn names_an_error(line: &str) -> bool {
    let Some((name, _)) = line.split_once(':') else {
        return false;
    };
    let name = match name.split_once(" [") {
        Some((name, code)) if code.ends_with(']') => name,
        _ => name,
    };
    name.ends_with("Error")
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;

    use mw_runtime::{HelperConfig, HelperError};
    use serde_json::Value;
    use tokio::io::AsyncReadExt;
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::mpsc::UnboundedReceiver;
    use tokio::task::JoinHandle;
    use tokio::time::timeout;

    use super::{HelperHost, STEADY, reason};
    use crate::commands::app::HelperStatus;

    const PATIENCE: Duration = Duration::from_secs(20);

    /// Says hello, then stops with an error if there is a file named `crash` beside it.
    /// It removes that file first when it is empty, so it stops only once.
    const HELPER: &str = r#"
        import { existsSync, readFileSync, rmSync } from "node:fs";
        import { createInterface } from "node:readline";
        const crash = new URL("crash", import.meta.url);
        createInterface({ input: process.stdin }).once("line", (text) => {
          const { id } = JSON.parse(text);
          const result = { protocol: 1, helperVersion: "9.8.7", nodeVersion: "v1.2.3" };
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n", () => {
            if (!existsSync(crash)) return;
            if (readFileSync(crash).length === 0) rmSync(crash);
            throw new Error("the disk is full");
          });
        });
    "#;

    struct Running {
        host: Arc<HelperHost>,
        changes: UnboundedReceiver<HelperStatus>,
        task: JoinHandle<()>,
    }

    impl Running {
        fn start(folder: &Path) -> Running {
            Running::start_with(folder, STEADY, |_| {})
        }

        fn start_with(
            folder: &Path,
            steady: Duration,
            change: impl FnOnce(&mut HelperConfig),
        ) -> Running {
            let (mut host, changes) = HelperHost::new();
            host.steady = steady;
            let host = Arc::new(host);
            let mut config = HelperConfig::new("node".into(), folder.join("helper.mjs"));
            change(&mut config);
            let task = tokio::spawn({
                let host = host.clone();
                async move { host.run(config).await }
            });
            Running {
                host,
                changes,
                task,
            }
        }

        async fn next(&mut self) -> HelperStatus {
            timeout(PATIENCE, self.changes.recv())
                .await
                .expect("the status did not change")
                .expect("the host went away")
        }

        async fn next_failure(&mut self) -> String {
            match self.next().await {
                HelperStatus::Failed { reason } => reason,
                other => panic!("expected a failure, got {other:?}"),
            }
        }

        async fn has_no_more_changes(&mut self) -> bool {
            let more = timeout(Duration::from_millis(500), self.changes.recv()).await;
            !matches!(more, Ok(Some(_)))
        }
    }

    impl Drop for Running {
        fn drop(&mut self) {
            self.task.abort();
        }
    }

    fn folder_with(files: &[(&str, &str)]) -> tempfile::TempDir {
        let folder = tempfile::tempdir().unwrap();
        for (name, text) in files {
            std::fs::write(folder.path().join(name), text).unwrap();
        }
        folder
    }

    fn ready() -> HelperStatus {
        HelperStatus::Ready {
            helper_version: "9.8.7".into(),
            node_version: "v1.2.3".into(),
        }
    }

    #[tokio::test]
    async fn starts_the_helper_and_reports_ready() {
        let folder = folder_with(&[("helper.mjs", HELPER)]);
        let mut running = Running::start(folder.path());
        assert_eq!(running.host.status(), HelperStatus::Starting);
        assert_eq!(running.next().await, ready());
        assert_eq!(running.host.status(), ready());
        assert!(running.has_no_more_changes().await);
    }

    #[tokio::test]
    async fn restarts_a_helper_that_stops() {
        let folder = folder_with(&[("helper.mjs", HELPER), ("crash", "")]);
        let mut running = Running::start(folder.path());
        assert_eq!(running.next().await, ready());
        assert_eq!(running.next().await, HelperStatus::Starting);
        assert_eq!(running.next().await, ready());
        assert!(running.has_no_more_changes().await);
    }

    #[tokio::test]
    async fn gives_up_when_the_restarted_helper_stops_too() {
        let folder = folder_with(&[("helper.mjs", HELPER), ("crash", "every time")]);
        let mut running = Running::start(folder.path());
        assert_eq!(running.next().await, ready());
        assert_eq!(running.next().await, HelperStatus::Starting);
        assert_eq!(running.next().await, ready());
        assert_eq!(
            running.next_failure().await,
            "The video engine stopped unexpectedly. It last reported: Error: the disk is full"
        );
        assert!(running.has_no_more_changes().await);
    }

    #[tokio::test]
    async fn restarts_again_a_helper_that_ran_well_in_between() {
        let folder = folder_with(&[("helper.mjs", HELPER), ("crash", "every time")]);
        let mut running = Running::start_with(folder.path(), Duration::ZERO, |_| {});
        for _ in 0..3 {
            assert_eq!(running.next().await, ready());
            assert_eq!(running.next().await, HelperStatus::Starting);
        }
    }

    /// Says hello and answers `echo`, but `block` keeps it from ever answering again.
    const BLOCKING_HELPER: &str = r#"
        import { createInterface } from "node:readline";
        createInterface({ input: process.stdin }).on("line", (text) => {
          const { id, method } = JSON.parse(text);
          if (method === "block") {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          }
          const result = { protocol: 1, helperVersion: "9.8.7", nodeVersion: "v1.2.3" };
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
        });
    "#;

    /// Whoever asks for the helper gets one that works, also right after the last one was stuck.
    #[tokio::test]
    async fn a_stuck_helper_is_replaced_every_time() {
        let folder = folder_with(&[("helper.mjs", BLOCKING_HELPER)]);
        let mut running = Running::start_with(folder.path(), STEADY, |config| {
            config.ping_every = Duration::from_millis(100);
            config.ping_limit = Duration::from_secs(1);
        });
        for _ in 0..3 {
            let helper = running.host.helper().await.unwrap();
            helper.request("echo", Value::Null).await.unwrap();
            let stuck = timeout(PATIENCE, helper.request("block", Value::Null)).await;
            let stuck = stuck.expect("it should be noticed").unwrap_err();
            assert_eq!(stuck.to_string(), "The graphics helper stopped answering.");
            assert_eq!(running.next().await, ready());
            assert_eq!(running.next().await, HelperStatus::Starting);
        }
    }

    #[tokio::test]
    async fn the_helper_is_waited_for_until_it_has_started_or_failed() {
        let folder = folder_with(&[]);
        let mut running = Running::start(folder.path());
        let refused = timeout(PATIENCE, running.host.helper()).await.unwrap();
        assert_eq!(Err(running.next_failure().await), refused.map(|_| ()));

        std::fs::write(folder.path().join("helper.mjs"), HELPER).unwrap();
        running.host.retry();
        let helper = timeout(PATIENCE, running.host.helper()).await.unwrap();
        assert_eq!(helper.unwrap().info().helper_version, "9.8.7");

        running.host.stop_helper().await;
        let refused = timeout(PATIENCE, running.host.helper()).await.unwrap();
        assert_eq!(
            refused.map(|_| ()),
            Err("MotionWright is closing.".to_string())
        );
    }

    #[tokio::test]
    async fn retry_starts_a_failed_helper_once() {
        let folder = folder_with(&[]);
        let mut running = Running::start(folder.path());
        let reason = running.next_failure().await;
        assert!(
            reason.starts_with("The video engine could not be started. A file it needs is missing"),
            "{reason}"
        );

        std::fs::write(folder.path().join("helper.mjs"), HELPER).unwrap();
        // Two quick clicks ask only once.
        running.host.retry();
        running.host.retry();
        assert_eq!(running.host.status(), HelperStatus::Starting);
        assert_eq!(running.next().await, HelperStatus::Starting);
        assert_eq!(running.next().await, ready());
        assert!(running.has_no_more_changes().await);
    }

    #[tokio::test]
    async fn retry_does_nothing_unless_the_helper_has_failed() {
        let folder = folder_with(&[("helper.mjs", HELPER)]);
        let mut running = Running::start(folder.path());
        assert_eq!(running.next().await, ready());
        running.host.retry();
        assert_eq!(running.host.status(), ready());
        assert!(running.has_no_more_changes().await);
    }

    /// Connects to `port`, so that a test can see when the process ends, and never stops by
    /// itself. It says hello only if `answers`.
    fn stubborn_helper(port: u16, answers: bool) -> String {
        let answer = if answers { HELPER } else { "" };
        format!(
            r#"import {{ connect }} from "node:net";
            connect({port}, "127.0.0.1").on("error", () => {{}});
            setInterval(() => {{}}, 1000);
            {answer}"#
        )
    }

    async fn ends(mut connection: TcpStream) {
        let mut nothing = [0];
        // An error also means that the other end is gone.
        let _ = timeout(Duration::from_secs(10), connection.read(&mut nothing))
            .await
            .expect("the helper is still running");
    }

    #[tokio::test]
    async fn stop_ends_a_helper_that_ignores_its_input_closing() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let script = stubborn_helper(listener.local_addr().unwrap().port(), true);
        let folder = folder_with(&[("helper.mjs", &script)]);
        let mut running = Running::start(folder.path());
        assert_eq!(running.next().await, ready());
        let (connection, _) = listener.accept().await.unwrap();

        running.host.stop_helper().await;
        assert!((&mut running.task).await.is_ok(), "the host still runs");
        ends(connection).await;
        assert!(running.has_no_more_changes().await);
    }

    #[tokio::test]
    async fn stop_waits_for_a_helper_that_is_still_cleaning_up() {
        // The helper gives its cancelled jobs up to 6 seconds to stop before it leaves.
        let script = format!(
            r#"import {{ writeFileSync }} from "node:fs";
            process.stdin.on("end", () => setTimeout(
              () => writeFileSync(new URL("cleaned", import.meta.url), ""), 4000));
            {HELPER}"#
        );
        let folder = folder_with(&[("helper.mjs", &script)]);
        let mut running = Running::start(folder.path());
        assert_eq!(running.next().await, ready());
        running.host.stop_helper().await;
        assert!(folder.path().join("cleaned").exists());
    }

    #[tokio::test]
    async fn stop_ends_a_helper_that_is_still_starting() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let script = stubborn_helper(listener.local_addr().unwrap().port(), false);
        let folder = folder_with(&[("helper.mjs", &script)]);
        let running = Running::start(folder.path());
        let (connection, _) = listener.accept().await.unwrap();

        running.host.stop_helper().await;
        ends(connection).await;
    }

    #[tokio::test]
    async fn stop_returns_at_once_after_a_failure() {
        let folder = folder_with(&[]);
        let mut running = Running::start(folder.path());
        running.next_failure().await;
        timeout(Duration::from_secs(1), running.host.stop_helper())
            .await
            .expect("stopping took too long");
    }

    #[test]
    fn the_reason_ends_with_the_most_useful_log_line() {
        let stopped = |last_log: &str| {
            reason(&HelperError::Stopped {
                code: Some(1),
                last_log: last_log.into(),
            })
        };
        assert_eq!(stopped(""), "The video engine stopped unexpectedly.");
        assert_eq!(
            stopped("loading\nout of memory\n"),
            "The video engine stopped unexpectedly. It last reported: out of memory"
        );
        // Node writes the error first, then where it happened and its own version.
        assert_eq!(
            stopped(
                "file:///helper.mjs:3\nthrow error;\n^\n\n\
                 Error: EPERM: operation not permitted\n    at open (node:fs:1:2) {\n  \
                 code: 'EPERM'\n}\n\nNode.js v22.24.0"
            ),
            "The video engine stopped unexpectedly. \
             It last reported: Error: EPERM: operation not permitted"
        );
        for error in [
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'x'",
            "TypeError [ERR_INVALID_ARG_TYPE]: The \"path\" argument must be a string",
            "SyntaxError: Unexpected token",
        ] {
            assert_eq!(
                stopped(&format!("{error}\n    at x.mjs:1:2\n\nNode.js v22.24.0")),
                format!("The video engine stopped unexpectedly. It last reported: {error}")
            );
        }
        assert_eq!(
            reason(&HelperError::TimedOut),
            "The video engine did not answer in time."
        );
    }
}
