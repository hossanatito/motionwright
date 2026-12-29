//! How much memory undo takes. This is a program of its own, because it counts every byte.

mod common;

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicIsize, Ordering};

use common::*;
use mw_project::*;
use serde_json::json;
use uuid::Uuid;

/// The system's allocator, and how many bytes are in use.
struct Counting;

static IN_USE: AtomicIsize = AtomicIsize::new(0);

// SAFETY: it only passes on what it is asked.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        IN_USE.fetch_add(layout.size() as isize, Ordering::SeqCst);
        // SAFETY: as for this function.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        IN_USE.fetch_sub(layout.size() as isize, Ordering::SeqCst);
        // SAFETY: as for this function.
        unsafe { System.dealloc(pointer, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// The bytes that `make` leaves in use, and what it made.
fn measure<T>(make: impl FnOnce() -> T) -> (isize, T) {
    let before = IN_USE.load(Ordering::SeqCst);
    let made = make();
    (IN_USE.load(Ordering::SeqCst) - before, made)
}

/// 20 tracks of 100 clips each, and 100 graphics.
fn large() -> Document {
    let mut document = example();
    let clip = document.project.tracks[1].clips[0].clone();
    let track = document.project.tracks[1].clone();
    let id = Uuid::new_v4;
    document.project.tracks = (0..20)
        .map(|_| Track {
            id: TrackId(id()),
            clips: (0..100)
                .map(|number| Clip {
                    id: ClipId(id()),
                    start: number * clip.length,
                    ..clip.clone()
                })
                .collect(),
            ..track.clone()
        })
        .collect();
    let graphic = document.graphics.values().next().unwrap().clone();
    for _ in 0..98 {
        let id = GraphicId(id());
        document.graphics.insert(
            id,
            Graphic {
                id,
                ..graphic.clone()
            },
        );
    }
    document
}

#[test]
fn a_step_takes_only_the_memory_of_what_it_changed() {
    let document = large();
    let (whole, _copy) = measure(|| document.clone());
    let (steps, mut history) = measure(|| {
        let mut history = History::new(document.clone());
        for step in 0..200 {
            let track = &document.project.tracks[step % 20];
            let edit = if step % 2 == 0 {
                json!({ "type": "updateTrack", "trackId": track.id, "name": step.to_string() })
            } else {
                json!({
                    "type": "setGraphicValue", "graphicId": TITLE, "settingId": "headline",
                    "value": step.to_string(),
                })
            };
            history.apply(&request(json!([edit]))).unwrap();
        }
        history
    });
    // 200 whole copies would be 200 times as much.
    assert!(
        steps < 20 * whole,
        "{steps} bytes, for a document of {whole}"
    );
    while history.undo() {}
    assert_eq!(**history.present(), document);
}
