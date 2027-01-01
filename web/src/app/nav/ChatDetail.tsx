import { useEffect, useLayoutEffect, useRef } from "react";
import type { OmpSessionSummary } from "../../domain/protocol";
import { chatId, track } from "../../platform/telemetry";
import { messageTime } from "../clock-time";
import { Draft } from "../director/DraftCard";
import type { DirectorDraft } from "../director/knowledge";
import { sessionLine } from "../session-line";
import { STATUS_LABEL, type SessionState } from "../session-status";
import { checkpoint, difference, previewLines, type Checkpoint } from "./control-room";
import { inspected } from "./check-ins";

const LABEL = {
  same: "No change", reply: "New reply", step: "New step", update: "New update", ended: "Turn ended",
  stopped: "Stopped early", ask: "Needs you", first: "Latest", stale: "Checking for updates",
};
export function changeLabel(change: keyof typeof LABEL, state: SessionState) {
  return change === "same" && state === "working" ? "Same step" : LABEL[change];
}

/** Keep the comparison point fixed while the open detail follows a live agent. */
export function ChatDetail({ session, state, id, panelId, before, draft, remote }: {
  session: OmpSessionSummary; state: SessionState; id: string; panelId: string; before?: Checkpoint; draft?: DirectorDraft; remote: boolean;
}) {
  const change = difference(session, state, before);
  const detail = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const mark = checkpoint(session, state);
  const line = sessionLine(session, state);
  const at = session.activeAt;
  const question = state === "needs-you" && !session.sessionState?.pendingApproval ? session.pendingAsk?.question : null;
  const step = state === "working" || state === "needs-you" ? question || line?.text || STATUS_LABEL[state] : null;
  const answer = session.snippet?.role === "assistant" && mark.phase !== "stopped" && change !== "stale"
    ? session.snippet.text || session.snippet.gist : null;
  const lines = previewLines(change === "stale" ? null : step, answer || null);
  const showUpdate = !draft || lines.length > 0 || mark.phase === "stopped";
  const warning = change === "stale" ? "Waiting for the latest messages."
    : draft && !remote && draft.outcome?.fate !== "other" && at && at > draft.at ? "New activity since this draft." : undefined;
  useLayoutEffect(() => {
    // Include the title and the controls above the floating drawer toolbar.
    // Only the update itself counts as inspected, not the draft below it.
    panel.current?.closest("[data-slot=chat-entry]")?.scrollIntoView?.({ block: "nearest" });
  }, []);
  useEffect(() => {
    const node = detail.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    // An update below the fold, or behind another page, has not been inspected.
    let visible = false;
    const acknowledge = () => {
      if (!visible || document.hidden) return;
      observer.disconnect();
      document.removeEventListener("visibilitychange", acknowledge);
      if (change !== "stale") inspected(id, mark);
      track("nav.preview", () => ({ target: chatId(session.path), change, state, remote, draft: !!draft }));
    };
    const observer = new IntersectionObserver(([entry]) => { visible = entry.intersectionRatio >= 0.75; acknowledge(); }, { threshold: 0.75 });
    observer.observe(node);
    document.addEventListener("visibilitychange", acknowledge);
    return () => { observer.disconnect(); document.removeEventListener("visibilitychange", acknowledge); };
  }, [id, mark.phase, mark.answer, mark.step, change, draft?.id, showUpdate]);
  return (
    <div id={panelId} ref={panel} data-testid="chat-detail" data-change={change}
      className="pl-10.5 pr-3.5 pb-3 text-ui [overflow-wrap:anywhere]">
      {showUpdate ? (
        <div ref={detail} className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-1 text-meta text-tertiary">
            <span className="font-medium text-primary-text">{changeLabel(change, state)}</span>
            {at && at > 0 ? <time className="tabular-nums" title={new Date(at).toLocaleString()}>{messageTime(at)}</time> : null}
          </div>
          {lines.map((text, index) => (
            <p key={index} className={index === 0 ? "select-text whitespace-pre-wrap leading-relaxed" : "select-text whitespace-pre-wrap text-note text-muted-foreground"}>
              {text}{index === 0 && line?.count ? ` · ${line.count}` : null}
            </p>
          ))}
          {mark.phase === "stopped" ? <p className="text-danger">{session.lastTurnOutcome === "failed" ? "The turn failed." : "The turn was interrupted."}</p> : null}
        </div>
      ) : null}
      {draft ? <Draft key={draft.id} id={draft.id} path={draft.session} text={draft.text}
        title={draft.title} rules={draft.rules ?? []} inline warning={warning} /> : null}
    </div>
  );
}
