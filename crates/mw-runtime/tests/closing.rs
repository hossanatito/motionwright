//! What happens to MotionWright's programs when the app closes. Closing is for good and holds for
//! the whole process, so there is only this one test here.

use std::ffi::OsString;
use std::path::Path;
use std::time::Duration;

use mw_runtime::{Helper, HelperConfig, HelperError, ToolError, end_all, run_tool};
use tokio::net::TcpListener;
use tokio::time::timeout;
use tokio_util::sync::CancellationToken;

const PATIENCE: Duration = Duration::from_secs(20);

#[tokio::test]
async fn closing_ends_what_runs_and_lets_nothing_start() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let text = format!(
        r#"require("node:net").connect({port}, "127.0.0.1")
             .on("error", () => {{}}).on("close", () => process.exit());
           setInterval(() => {{}}, 1000);"#
    );
    let args: [OsString; 2] = ["-e".into(), text.into()];
    let run = || run_tool(Path::new("node"), &args, CancellationToken::new(), |_| {});
    let close = async {
        let running = listener.accept().await.unwrap();
        end_all(async {}, PATIENCE).await;
        running
    };
    let (ended, _running) = timeout(PATIENCE, async { tokio::join!(run(), close) })
        .await
        .expect("the tool still runs");
    // The user closed the app, so nothing has failed.
    assert!(matches!(ended, Err(ToolError::Cancelled)), "{ended:?}");

    let refused = run().await;
    assert!(matches!(refused, Err(ToolError::Cancelled)), "{refused:?}");
    let helper = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/good.mjs");
    let refused = Helper::start(HelperConfig::new("node".into(), helper)).await;
    let refused = refused.map(|_| ()).unwrap_err();
    assert!(
        matches!(refused, HelperError::CannotStart(_)),
        "{refused:?}"
    );
}
