/**
 * Live work folds open immediately (no preview delay). Kept as a tiny async
 * tick helper for tests that step through live transcript rendering.
 */
export const pastPreviewDelay = (act) => act(async () => {
  await Promise.resolve();
});
