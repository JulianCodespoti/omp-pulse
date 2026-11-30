import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { daemonErrorCause, humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { startVisibleInterval } from "@/runtime/visible-interval";

type ReadState<T> =
  | { kind: "loading" }
  | { kind: "ready"; value: T }
  | { kind: "failed"; error: unknown };

/** Read once, or poll only while mounted and visible. A deliberate refresh supersedes a poll. */
export function useOpsRead<T>(read: (signal: AbortSignal) => Promise<T>, intervalMs?: number) {
  const [state, setState] = useState<ReadState<T>>({ kind: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useRef<(() => void) | null>(null);
  useEffect(() => {
    let pending: AbortController | undefined;
    function load(reason: "initial" | "refresh" | "poll") {
      if (intervalMs !== undefined && document.visibilityState === "hidden") return;
      if (reason === "poll" && pending) return;
      pending?.abort();
      const request = new AbortController();
      pending = request;
      if (reason === "refresh") setRefreshing(true);
      function settle(next: ReadState<T>) {
        if (request.signal.aborted) return;
        pending = undefined;
        setState(next);
        setRefreshing(false);
      }
      void read(request.signal).then(
        (value) => settle({ kind: "ready", value }),
        (error: unknown) => settle({ kind: "failed", error }),
      );
    }
    refresh.current = () => load("refresh");
    load("initial");
    const dispose = intervalMs === undefined ? undefined
      : startVisibleInterval(() => load("poll"), intervalMs, { tickOnShow: true });
    return () => {
      dispose?.();
      pending?.abort();
      refresh.current = null;
    };
  }, [read, intervalMs]);
  return { state, refreshing, refresh: () => refresh.current?.() };
}

export type OpsActionState<Request, Reply> =
  | { kind: "idle" }
  | { kind: "pending"; request: Request }
  | { kind: "done"; request: Request; reply: Reply }
  | { kind: "failed"; request: Request; error: unknown };

/** Serialise actions and ignore replies from panels that are no longer mounted. */
export function useOpsAction<Request, Reply>(execute: (request: Request) => Promise<Reply>, refresh: () => void) {
  const [state, setState] = useState<OpsActionState<Request, Reply>>({ kind: "idle" });
  const active = useRef<symbol | null>(null);
  useLayoutEffect(() => () => { active.current = null; }, []);
  async function run(request: Request) {
    if (active.current) return;
    const operation = Symbol();
    active.current = operation;
    setState({ kind: "pending", request });
    try {
      const reply = await execute(request);
      if (active.current !== operation) return;
      setState({ kind: "done", request, reply });
      refresh();
    } catch (error) {
      if (active.current !== operation) return;
      setState({ kind: "failed", request, error });
    } finally {
      if (active.current === operation) active.current = null;
    }
  }
  return { state, run };
}

/** Preserve omp's diagnostic for operations, but humanise link and device errors. */
export function opsErrorText(error: unknown): string {
  return error instanceof Error && error.name === "Error" && error.message.trim() && !daemonErrorCause(error)
    ? error.message
    : humanizeDaemonError(error);
}
