import { useEffect, useRef, type JSX } from "react";
import { prefersReducedMotion } from "@/platform/appearance";
import { voiceCall, type CallSnapshot } from "../../runtime/voice-call";
import { useDirector } from "../director/DirectorScope";
import { DotOrb } from "../director/DotOrb";

/** Director's orb, swelling with whichever voice is louder. */
export function CallOrb({ call, small = false }: { call: CallSnapshot; small?: boolean }): JSX.Element {
  const accent = useDirector()?.accent;
  const ref = useRef<HTMLSpanElement | null>(null);
  const live = call.status === "live";
  useEffect(() => {
    const node = ref.current;
    if (!node || !live || prefersReducedMotion()) return;
    let shown = 0;
    let frame = requestAnimationFrame(function draw() {
      // sqrt lifts speech, whose raw levels are small, into a visible range.
      const target = Math.min(1, Math.sqrt(Math.max(voiceCall.level.input, voiceCall.level.output)) * 1.8);
      // Rise at once, fall slowly: a voice, not a flicker.
      shown = target > shown ? shown + (target - shown) * 0.5 : shown * 0.92;
      node.style.transform = `scale(${(1 + shown * 0.3).toFixed(3)})`;
      frame = requestAnimationFrame(draw);
    });
    return () => {
      cancelAnimationFrame(frame);
      node.style.transform = "";
    };
  }, [live]);
  return (
    <span ref={ref} className="inline-flex shrink-0" data-testid="call-orb">
      <DotOrb size={small ? "sm" : "lg"} accent={accent} working={!live || call.activity === "working"} />
    </span>
  );
}
