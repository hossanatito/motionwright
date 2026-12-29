//! Whether the thread of the window was held up: a small task is handed to it ten times a second,
//! and the longest that one had to wait is kept.

use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager};

const EVERY: Duration = Duration::from_millis(100);

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Wait {
    longest_ms: u64,
    /// When that task was handed in, in ms since 1970, which is how the page tells the time too.
    at: u64,
    /// How many were handed in.
    count: u32,
}

#[derive(Default)]
struct Watch {
    /// Tells the tasks of this watch from those of an earlier one.
    id: u32,
    going: bool,
    /// The task that has not been done yet. There is never more than one.
    waiting: Option<(Instant, SystemTime)>,
    longest: Option<(Duration, SystemTime)>,
    count: u32,
}

impl Watch {
    fn start(&mut self) -> u32 {
        *self = Self {
            id: self.id + 1,
            going: true,
            ..Self::default()
        };
        self.id
    }

    /// Whether to hand in a task now.
    fn hand_in(&mut self, now: Instant, date: SystemTime) -> bool {
        if self.waiting.is_some() {
            return false;
        }
        self.waiting = Some((now, date));
        self.count += 1;
        true
    }

    fn done(&mut self, now: Instant) {
        if let Some((since, date)) = self.waiting.take() {
            let waited = now.duration_since(since);
            if self.longest.is_none_or(|(longest, _)| waited > longest) {
                self.longest = Some((waited, date));
            }
        }
    }

    /// Stops. A task that still waits counts for as long as it has waited.
    fn stop(&mut self, now: Instant) -> Option<Wait> {
        self.done(now);
        self.going = false;
        let (longest, date) = self.longest.take()?;
        let at = date.duration_since(UNIX_EPOCH).unwrap_or_default();
        Some(Wait {
            longest_ms: longest.as_millis() as u64,
            at: at.as_millis() as u64,
            count: self.count,
        })
    }
}

#[derive(Default)]
pub struct Pulse(Mutex<Watch>);

impl Pulse {
    /// Does something with the watch `id`, unless that one is over.
    fn with<T>(&self, id: u32, act: impl FnOnce(&mut Watch) -> T) -> Option<T> {
        let mut watch = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        (watch.going && watch.id == id).then(|| act(&mut watch))
    }

    pub fn start(app: &AppHandle) {
        let pulse = app.state::<Self>();
        let id = pulse
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .start();
        let app = app.clone();
        thread::spawn(move || {
            let pulse = app.state::<Self>();
            while let Some(due) =
                pulse.with(id, |watch| watch.hand_in(Instant::now(), SystemTime::now()))
            {
                let window = app.clone();
                let task = move || {
                    window
                        .state::<Self>()
                        .with(id, |watch| watch.done(Instant::now()));
                };
                if due && app.run_on_main_thread(task).is_err() {
                    return; // The program is ending.
                }
                thread::sleep(EVERY);
            }
        });
    }

    /// Stops watching. Nothing when it was not being watched.
    pub fn stop(&self) -> Option<Wait> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .stop(Instant::now())
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant, UNIX_EPOCH};

    use super::{Pulse, Wait, Watch};

    const fn ms(ms: u64) -> Duration {
        Duration::from_millis(ms)
    }

    #[test]
    fn keeps_the_longest_wait_and_when_it_began() {
        let (start, date) = (Instant::now(), UNIX_EPOCH + ms(5000));
        let mut watch = Watch::default();
        watch.start();
        for (handed_in, done) in [(0, 2), (100, 700), (800, 803)] {
            assert!(watch.hand_in(start + ms(handed_in), date + ms(handed_in)));
            // One is waiting, so there is no second.
            assert!(!watch.hand_in(start + ms(handed_in + 1), date));
            watch.done(start + ms(done));
        }
        let wait = |longest_ms, at, count| {
            Some(Wait {
                longest_ms,
                at,
                count,
            })
        };
        assert_eq!(watch.stop(start + ms(900)), wait(600, 5100, 3));
        assert_eq!(watch.stop(start + ms(900)), None);

        watch.start();
        assert!(watch.hand_in(start, date));
        assert_eq!(watch.stop(start + ms(40)), wait(40, 5000, 1));
    }

    #[test]
    fn a_task_of_an_earlier_watch_counts_for_nothing() {
        let pulse = Pulse::default();
        let earlier = pulse.0.lock().unwrap().start();
        let later = pulse.0.lock().unwrap().start();
        assert_eq!(pulse.with(earlier, |_| ()), None);
        assert_eq!(pulse.with(later, |_| ()), Some(()));
        assert_eq!(pulse.stop(), None);
        assert_eq!(pulse.with(later, |_| ()), None);
    }
}
