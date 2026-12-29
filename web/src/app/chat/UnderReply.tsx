import { useMemo, useRef, type ReactNode } from "react";

import { turnChecks } from "@/domain/checks";
import { slotOf } from "@/domain/messages";
import { cn } from "@/lib/utils";
import { readTurnWork } from "@/runtime/turn-work";
import { MadeFiles } from "./MadeFiles";
import type { TurnSummary } from "./TranscriptRows";
import { TurnProof } from "./TurnProof";
import { useAnswer, useNear, useSame } from "./under-reply";

interface UnderReplyProps {
  session: string | null;
  summary: TurnSummary;
  /** The turn is over. Until then its checks still run and its files are still being written. */
  settled: boolean;
  /** There are messages above the ones on this phone. */
  hasEarlier: boolean;
  className?: string;
  onOpen: (path: string) => void;
  /** The reply's footer. */
  children: ReactNode;
}

/**
 * What stands under a finished reply: what its turn checked, the footer, and the files it made. The files come last because
 * they arrive last: room kept for them below everything else reads as the space before the next message.
 */
export function UnderReply({ session, summary, settled, hasEarlier, className, onOpen, children }: UnderReplyProps) {
  const place = useRef<HTMLDivElement>(null);
  const near = useNear(place);
  const seen = useSame(summary.turn);
  const reply = settled ? summary.reply : null;
  const entry = reply?.sourceEntryId;
  // A long turn starts above the messages on this phone. What they lack can be the very check or edit that decides.
  const cut = !summary.whole && hasEarlier;
  const work = useAnswer(session && entry && cut && near ? `${session}\n${entry}` : null, () => readTurnWork(session!, entry!));
  const turn = cut ? work?.turn ?? null : seen;
  const checks = useMemo(() => turn && turnChecks(turn), [turn]);
  const waiting = cut && work === undefined;
  return (
    <div ref={place}>
      {reply && session ? (
        <div className={cn("empty:hidden", className)}>
          <TurnProof key={slotOf(reply)} replyId={entry ?? reply.id} session={session} checks={checks} waiting={waiting} place={place} cutShort={summary.stopped || summary.error} />
        </div>
      ) : null}
      {children}
      {reply && session ? (
        <div className={cn("mt-2 empty:hidden", className)}>
          <MadeFiles key={slotOf(reply)} session={session} reply={reply} turn={turn ?? seen} startedAt={cut ? work?.startedAt : summary.startedAt}
            near={near} waiting={waiting} place={place} onOpen={onOpen} />
        </div>
      ) : null}
    </div>
  );
}
