import { CheckIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { JSX } from "react";

import { cn } from "@/lib/utils";

import { readPairingToken } from "../../platform/browser-storage";
import type { CompactionChoice } from "../../domain/composer-route";
import { DaemonApi } from "../../runtime/rpc-client";
import { startVisibleInterval } from "../../runtime/visible-interval";
import { parsePassiveSessionModel, selectContextPercent, type OmpStore, type OmpStoreApi } from "../../runtime/omp-store";
import { compactionPending, getCompactionOperation, useFreshCompactionState, type CompactOutcome, type CompactPhase } from "../../runtime/compaction";
export type { CompactPhase } from "../../runtime/compaction";
import { useStoreValue } from "../store-hooks";
import { ShimmerText } from "../parts/ShimmerText";
import { contextFill } from "../ui/ContextMeter";

// The header already shows usage and opens Compact at any fill. A second
// prompt at 40% occupied the input area for most of a long conversation.
const OFFER_AT = 80;
/** How long the result stays before the row folds away. */
const RESULT_MS = 4_000;

// Per app run, by session. A dismissed offer returns only once the window has
// filled another ten points; offering again at the same fill was nagging.
const dismissedBand = new Map<string, number>();
// A compaction that ended without a live reading leaves the newest reply's
// prompt size as the only figure, and that predates the summary: it would
// re-offer at the old fill until the next reply replaced it.
const staleReply = new Map<string, string>();

function newestReplyId(state: OmpStore): string | null {
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const message = state.messages[i];
    if (message?.role === "assistant") return message.id;
  }
  return null;
}

/** All entry points share a credential/session-owned mutation and outcome.
 * The view may disappear; an uncertain operation remains read-only on reopen. */
