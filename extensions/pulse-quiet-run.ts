/** How a run stands, by omp's own `AgentSession`. */
export type RunOwner = {
  readonly isRunActive?: boolean;
  readonly isStreaming?: boolean;
  readonly isCompacting?: boolean;
  readonly isRetrying?: boolean;
  /** What outside the agent can wake it. */
  readonly wakeSources?: object;
};

const LOOK_EVERY_MS = 5_000;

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
    const run = owner();
    if (!run?.isRunActive) {
      clearInterval(timer);
      return;
    }
    const isQuiet = run.isStreaming === false && !run.isCompacting && !run.isRetrying && run.wakeSources !== undefined;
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
