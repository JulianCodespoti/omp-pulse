/**
 * The rows that follow the reply as it is written. Only these subscribe to the live message: a streamed frame repaints one of
 * them, and nothing else of the screen.
 */
import { memo, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ComponentProps } from "react";
import { useAppearance } from "@/platform/appearance";

import { slotOf, type UiMessage } from "../../domain/messages";
import { isRunMessage } from "../../domain/timeline";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { OmpStore, OmpStoreApi } from "../../runtime/omp-store";
import { AGENT_THREAD } from "../parts/prose";
import type { PendingAsk } from "../parts/run-summary";
import { TurnModel } from "../parts/TurnModel";
import { WorkFold } from "../parts/WorkFold";
import { useStoreValue } from "../store-hooks";
import { ChatMessageRow, SenderLine } from "./TranscriptRows";

/**
 * The message being written while it is still a run step: thinking and calls,
 * no prose yet. Its reasoning streams inside the run's timeline instead of as
 * a second bubble.
 */
function selectLiveRunMessage({ streamingMessage: live }: OmpStore): UiMessage | null {
  return live && live.parts.length > 0 && isRunMessage(live) ? live : null;
}

interface RunHostProps {
  sessionPath: string | null;
  pendingAsk?: PendingAsk;
  onOtherQuestion: () => void;
  onAnswerSent: () => void;
}

/**
 * The live run at the transcript tail. The model's in-progress step joins it
 * here, so thoughts and tool calls stream once, in the timeline. Like
 * TranscriptMessage it subscribes to the live message, so a streamed frame
 * repaints only this run.
 */
export const LiveWorkFold = memo(function LiveWorkFold({
  store,
  stretchKey,
  messages,
  liveMessageId,
  ...host
}: RunHostProps & {
  store: OmpStoreApi;
  stretchKey: string;
  messages: readonly UiMessage[];
  liveMessageId: string | null;
}) {
  const live = useStoreValue(store, selectLiveRunMessage);
  // The answer has begun: the work fold collapses cleanly to its summary row.
  const answering = useStoreValue(store, (s) => !!s.streamingMessage?.text.trim());
  const steps = useMemo(() => live ? [...messages, live] : messages, [messages, live]);
  return (
    <WorkFold
      stretchKey={stretchKey}
      messages={steps}
      live={!answering}
      toolsLive
      latestThought
      // Calls in the message being written are the ones that can be running.
      liveMessageId={live ? live.id : liveMessageId}
      {...host}
    />
  );
});

// A single React host owns a prose slot from its first token through its
// commit. Only that slot subscribes to token publications.
const noUpdates = () => () => { };
export const TranscriptMessage = memo(function TranscriptMessage({
  stream, message: base, timing, ...props
}: ComponentProps<typeof ChatMessageRow> & { stream?: OmpStoreApi; timing?: OmpSessionController["promptTiming"] }) {
  const live = useSyncExternalStore(stream?.subscribe ?? noUpdates, () => stream?.getState().streamingMessage ?? null);
  const message = live ?? base;
  const root = useRef<HTMLDivElement>(null);
  const { id, responseKey, startKey, sourceEntryId } = message;
  const { bindings, sessionPath } = props;
  const bound = useMemo(() => timing && message.role === "assistant" ? { ...bindings, ref: root } : bindings,
    [bindings, timing, message.role]);
  const prose = message.role === "assistant" && !message.errorMessage && !message.refused && message.stopReason !== "error"
    && message.stopReason !== "aborted" && /\S/.test(message.text);
  // The live row may become a saved row without remounting. Keep the observer
  // across token updates, but recheck the identity at that handoff.
  useLayoutEffect(() => {
    if (prose) return timing?.rendered(sessionPath, { id, responseKey, startKey, sourceEntryId }, root.current);
  }, [timing, sessionPath, prose, id, responseKey, startKey, sourceEntryId, stream]);
  return <ChatMessageRow {...props} bindings={bound} message={message} isStreaming={!!stream} />;
});

/** Tool-only steps continue to join their preceding run as they arrive. */
export const StreamingRun = memo(function StreamingRun({ store, opensTurn, previousModel, ...host }: RunHostProps & {
  store: OmpStoreApi;
  opensTurn: boolean;
  previousModel?: string;
}) {
  const step = useStoreValue(store, selectLiveRunMessage);
  const messages = useMemo(() => step ? [step] : [], [step]);
  const bubbles = useAppearance().messageStyle === "bubbles";
  if (!step) return null;
  return (
    <div data-testid="chat-message" className="min-w-0">
      {opensTurn && (bubbles ? <SenderLine model={step.model ?? previousModel} />
        : step.model && previousModel !== undefined && step.model !== previousModel ? <TurnModel model={step.model} /> : null)}
      <div className={bubbles ? AGENT_THREAD : undefined}>
        <WorkFold stretchKey={`run:${slotOf(step)}`} messages={messages} live toolsLive
          latestThought liveMessageId={step.id} {...host} />
      </div>
    </div>
  );
});
