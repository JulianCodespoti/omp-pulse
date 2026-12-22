import { isRecoveredResponse, recoveredRowId } from "./response-item-provenance";
import { mergeToolParts, type UiMessage } from "./messages";
import { getRawAssistantText } from "./message-provenance";

// useSyncExternalStore selectors must return the same object for the same
// snapshots. Both keys are weak: old stream/history snapshots can be collected.
const projections = new WeakMap<UiMessage, WeakMap<readonly UiMessage[], UiMessage>>();

// The row window is immutable. A lookup must also be cheap when history has
// *not* caught up: that's the common case on every single token.
interface WindowIndex {
  ids: Map<string, UiMessage>;
  responses: Map<string, UiMessage>;
}
const windows = new WeakMap<readonly UiMessage[], WindowIndex>();

/** Only stable IDs, exact response keys or a witnessed producer alias can share a row. */
export function streamingOwner(messages: readonly UiMessage[], live: UiMessage): UiMessage | undefined {
  let index = windows.get(messages);
  if (!index) {
    index = { ids: new Map(), responses: new Map() };
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      index.ids.set(message.id, message);
      if (message.responseKey) index.responses.set(message.responseKey, message);
    }
    windows.set(messages, index);
  }
  const recovered = recoveredRowId(live);
  const candidate = recovered && index.ids.get(recovered);
  if (candidate && isRecoveredResponse(candidate, live)) return candidate;
  const byKey = live.responseKey ? index.responses.get(live.responseKey) : undefined;
  if (byKey) return byKey;
  return live.id && !/^entry:\d+$/.test(live.id) ? index.ids.get(live.id) : undefined;
}

/** Repaired fences have different offsets from provider text. Compare in
 * raw coordinates only with proof on both sides, otherwise use display. */
export function responseTextPair(saved: UiMessage, live: UiMessage): [string, string] {
  const history = getRawAssistantText(saved);
  const current = getRawAssistantText(live);
  return history !== null && current !== null ? [history, current] : [saved.text, live.text];
}

/** Render one revision in the durable slot. Progress and call state belong
 * to the existing call even when the file predates the latest tool update. */
export function projectReply(saved: UiMessage, live: UiMessage): UiMessage {
  const [history, current] = responseTextPair(saved, live);
  if (isRecoveredResponse(saved, live) || (history !== current && history.startsWith(current))) {
    return mergeToolParts(saved, live);
  }
  return mergeToolParts(live, saved);
}

/** History may deliver the same response before its stream-end event. */
export function visibleStreamingMessage(
  messages: readonly UiMessage[],
  streaming: UiMessage | null,
): UiMessage | null {
  if (!streaming) return null;
  const cached = projections.get(streaming)?.get(messages);
  if (cached) return cached;
  const persisted = streamingOwner(messages, streaming);
  if (!persisted) return streaming;
  if (!isRecoveredResponse(persisted, streaming)) {
    const [historySource, liveSource] = responseTextPair(persisted, streaming);
    if (!historySource.startsWith(liveSource)) return streaming;
  }

  const covered = new Set(persisted.parts.filter((part) => part.kind !== "text").map((part) => JSON.stringify(part)));
  const parts = streaming.parts.filter((part) => part.kind !== "text" && !covered.has(JSON.stringify(part)));
  const freshError = (!!streaming.errorMessage && streaming.errorMessage !== persisted.errorMessage)
    || (streaming.stopReason === "error" && persisted.stopReason !== "error");
  if (parts.length === 0 && !freshError) return null;

  // Fresh tool/thinking/image/error details do not make the already-rendered
  // prose new again. Project only those details; do not alter transport state.
  let byHistory = projections.get(streaming);
  const visible = {
    ...streaming,
    text: "",
    parts,
    errorMessage: freshError ? streaming.errorMessage : undefined,
    stopReason: freshError ? streaming.stopReason : undefined,
  };
  if (!byHistory) { byHistory = new WeakMap(); projections.set(streaming, byHistory); }
  byHistory.set(messages, visible);
  return visible;
}
