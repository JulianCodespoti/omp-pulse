import { useEffect, useState, type JSX } from "react";

export function CallTimer({ startedAt }: { startedAt: number }): JSX.Element {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <span role="timer" aria-live="off" data-testid="call-timer" className="shrink-0 text-meta tabular-nums text-muted-foreground">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}
