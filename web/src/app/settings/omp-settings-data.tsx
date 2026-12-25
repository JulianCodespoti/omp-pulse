import { useCallback, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import type { OmpRole } from "../../runtime/omp-admin";
import { peekResource, resourceKeys, useCachedResource, type ResourceFetcher } from "../../runtime/resource-cache";
import { ScreenActivityContext } from "../nav/screen-activity";
import { shortModel } from "../session-format";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { RowGroup, RowSkeleton } from "../ui/Row";
import type { DaemonApi } from "../../runtime/rpc-client";

export interface OmpSettingsPageProps {
  api: DaemonApi;
  cwd?: string;
  canManage: boolean;
}

/** A model setting in words: a role ("@smol") by the model it stands for, else by the role's name. */
export function selectorName(selector: string): string {
  let model: string | undefined = selector;
  if (selector.startsWith("@")) {
    const roles = peekResource<{ roles: OmpRole[] }>(readPairingToken(), resourceKeys.ompAgents())?.data.roles;
    const role = roles?.find((item) => `@${item.role}` === selector);
    model = role?.model;
    if (!model) return role?.label ?? selector.charAt(1).toUpperCase() + selector.slice(2);
  }
  // The first of a list is the one in use, and an effort after it is not its name.
  return shortModel(model.split(",")[0]!.replace(/:(?:off|auto|minimal|low|medium|high|xhigh|max)$/, ""));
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

/**
 * SWR-backed variant of `useOmpSettingsData`: paints synchronously from L1
 * cache on frame 0 (never flashing skeletons on revisit or after toggles) and
 * silently revalidates with ETag `304 Not Modified` in the background.
 */
export function useCachedOmpSettingsData<T>(
  resourceKey: string,
  fetcher: ResourceFetcher<T>,
  options: { persist?: boolean; enabled?: boolean } = {},
) {
  const token = readPairingToken();
  const { data, error, reload } = useCachedResource<T>(token, resourceKey, fetcher, {
    persist: options.persist ?? true,
    enabled: options.enabled ?? true,
    staleMs: 0,
  });
  const load: Load<T> =
    data !== undefined
      ? { state: "ready", data }
      : error !== undefined
        ? { state: "error", message: humanizeDaemonError(error) }
        : { state: "loading" };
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
      return <Notice tone="danger" action={{ label: "Retry", onClick: reload }}>{load.message}</Notice>;
    case "loading":
      return (
        <RowGroup aria-label={loadingLabel} aria-busy="true">
          <RowSkeleton leading /><RowSkeleton leading />
        </RowGroup>
      );
  }
}

export function OmpReadOnly({ subject }: { subject: string }) {
  return <p className="px-4 text-note text-tertiary" data-testid="omp-read-only">Only an admin device can change {subject}.</p>;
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
