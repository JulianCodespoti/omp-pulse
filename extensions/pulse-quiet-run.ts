/** How a run stands, by omp's own `AgentSession`. */
export type RunOwner = {
  readonly isRunActive?: boolean;
  readonly isStreaming?: boolean;
  readonly isCompacting?: boolean;
  readonly isRetrying?: boolean;
  /** What outside the agent can wake it. */
  readonly wakeSources?: object;
  /** Before omp 18.21, async jobs were the only wake source. */
  hasPendingAsyncWork?: () => boolean;
};

const LOOK_EVERY_MS = 5_000;

/** The same pause must look the same on first binding and between loops. */
export function runActivity(run: RunOwner | undefined): "idle" | "running" | "awaiting" {
  if (!run) return "idle";
  // omp 18.10.4 tells extensions only willContinue, even for a background
  // wait. Its session can still tell us whether a job will wake the agent.
  // An explicit false from a newer owner's isRunActive always wins.
  const active = run.isRunActive;
  if (!(active ?? run.hasPendingAsyncWork?.())) return "idle";
  if (run.isStreaming !== false || run.isCompacting || run.isRetrying) return "running";
  return active === undefined || run.wakeSources !== undefined ? "awaiting" : "running";
}

/**
 * Find out that a run has come to wait for background work when omp does not say so.
 *
 * omp announces each loop that stops inside a run once, and what it says then is final. One that
 * it means to go on with itself, with a retry or after a compaction, is announced as going on. If
 * it drops that plan while something runs in the background, the run waits for that, `#pauseLoop`
 * returns early because the loop has been announced, and everyone who listens takes the agent to
 * be at work for as long as the background work goes on. So look after such a loop until the run
 * has moved on, or has been quiet at two looks in a row.
 */
export function watchQuietRun(owner: () => RunOwner | undefined, waits: () => void): () => void {
  let wasQuiet = false;
  const timer = setInterval(() => {
    const activity = runActivity(owner());
    if (activity === "idle") {
      clearInterval(timer);
      return;
    }
    const isQuiet = activity === "awaiting";
    if (wasQuiet && isQuiet) {
      clearInterval(timer);
      waits();
    }
    wasQuiet = isQuiet;
  }, LOOK_EVERY_MS);
  // Never hold the user's omp open.
  timer.unref?.();
  return () => clearInterval(timer);
}
