//! Hands tasks from the main window to the second one, and its answers back.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

struct Line {
    send: Sender<String>,
    receive: Mutex<Receiver<String>>,
}

impl Default for Line {
    fn default() -> Self {
        let (send, receive) = channel();
        Self {
            send,
            receive: Mutex::new(receive),
        }
    }
}

impl Line {
    fn put(&self, text: String) {
        self.send
            .send(text)
            .expect("the other end is in the same place");
    }
}

#[derive(Default)]
pub struct Relay {
    tasks: Line,
    answers: Line,
    /// It once did not answer in time. A late answer would be taken for that of the next task.
    lost: AtomicBool,
}

impl Relay {
    /// Gives a task and blocks until it is answered.
    pub fn ask(&self, task: String, limit: Duration) -> Result<String, String> {
        let lost = || "The second window did not answer.".to_string();
        if self.lost.load(Ordering::Relaxed) {
            return Err(lost());
        }
        self.tasks.put(task);
        let answers = self.answers.receive.lock();
        answers
            .unwrap_or_else(PoisonError::into_inner)
            .recv_timeout(limit)
            .map_err(|_| {
                self.lost.store(true, Ordering::Relaxed);
                lost()
            })
    }

    /// Blocks until there is a task.
    pub fn next_task(&self) -> Result<String, String> {
        let tasks = self.tasks.receive.lock();
        tasks
            .unwrap_or_else(PoisonError::into_inner)
            .recv()
            .map_err(|error| error.to_string())
    }

    pub fn answer(&self, answer: String) {
        self.answers.put(answer);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    use super::Relay;

    #[test]
    fn every_task_gets_its_own_answer() {
        let relay = Arc::new(Relay::default());
        let second = Arc::clone(&relay);
        let window = thread::spawn(move || {
            for _ in 0..3 {
                let task = second.next_task().unwrap();
                second.answer(format!("done: {task}"));
            }
        });
        for task in ["a", "b", "c"] {
            let answer = relay.ask(task.into(), Duration::from_secs(10));
            assert_eq!(answer, Ok(format!("done: {task}")));
        }
        window.join().unwrap();
    }

    #[test]
    fn a_late_answer_is_not_taken_for_the_next_one() {
        let relay = Relay::default();
        assert!(relay.ask("a".into(), Duration::from_millis(5)).is_err());
        relay.answer("late".into());
        assert!(relay.ask("b".into(), Duration::from_secs(10)).is_err());
    }
}
