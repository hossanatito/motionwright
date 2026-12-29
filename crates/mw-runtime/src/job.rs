//! One piece of work that the helper has been asked to do.

use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Value, json};
use tokio::sync::mpsc::{self, Receiver, UnboundedSender};
use tokio::sync::oneshot;

use crate::helper::{Answer, Shared, lock};
use crate::{HelperError, Progress, protocol};

/// How much progress is kept for someone who is slow to read it.
const PROGRESS_KEPT: usize = 256;

/// Work under way in the helper. Dropping it cancels the work without waiting for it to stop.
pub struct Job {
    id: u64,
    state: Shared,
    input: UnboundedSender<Option<Vec<u8>>>,
    answer: oneshot::Receiver<Answer>,
    progress: Receiver<Progress>,
    cancelled: AtomicBool,
}

/// Where the answer and the progress of a job go.
pub(crate) struct Waiting {
    answer: oneshot::Sender<Answer>,
    progress: mpsc::Sender<Progress>,
}

impl Waiting {
    /// Both fail only if nobody is waiting any more, or if nobody reads the progress.
    pub fn tell(&self, progress: Progress) {
        let _ = self.progress.try_send(progress);
    }

    pub fn answer(self, answer: Answer) {
        let _ = self.answer.send(answer);
    }
}

impl Job {
    pub(crate) fn start(
        id: u64,
        method: &str,
        params: Value,
        state: Shared,
        input: UnboundedSender<Option<Vec<u8>>>,
    ) -> Job {
        let (answer, answered) = oneshot::channel();
        let (progress, told) = mpsc::channel(PROGRESS_KEPT);
        let waiting = Waiting { answer, progress };
        let job = Job {
            id,
            state,
            input,
            answer: answered,
            progress: told,
            cancelled: AtomicBool::new(false),
        };
        {
            let mut state = lock(&job.state);
            if let Some(error) = state.ended.clone() {
                waiting.answer(Err(error));
                drop(state);
                return job;
            }
            state.waiting.insert(id, waiting);
        }
        job.send(protocol::line(Some(id), method, params));
        job
    }

    /// Tells how far the work is. `recv` gives `None` once the work has ended, so read until
    /// then and call `finished` after it. Whoever does not care need not read it. Progress that
    /// is not read may be dropped, so do not wait for the last of it.
    pub fn progress(&mut self) -> &mut Receiver<Progress> {
        &mut self.progress
    }

    /// Asks the helper, once, to stop the work. `finished` still answers.
    pub fn cancel(&self) {
        if !self.cancelled.swap(true, Ordering::Relaxed) {
            let params = json!({ "requestId": self.id });
            self.send(protocol::line(None, "job/cancel", params));
        }
    }

    /// Waits for the answer; there is no time limit. After a cancel it comes when the work has
    /// stopped, or when the helper has given up on waiting for that, 6 seconds later: as
    /// `HelperError::Cancelled`, or as a result if the work was done before the cancel arrived.
    pub async fn finished(mut self) -> Result<Value, HelperError> {
        let answer = (&mut self.answer).await;
        answer.unwrap_or(Err(HelperError::Stopped {
            code: None,
            last_log: String::new(),
        }))
    }

    fn send(&self, line: Vec<u8>) {
        // This fails only once the writer has given up, and then the process is ended, which
        // fails the job.
        let _ = self.input.send(Some(line));
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        // An answered job is no longer in the list.
        if lock(&self.state).waiting.remove(&self.id).is_some() {
            self.cancel();
        }
    }
}
