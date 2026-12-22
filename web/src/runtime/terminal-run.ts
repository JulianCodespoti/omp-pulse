import type { OmpSessionController } from "@/runtime/omp-session-controller";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi } from "@/runtime/rpc-client";
import { offlineQueueNamespaceForCredential } from "./offline-queue";

export const STOPPED_WAITING = "Stopped waiting. The command may still be running; check before running it again.";
const LIVE_LIMIT = 64 * 1024;

export function appendLiveOutput(live: string, text: string): string {
  return (live + text).slice(-LIVE_LIMIT);
}

type Reply = Awaited<ReturnType<DaemonApi["bash"]>>;
type Outcome = { reply: Reply } | { error: unknown };
type Command = { submitted: string; excluded: boolean };
type Run = Command & {
  live: string;
  stopping: boolean;
  unsubscribe?: () => void;
};
type Observer = {
  progress: (run: Run) => void;
  finished: (command: Command, outcome: Outcome) => void;
  clear: () => void;
};

// SessionPager discards inactive tabs. The request, not the view, owns the
// stream and Stop until the final reply. No DOM or command is kept on disk.
const pending = new Map<string, Run>();
const observers = new Map<string, Observer>();
const missed = new Map<string, { command: Command; outcome: Outcome }>();

export function watchCommand(key: string, observer: Observer): () => void {
  observers.set(key, observer);
  const run = pending.get(key);
  if (run) observer.progress(run);
  const result = missed.get(key);
  if (result) {
    missed.delete(key);
    observer.finished(result.command, result.outcome);
  }
  return () => { if (observers.get(key) === observer) observers.delete(key); };
}

export function commandPending(key: string): boolean {
  return pending.has(key);
}

function finish(key: string, run: Run, outcome: Outcome): void {
  // An unpair or a failed cancellation may already have released this slot.
  if (pending.get(key) !== run) return;
  pending.delete(key);
  run.unsubscribe?.();
  const observer = observers.get(key);
  if (observer) {
    observer.finished(run, outcome);
  } else if (!run.excluded) {
    // Keep a bounded answer for a reader who returns after completion. Never
    // cache an excluded command or write recall history on a detached reply.
    const oldest = missed.keys().next().value;
    if (missed.size >= 4 && oldest !== undefined) missed.delete(oldest);
    if ("reply" in outcome && outcome.reply.result?.output?.length > LIVE_LIMIT) {
      const { result } = outcome.reply;
      outcome = { reply: { ...outcome.reply, result: { ...result, output: result.output.slice(-LIVE_LIMIT), truncated: true } } };
    }
    missed.set(key, { command: { submitted: run.submitted, excluded: false }, outcome });
  }
}

export async function startCommand(key: string, sessionPath: string, command: Command, subscribe?: OmpSessionController["onBashOutput"]): Promise<void> {
  const credential = readPairingToken();
  if (pending.has(key) || key !== `${offlineQueueNamespaceForCredential(credential ?? "")}:${sessionPath}`) return;
  const runId = `bash-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const run: Run = { ...command, live: "", stopping: false };
  pending.set(key, run);
  observers.get(key)?.progress(run);
  let reply: Reply;
  try {
    run.unsubscribe = subscribe?.((id, text) => {
      if (id !== runId || pending.get(key) !== run) return;
      run.live = appendLiveOutput(run.live, text);
      observers.get(key)?.progress(run);
    });
    reply = await new DaemonApi(credential).bash(sessionPath, command.submitted.trim(),
      command.excluded ? { excludeFromContext: true, runId } : { runId });
  } catch (error) {
    finish(key, run, { error: (error as Error)?.name === "AbortError" ? STOPPED_WAITING : error });
    return;
  }
  finish(key, run, { reply });
}

export async function stopCommand(key: string, sessionPath: string): Promise<void> {
  const run = pending.get(key);
  const credential = readPairingToken();
  if (!run || run.stopping || key !== `${offlineQueueNamespaceForCredential(credential ?? "")}:${sessionPath}`) return;
  run.stopping = true;
  observers.get(key)?.progress(run);
  try {
    // The run's own reply, not the abort acknowledgement, confirms cancellation.
    await new DaemonApi(credential).abortBash(sessionPath);
  } catch {
    finish(key, run, { error: STOPPED_WAITING });
  }
}

if (typeof window !== "undefined") window.addEventListener("app:drafts-cleared", event => {
  const prefix = `${(event as CustomEvent<string>).detail}:`;
  for (const [key, run] of pending) if (key.startsWith(prefix)) {
    pending.delete(key);
    run.unsubscribe?.();
  }
  for (const key of missed.keys()) if (key.startsWith(prefix)) missed.delete(key);
  for (const [key, observer] of observers) if (key.startsWith(prefix)) observer.clear();
});
