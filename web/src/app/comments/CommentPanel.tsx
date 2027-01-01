import { ArrowUpIcon, MessageSquarePlusIcon } from "lucide-react";
import { useState, type ReactNode, type RefObject } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { haptic } from "@/platform/haptic";
import { Notice } from "../ui/Notice";
import { StageAction, StageBar } from "../ui/Stage";
import { CommentEditor } from "./CommentEditor";
import type { CommentHost } from "./comment-host";

/** The place being written about: `number` and `note` once its comment is in the draft. */
export interface CommentTarget {
  number?: number;
  note?: string;
}

/**
 * What stands under a thing while it is commented on. A bar says what to do, or
 * how many comments there are, and sends them; the words of the place that was
 * tapped rise over it as a sheet. The same under a picture, a running page and
 * a model.
 */
export function CommentPanel({ host, target, busy, count, hint, about, onSave, onTarget, onDone, onSent }: {
  host: CommentHost;
  target: CommentTarget | null;
  /** Set while words are being kept or sent. Another place chosen meanwhile would be lost when that is done. */
  busy: RefObject<boolean>;
  /** Comments already made on this. */
  count: number;
  /** What to do, while there is none; null until it can be done. */
  hint: string | null;
  /** What was tapped, over its words. */
  about?: ReactNode;
  /** Puts the words with the place; resolves to a problem, which stays here with them, or null. */
  onSave: (note: string) => Promise<string | null>;
  /** The place is done with. */
  onTarget: (target: null) => void;
  onDone: () => void;
  /** The comments are on their way to the chat. */
  onSent: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const during = async (work: () => Promise<string | null>) => {
    busy.current = true;
    try { return await work(); } finally { busy.current = false; }
  };
  const send = async () => {
    setSending(true);
    setProblem(null);
    const refused = await during(host.send);
    setSending(false);
    setProblem(refused);
    if (!refused) onSent();
    return refused;
  };
  if (!target) return (
    <div data-testid="comment-panel" className="shrink-0 bg-black">
      {problem ? <Notice tone="warning" testId="comment-send-problem" className="mx-4 my-2">{problem}</Notice> : null}
      <StageBar edge="bottom" className="gap-1 pl-4">
        <p className="min-w-0 flex-1 truncate text-ui text-white/70" aria-live="polite" data-testid="comment-hint">
          {count ? `${count} ${count === 1 ? "comment" : "comments"}` : hint ?? <Spinner size={16} label="Getting ready" />}
        </p>
        {count ? (
          <Button type="button" variant="primary" size="icon" aria-label="Send to chat" data-testid="comment-send" disabled={sending} aria-busy={sending} onClick={() => void send()}>
            {sending ? <Spinner size={20} label={null} /> : <ArrowUpIcon aria-hidden strokeWidth={2.25} />}
          </Button>
        ) : null}
        <StageAction on Icon={MessageSquarePlusIcon} label="Stop commenting" data-testid="comment-done" disabled={sending} onClick={onDone} />
      </StageBar>
    </div>
  );
  return (
    <div
      data-testid="comment-panel"
      // Drawn as a sheet, so its field stands one step above it as in one.
      className="shrink-0 rounded-t-[24px] bg-surface-1 px-4 pt-3 text-foreground [--card:var(--surface-2)] pb-[calc(max(env(safe-area-inset-bottom),var(--kb,0px))+0.75rem)]"
    >
      {about}
      <CommentEditor
        key={target.number ?? "new"}
        note={target.note}
        onCancel={() => onTarget(null)}
        onRemove={target.number === undefined ? undefined : () => { host.remove(target.number!); onTarget(null); }}
        onSave={async (note) => {
          const refused = await during(() => onSave(note));
          if (!refused) { haptic("success"); onTarget(null); }
          return refused;
        }}
        onSend={async (note) => {
          const refused = await during(() => onSave(note));
          if (refused) return refused;
          onTarget(null);
          return send();
        }}
      />
    </div>
  );
}