export function useCompaction(store: OmpStoreApi, sessionPath: string | null) {
  const token = readPairingToken() ?? "";
  const operation = useMemo(() => getCompactionOperation(token, sessionPath ?? ""), [token, sessionPath]);
  const snapshot = useSyncExternalStore(operation.subscribe, operation.getSnapshot);
  const auto = useStoreValue(store, (state) => state.compacting !== null);
  const [autoPhase, setAutoPhase] = useState<CompactPhase | null>(null);
  const [hidden, setHidden] = useState<CompactPhase | null>(null);
  const scope = useMemo(() => ({ path: sessionPath, token }), [sessionPath, token]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const autoStart = useRef<{ scope: typeof scope; before: number | null } | null>(null);

  const observed = useFreshCompactionState(operation, snapshot);
  useEffect(() => {
    if (!sessionPath || !observed || store.getState().sessionPath !== sessionPath || (readPairingToken() ?? "") !== token) return;
    const current = store.getState();
    current.setSessionModel(
      parsePassiveSessionModel(observed, current.sessionModel, current.sessionModelProvenance),
      observed.source === "file" ? "file" : "live",
    );
  }, [observed, sessionPath, token, store]);

  useEffect(() => { setAutoPhase(null); }, [scope]);
  useEffect(() => {
    if (compactionPending(snapshot.phase)) setAutoPhase(null);
  }, [snapshot.phase]);

  const run = useCallback((choice?: CompactionChoice, journal?: { keys: ReadonlySet<string>; clockShift: number }) => {
    const current = store.getState();
    if (!sessionPath || current.sessionPath !== sessionPath || currentScope.current !== scope) {
      return Promise.resolve<CompactOutcome>({ kind: "failed", path: sessionPath ?? "", error: new Error("The session changed before compaction started.") });
    }
    setAutoPhase(null);
    return operation.run(selectContextPercent(current) ?? null, choice, undefined, journal);
  }, [operation, sessionPath, scope, store]);

  // Automatic compaction has its own authoritative start/end events. Keep
  // its passive refresh fenced to the actual visit, including A → B → A.
  useEffect(() => {
    if (!sessionPath) return;
    if (auto) {
      operation.observe({ isCompacting: true });
      const before = selectContextPercent(store.getState()) ?? null;
      autoStart.current = { scope, before };
      setAutoPhase({ kind: "running", path: sessionPath, startedAt: Date.now(), before });
      return;
    }
    const started = autoStart.current;
    autoStart.current = null;
    if (!started || started.scope !== scope) return;
    operation.observe({ isCompacting: false });
    let cancelled = false;
    void (async () => {
      let after: number | null = null;
      const ownsView = () => !cancelled && currentScope.current === scope &&
        store.getState().sessionPath === sessionPath && (readPairingToken() ?? "") === token;
      try {
        const state = await new DaemonApi(token).getState(sessionPath, { peek: true });
        if (!ownsView()) return;
        const current = store.getState();
        const parsed = parsePassiveSessionModel(state, current.sessionModel, current.sessionModelProvenance);
        after = parsed.ctxPercent ?? null;
        current.setSessionModel(parsed, state.source === "file" ? "file" : "live");
      } catch { /* The end event already acknowledged completion. */ }
      if (ownsView()) setAutoPhase({ kind: "done", path: sessionPath, before: started.before, after });
    })();
    return () => { cancelled = true; };
  }, [auto, scope, sessionPath, token, store, operation]);

  const phase = autoPhase?.path === sessionPath && !compactionPending(snapshot.phase) ? autoPhase : snapshot.phase;
  useEffect(() => {
    if (!phase || compactionPending(phase)) return;
    if (phase.kind === "done" && sessionPath) {
      if (phase.after === null) {
        const id = newestReplyId(store.getState());
        if (id) staleReply.set(sessionPath, id);
      } else staleReply.delete(sessionPath);
    }
    const id = window.setTimeout(() => setHidden(phase), RESULT_MS);
    return () => window.clearTimeout(id);
  }, [phase, sessionPath, store]);
  return { phase: phase === hidden ? null : phase, run, observeJournal: operation.observeJournal, dismissOutcome: () => setHidden(phase) };
}

/** Whether the open session should be offered a compaction right now. */
export function useCompactOffer(store: OmpStoreApi, sessionPath: string | null, busy: boolean): { percent: number; dismiss: () => void } | null {
  const percent = useStoreValue(store, selectContextPercent);
  const reply = useStoreValue(store, newestReplyId);
  const [, rerender] = useState(0);
  if (!sessionPath || busy || percent === undefined || percent < OFFER_AT) return null;
  const stale = staleReply.get(sessionPath);
  if (stale !== undefined) {
    if (stale === reply) return null;
    staleReply.delete(sessionPath);
  }
  const band = Math.floor(percent / 10);
  if ((dismissedBand.get(sessionPath) ?? -1) >= band) return null;
  return {
    percent,
    dismiss: () => {
      dismissedBand.set(sessionPath, band);
      rerender((n) => n + 1);
    },
  };
}

function seconds(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** A 28px track whose fill eases to its new width, so the drop after a compaction is seen, not just read. */
function Gauge({ percent }: { percent: number }): JSX.Element {
  const { fill } = contextFill(percent);
  return (
    <span aria-hidden className="h-1 w-7 shrink-0 overflow-hidden rounded-full bg-surface-3">
      <span className={cn("block h-full w-full origin-left rounded-full transition-[scale] duration-700 ease-[var(--ease-position)]", fill)} style={{ scale: String(Math.min(100, percent) / 100) }} />
    </span>
  );
}

/**
 * Three lines folding into one: the summary taking the history's place.
 * Reduced motion keeps the lines still; the ring and the words still say it.
 */
function Condense(): JSX.Element {
  return (
    // Ragged widths read as lines of text; equal ones read as a menu icon.
    <span aria-hidden className="flex w-4 shrink-0 flex-col items-start gap-[3px]">
      {["w-4", "w-3", "w-2.5"].map((width, i) => (
        <span
          key={width}
          className={cn("h-[2px] origin-left rounded-full bg-primary-text motion-safe:animate-[condense_1.4s_var(--ease-smooth)_infinite]", width)}
          style={{ animationDelay: `${i * 140}ms` }}
        />
      ))}
    </span>
  );
}

/** A late reminder, progress during compaction and the result share one line. */
export function CompactPill({
  phase,
  offer,
  onCompact,
  onDismissOutcome,
}: {
  phase: CompactPhase | null;
  offer: { percent: number; dismiss: () => void } | null;
  onCompact: () => void;
  onDismissOutcome?: () => void;
}): JSX.Element | null {
  const [now, setNow] = useState(() => Date.now());
  const running = compactionPending(phase);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    return startVisibleInterval(() => setNow(Date.now()), 1000, { tickOnShow: true });
  }, [running]);

  const shell = "flex min-h-11 w-full min-w-0 items-center gap-2 text-meta tabular-nums";
  let body: JSX.Element | null = null;
  if (phase?.kind === "running" || phase?.kind === "uncertain") {
    body = (
      <div role="status" aria-live="polite" className={cn(shell, "px-1")} data-testid="compact-pill" data-state="compacting">
        <Condense />
        <ShimmerText className="font-medium text-foreground">{phase.kind === "uncertain" ? "Checking compaction" : "Compacting context"}</ShimmerText>
        {/* `now` is stale until the first tick; a fresh start must read 0s. */}
        <span className="text-muted-foreground">{seconds(Math.max(now, Date.now()) - phase.startedAt)}</span>
      </div>
    );
  } else if (phase?.kind === "done") {
    const { before, after } = phase;
    body = (
      <div role="status" aria-live="polite" className={cn(shell, "px-1")} data-testid="compact-pill" data-state="done">
        <CheckIcon aria-hidden className="size-4 shrink-0 text-success" />
        {after !== null ? <Gauge percent={after} /> : null}
        <span className="font-medium text-foreground">{phase.shake ? "Context trimmed" : "Compacted"}</span>
        {before !== null && after !== null ? (
          <span className="text-muted-foreground">
            {Math.round(before)}% → <span className="text-foreground">{Math.round(after)}%</span>
          </span>
        ) : null}
      </div>
    );
  } else if (phase?.kind === "refused" || phase?.kind === "failed") {
    body = (
      <div
        role="status"
        aria-live={phase.kind === "refused" ? "polite" : undefined}
        className={cn(shell, "pl-1 text-muted-foreground")}
        data-testid="compact-pill"
        data-state={phase.kind}
      >
        <span className="min-w-0 truncate">{phase.kind === "refused" ? phase.text : "Couldn’t compact context"}</span>
        {onDismissOutcome ? (
          <button
            type="button"
            onClick={onDismissOutcome}
            className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none active:bg-surface-1 focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Dismiss"
            data-testid="compact-pill-dismiss"
          >
            <XIcon aria-hidden className="size-4" />
          </button>
        ) : null}
      </div>
    );
  } else if (offer) {
    const { tone } = contextFill(offer.percent);
    body = (
      <div className={shell} data-testid="compact-pill" data-state="offer">
        <button
          type="button"
          onClick={onCompact}
          className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-1 rounded-lg px-1 outline-none active:bg-surface-1 focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={`Context ${Math.round(offer.percent)}% full. Choose compaction`}
          data-testid="compact-pill-run"
        >
          <span className={tone}>Context {Math.round(offer.percent)}% full</span>
          <span className="font-medium text-primary-text">Compact</span>
        </button>
        <button
          type="button"
          onClick={offer.dismiss}
          className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none active:bg-surface-1 focus-visible:ring-2 focus-visible:ring-ring"
          aria-label="Not now"
          data-testid="compact-pill-dismiss"
        >
          <XIcon aria-hidden className="size-4" />
        </button>
      </div>
    );
  }
  return body;
}
