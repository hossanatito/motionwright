import { useCallback, useEffect, useRef, useState } from "react";
import { type AppStatus, commands, events, type HelperStatus } from "./generated/bindings.ts";

export function App() {
  const { appVersion, helper, retry } = useAppStatus();
  return (
    <main>
      <h1>MotionWright</h1>
      <HelperMessage helper={helper} onRetry={retry} />
      {appVersion && <footer>Version {appVersion}</footer>}
    </main>
  );
}

function HelperMessage({ helper, onRetry }: { helper: HelperStatus; onRetry: () => void }) {
  switch (helper.state) {
    case "starting":
      return <p role="status">Getting MotionWright ready…</p>;
    case "ready":
      return <p role="status">MotionWright is ready</p>;
    case "failed":
      return (
        <div role="alert">
          <p>MotionWright couldn't start its video engine</p>
          <p className="reason">{helper.reason}</p>
          <button type="button" onClick={onRetry}>
            Try again
          </button>
        </div>
      );
  }
}

/** The app's status, kept up to date by the events the app sends. */
function useAppStatus() {
  const [appVersion, setAppVersion] = useState("");
  const [helper, setHelper] = useState<HelperStatus>({ state: "starting" });
  const eventCount = useRef(0);

  // An answer can arrive after an event that is newer than it. The event wins.
  const ask = useCallback(async (question: () => Promise<AppStatus>) => {
    const countBefore = eventCount.current;
    const status = await question();
    setAppVersion(status.appVersion);
    if (eventCount.current === countBefore) setHelper(status.helper);
  }, []);

  useEffect(() => {
    const listening = events.helperStatusChanged.listen(({ payload }) => {
      eventCount.current += 1;
      setHelper(payload);
    });
    // Ask only once listening, so that no change is missed in between.
    void listening.then(() => ask(commands.appStatus));
    return () => void listening.then((stop) => stop());
  }, [ask]);

  const retry = useCallback(() => void ask(commands.retryHelper), [ask]);
  return { appVersion, helper, retry };
}
