//! Keeps the Node helper running and knows how it is doing.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use mw_runtime::{Helper, HelperConfig, HelperError};
use serde_json::Value;
use tokio::sync::mpsc::{UnboundedReceiver, UnboundedSender, unbounded_channel};
use tokio::sync::{Notify, watch};
use tokio::time::{sleep, timeout};

use crate::commands::app::HelperStatus;

/// How long closing the app may wait for the helper. A little longer than the 7 seconds
/// `Helper::stop` gives the helper to leave before killing it, and short enough that everything
/// is gone within the 10 seconds that `check-window.ps1` allows.
const STOP_LIMIT: Duration = Duration::from_secs(8);
/// How long a helper that has been dropped is given to be killed.
const KILL_PAUSE: Duration = Duration::from_millis(200);

pub struct HelperHost {
    status: Mutex<HelperStatus>,
    changes: UnboundedSender<HelperStatus>,
    retry: Notify,
    closing: watch::Sender<bool>,
    finished: Notify,
}

impl HelperHost {
    /// The receiver gets each new status, in order.
    pub fn new() -> (HelperHost, UnboundedReceiver<HelperStatus>) {
        let (changes, receiver) = unbounded_channel();
        let host = HelperHost {
            status: Mutex::new(HelperStatus::Starting),
            changes,
            retry: Notify::new(),
            closing: watch::Sender::new(false),
            finished: Notify::new(),
        };
        (host, receiver)
    }

    pub fn status(&self) -> HelperStatus {
        self.lock().clone()
    }

    /// Starts the helper again if it has failed.
    pub fn retry(&self) {
        let mut status = self.lock();
        if matches!(*status, HelperStatus::Failed { .. }) {
            self.change(&mut status, HelperStatus::Starting);
            self.retry.notify_one();
        }
    }

    /// Starts the helper and looks after it until `stop` is called.
    pub async fn run(&self, config: HelperConfig) {
        while let Some(error) = self.run_until_it_fails(&config).await {
            // This has the paths and what the system said, which the user is not shown.
            eprintln!("The helper failed: {error:?}");
            let reason = reason(&error);
            self.set(HelperStatus::Failed { reason });
            tokio::select! {
                () = self.retry.notified() => {}
                () = self.closing() => break,
            }
        }
        self.finished.notify_one();
    }

    /// Stops the helper for good, because the app is closing. Windows does not end the
    /// programs an app started when the app ends.
    pub async fn stop(&self) {
        self.closing.send_replace(true);
        let _ = timeout(STOP_LIMIT, self.finished.notified()).await;
    }

    async fn closing(&self) {
        // `self` holds the sender, so this cannot fail.
        let _ = self.closing.subscribe().wait_for(|closing| *closing).await;
    }

    /// Restarts the helper the first time it stops. A helper that cannot start at all is not
    /// tried again, because the user would wait twice as long to hear about it. The answer is
    /// `None` if the app is closing.
    async fn run_until_it_fails(&self, config: &HelperConfig) -> Option<HelperError> {
        let mut restarted = false;
        loop {
            let started = tokio::select! {
                started = Helper::start(config.clone()) => started,
                () = self.closing() => {
                    // The unfinished start has been dropped, which kills the process, but
                    // only while the app is still there to do it.
                    sleep(KILL_PAUSE).await;
                    return None;
                }
            };
            let helper = match started {
                Ok(helper) => helper,
                Err(error) => return Some(error),
            };
            let info = helper.info();
            self.set(HelperStatus::Ready {
                helper_version: info.helper_version.clone(),
                node_version: info.node_version.clone(),
            });

            let stopped = tokio::select! {
                error = why_it_stopped(&helper) => Some(error),
                () = self.closing() => None,
            };
            let Some(error) = stopped else {
                helper.stop().await;
                return None;
            };
            if restarted {
                return Some(error);
            }
            restarted = true;
            self.set(HelperStatus::Starting);
        }
    }

    fn set(&self, new: HelperStatus) {
        self.change(&mut self.lock(), new);
    }

    /// Sends the change while the status is still locked, so that changes arrive in the order
    /// they happen.
    fn change(&self, status: &mut HelperStatus, new: HelperStatus) {
        *status = new.clone();
        // This fails only if nobody listens.
        let _ = self.changes.send(new);
    }

    fn lock(&self) -> MutexGuard<'_, HelperStatus> {
        self.status.lock().unwrap_or_else(PoisonError::into_inner)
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
    use tokio::io::AsyncReadExt;
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::mpsc::UnboundedReceiver;
    use tokio::task::JoinHandle;
    use tokio::time::timeout;

    use super::{HelperHost, reason};
    use crate::commands::app::HelperStatus;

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
            let (host, changes) = HelperHost::new();
            let host = Arc::new(host);
            let config = HelperConfig {
                node: "node".into(),
                script: folder.join("helper.mjs"),
                env: Vec::new(),
                start_timeout: Duration::from_secs(10),
            };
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
            timeout(Duration::from_secs(20), self.changes.recv())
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

        running.host.stop().await;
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
        running.host.stop().await;
        assert!(folder.path().join("cleaned").exists());
    }

    #[tokio::test]
    async fn stop_ends_a_helper_that_is_still_starting() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let script = stubborn_helper(listener.local_addr().unwrap().port(), false);
        let folder = folder_with(&[("helper.mjs", &script)]);
        let running = Running::start(folder.path());
        let (connection, _) = listener.accept().await.unwrap();

        running.host.stop().await;
        ends(connection).await;
    }

    #[tokio::test]
    async fn stop_returns_at_once_after_a_failure() {
        let folder = folder_with(&[]);
        let mut running = Running::start(folder.path());
        running.next_failure().await;
        timeout(Duration::from_secs(1), running.host.stop())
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
