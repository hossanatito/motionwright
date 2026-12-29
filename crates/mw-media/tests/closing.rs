//! What an import leaves when the app closes in the middle of it. Closing holds for the whole
//! process, so there is only this one test here.

mod common;

use std::time::Duration;

use common::{Film, ffmpeg, in_time, tools};
use mw_media::{Step, import};
use tokio::sync::Notify;

#[tokio::test]
async fn an_app_that_closes_during_an_import_leaves_no_half_file() {
    let (place, film) = Film::new();
    let file = place.path().join("long.avi");
    ffmpeg(
        "-f lavfi -i testsrc2=s=1280x720:r=24:d=20 -c:v mpeg4 -q:v 8",
        &file,
    );
    let is_encoding = std::sync::Arc::new(Notify::new());
    let begun = is_encoding.clone();
    let steps = move |step| {
        if matches!(step, Step::Preparing(share) if share > 0.0) {
            begun.notify_one();
        }
    };
    let tools = tools();
    let importing = import(&film, &tools, &file, steps);
    let closing = async {
        is_encoding.notified().await;
        mw_runtime::end_all(async {}, Duration::from_secs(20)).await;
    };
    let (imported, ()) = in_time(async { tokio::join!(importing, closing) }).await;
    // It was the user, so nothing has failed.
    assert!(imported.unwrap_err().is_cancelled());
    assert_eq!((film.media(), film.cache()), (vec![], vec![]));
}
