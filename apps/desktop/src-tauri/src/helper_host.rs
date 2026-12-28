//! Keeps the Node helper running and knows how it is doing.

use std::sync::{Mutex, PoisonError};

use mw_runtime::{Helper, HelperConfig, HelperError};
use serde_json::Value;
use tokio::sync::Notify;

use crate::commands::HelperStatus;

pub struct HelperHost {
    status: Mutex<HelperStatus>,
    retry: Notify,
    on_change: Box<dyn Fn(HelperStatus) + Send + Sync>,
}

impl HelperHost {
    /// `on_change` is called with each new status, in order. It must not call the host.
    pub fn new(on_change: impl Fn(HelperStatus) + Send + Sync + 'static) -> HelperHost {
        HelperHost {
            status: Mutex::new(HelperStatus::Starting),
            retry: Notify::new(),
            on_change: Box::new(on_change),
        }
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

    /// Starts the helper and looks after it. This never returns.
    pub async fn run(&self, config: HelperConfig) {
        loop {
            let error = self.run_until_it_fails(&config).await;
            let reason = reason(&error);
            self.set(HelperStatus::Failed { reason });
            self.retry.notified().await;
        }
    }

    /// Restarts the helper the first time it stops. A helper that cannot start at all is not
    /// tried again, because the user would wait twice as long to hear about it.
    async fn run_until_it_fails(&self, config: &HelperConfig) -> HelperError {
        let mut restarted = false;
        loop {
            let error = match Helper::start(config.clone()).await {
                Ok(helper) => {
                    let info = helper.info();
                    self.set(HelperStatus::Ready {
                        helper_version: info.helper_version.clone(),
                        node_version: info.node_version.clone(),
                    });
                    why_it_stopped(&helper).await
                }
                Err(error) => return error,
            };
            if restarted {
                return error;
            }
            restarted = true;
            self.set(HelperStatus::Starting);
        }
    }

    fn set(&self, new: HelperStatus) {
        self.change(&mut self.lock(), new);
    }

    /// Tells the listener while the status is still locked, so that it hears of changes in
    /// the order they happen.
    fn change(&self, status: &mut HelperStatus, new: HelperStatus) {
        *status = new.clone();
        (self.on_change)(new);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HelperStatus> {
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
    let is_error = |line: &&str| {
        line.split_once(':')
            .is_some_and(|(name, _)| name.ends_with("Error"))
    };
    lines.find(is_error).or(Some(last))
}

#[cfg(test)]
mod tests {
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;

    use mw_runtime::{HelperConfig, HelperError};
    use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};
    use tokio::task::JoinHandle;
    use tokio::time::timeout;

    use super::{HelperHost, reason};
    use crate::commands::HelperStatus;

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
            let (sender, changes) = unbounded_channel();
            let host = Arc::new(HelperHost::new(move |status| {
                let _ = sender.send(status);
            }));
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
            timeout(Duration::from_millis(500), self.changes.recv())
                .await
                .is_err()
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
        assert_eq!(
            reason(&HelperError::TimedOut),
            "The video engine did not answer in time."
        );
    }
}
