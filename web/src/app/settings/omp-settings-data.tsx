import { useCallback, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";

import { ScreenActivityContext } from "../nav/screen-activity";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { RowGroup, RowSkeleton } from "../ui/Row";
import type { DaemonApi } from "../../runtime/rpc-client";

export interface OmpSettingsPageProps {
  api: DaemonApi;
  cwd?: string;
  canManage: boolean;
}

type Load<T> = { state: "loading" } | { state: "ready"; data: T } | { state: "error"; message: string };

/** Keep hidden stack entries from reading the daemon, and discard late replies after navigation. */
export function useOmpSettingsData<T>(read: (signal: AbortSignal) => Promise<T>) {
  const active = useContext(ScreenActivityContext);
  const [load, setLoad] = useState<Load<T>>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => {
    setLoad({ state: "loading" });
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    setLoad({ state: "loading" });
    void read(request.signal).then(
      (data) => { if (!request.signal.aborted) setLoad({ state: "ready", data }); },
      (cause: unknown) => {
        if (!request.signal.aborted) setLoad({ state: "error", message: humanizeDaemonError(cause) });
      },
    );
    return () => request.abort();
  }, [active, read, attempt]);

  return { load, reload };
}

export function OmpSettingsState<T>({ load, reload, loadingLabel, children }: {
  load: Load<T>;
  reload: () => void;
  loadingLabel: string;
  children: (data: T) => ReactNode;
}) {
  switch (load.state) {
    case "ready": return children(load.data);
    case "error":
      return <Notice tone="danger" action={{ label: "Try again", onClick: reload }}>{load.message}</Notice>;
    case "loading":
      return (
        <RowGroup inset aria-label={loadingLabel} aria-busy="true">
          <RowSkeleton subtitle /><RowSkeleton subtitle />
        </RowGroup>
      );
  }
}

export function OmpReadOnly({ subject }: { subject: string }) {
  return <p className="text-meta text-muted-foreground" data-testid="omp-read-only">Only an admin device can change {subject}.</p>;
}

/** One change at a time: omp stores settings for a scope in the same file. */
export function useOmpToggleChange() {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function change(label: string, write: () => Promise<unknown>, reload: () => void) {
    if (pending !== null) return;
    setPending(label);
    setError(null);
    try {
      await write();
      reload();
    } catch (cause) {
      setError(humanizeDaemonError(cause));
    } finally {
      setPending(null);
    }
  }

  return { pending, error, change, clearError: () => setError(null) };
}
