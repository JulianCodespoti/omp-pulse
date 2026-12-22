import { useEffect, useRef, useState, type JSX } from "react";
import { BellIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { recordNudgeDecline } from "@/platform/notification-nudge";

import { PairColumn, PairHeader } from "./PairSplash";
import { readNotificationAccess, turnOnNotifications } from "./settings/notification-access";
import { humanizeDaemonError } from "./ui/OwnedBySession";
import { ErrorNotice } from "./ui/ErrorNotice";

// A phone whose notification state cannot be read promptly still opens.
const READ_LIMIT_MS = 1500;

/**
 * The last step of pairing. Alerts are what Pulse is for, yet turning them on
 * was a separate trip to Settings that the setup guide listed as its final
 * step, and most phones never made it. Browsers show their prompt only after
 * a tap, so this is one button. A phone that cannot be asked goes straight on.
 */
export function PairedNotifications({ onDone }: { onDone: () => void }): JSX.Element {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const done = useRef(onDone);
  done.current = onDone;
  // A browser whose service worker never starts never answers either, and both
  // buttons waited for it until a reload. Not now works at any time: after a
  // yes it only moves on, and whatever arrives later finds this step over.
  const left = useRef(false);

  useEffect(() => {
    let current = true;
    const settle = (ask: boolean): void => {
      if (!current) return;
      current = false;
      if (ask) setAsking(true);
      else done.current();
    };
    const timer = window.setTimeout(() => settle(false), READ_LIMIT_MS);
    void readNotificationAccess().then((access) => settle(access.available));
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, []);

  if (!asking) {
    return (
      <PairColumn>
        <div role="status" aria-label="Loading">
          <PairHeader />
        </div>
      </PairColumn>
    );
  }

  const leave = (): void => {
    if (left.current) return;
    left.current = true;
    done.current();
  };
  const decline = (): void => {
    if (left.current) return;
    // The in-chat ask shares this record, so a no here is not asked again in
    // the first chat.
    recordNudgeDecline(Date.now());
    leave();
  };
  const accept = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      if (await turnOnNotifications()) leave();
      else decline();
    } catch (cause) {
      setError(humanizeDaemonError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <PairColumn testId="paired-notifications">
      <header className="flex flex-col gap-6 motion-safe:animate-fade-in">
        <PairHeader />
        <div className="flex flex-col gap-2">
          <h1 className="text-large-title font-semibold text-balance">Know when it needs you</h1>
          <p className="text-body text-muted-foreground">
            Your phone is connected. Pulse can notify you when a reply is ready or the agent has a question.
          </p>
        </div>
        {error ? <ErrorNotice message={error} /> : null}
      </header>
      <div className="mt-auto flex flex-col gap-3">
        <Button variant="primary" className="w-full" disabled={busy} onClick={() => void accept()}>
          {busy ? <Spinner data-icon="inline-start" label={null} /> : <BellIcon data-icon="inline-start" />}
          Turn on notifications
        </Button>
        <Button variant="ghost" className="w-full" onClick={busy ? leave : decline}>
          Not now
        </Button>
      </div>
    </PairColumn>
  );
}
