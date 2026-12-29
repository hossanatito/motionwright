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

const UNREACHABLE =
  "The window could not reach the rest of MotionWright. " +
  "If this keeps happening, close MotionWright and open it again.";

/** The app's status, kept up to date by the events the app sends. */
function useAppStatus() {
  const [appVersion, setAppVersion] = useState("");
  const [helper, setHelper] = useState<HelperStatus>({ state: "starting" });
  const eventCount = useRef(0);
  const listening = useRef<Promise<() => void>>(undefined);

  /** Listens to the app's events, unless that is already done. */
  const listen = useCallback(() => {
    if (listening.current) return listening.current;
    const attempt = events.helperStatusChanged.listen(({ payload }) => {
      eventCount.current += 1;
      setHelper(payload);
    });
    listening.current = attempt;
    // If it was refused, the next call tries again.
    attempt.catch(() => {
      if (listening.current === attempt) listening.current = undefined;
    });
    return attempt;
  }, []);

  /** Asks the app something that it answers with its status. */
  const ask = useCallback(
    async (question: () => Promise<AppStatus>) => {
      const countBefore = eventCount.current;
      // An answer can arrive after an event that is newer than it. The event wins.
      const update = (helper: HelperStatus) => {
        if (eventCount.current === countBefore) setHelper(helper);
      };
      try {
        // Ask only once listening, so that no change is missed in between.
        await listen();
        const status = await question();
        setAppVersion(status.appVersion);
        update(status.helper);
      } catch (error) {
        console.error(error);
        update({ state: "failed", reason: UNREACHABLE });
      }
    },
    [listen],
  );

  useEffect(() => {
    void ask(commands.appStatus);
    return () => {
      const stopping = listening.current;
      listening.current = undefined;
      // If listening was refused, there is nothing to stop.
      stopping?.then(
        (stop) => stop(),
        () => {},
      );
    };
  }, [ask]);

  const retry = useCallback(() => void ask(commands.retryHelper), [ask]);
  return { appVersion, helper, retry };
}
