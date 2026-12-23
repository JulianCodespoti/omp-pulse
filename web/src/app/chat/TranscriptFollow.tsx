/** Parts of the transcript's viewport that draw nothing: whether it follows a reply, and whether the reader has left its end. */
import { useEffect, useLayoutEffect } from "react";
import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";
import { useAppearance } from "@/platform/appearance";

import type { OmpStoreApi } from "../../runtime/omp-store";
import { useStoreValue } from "../store-hooks";

/**
 * Appearance → Auto-scroll "Stay put": when a reply starts streaming, release
 * the stick-to-bottom lock so the reply grows below the view. Scrolling back
 * to the bottom re-locks it, as the library does for any reader.
 */
export function StreamFollow({ store }: { store: OmpStoreApi }) {
  const { release } = useTranscriptViewport();
  const stay = useAppearance().autoScroll === "stay";
  const streaming = useStoreValue(store, (s) => s.streamingMessage !== null);
  useEffect(() => {
    if (stay && streaming) release();
  }, [stay, streaming, release]);
  return null;
}

/** Tells the screen whether the reader is away from the end. */
export function ReaderAway({ onChange }: { onChange: (away: boolean) => void }) {
  const { following, nearBottom } = useTranscriptViewport();
  const away = !following && !nearBottom;
  useLayoutEffect(() => {
    onChange(away);
  }, [away, onChange]);
  return null;
}
