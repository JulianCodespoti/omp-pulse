/** Tells the screen whether the reader is away from the end of the transcript. Draws nothing. */
import { useLayoutEffect } from "react";
import { useTranscriptViewport } from "@/components/ai-elements/transcript-viewport";

export function ReaderAway({ onChange }: { onChange: (away: boolean) => void }) {
  const { following, nearBottom } = useTranscriptViewport();
  const away = !following && !nearBottom;
  useLayoutEffect(() => {
    onChange(away);
  }, [away, onChange]);
  return null;
}
