// What goes out while a run is on: frames, text deltas, and the end of a run that no daemon was linked to hear.
import {
  type BridgeState,
  type LinkSocket,
  MAX_METADATA_BYTES,
  MAX_QUEUE_RESPONSE_BYTES,
} from "./pulse-control-types.ts";
import { isRecord } from "./pulse-control-request.ts";

/**
 * Bytes queued on the socket before a daemon that stopped reading is dropped.
 * The link redials and the phone resyncs from the session file, so dropping
 * is safe; buffering without bound inside the user's omp is not. Sized for
 * one queue recovery reply.
 */
const MAX_BUFFERED_BYTES = MAX_QUEUE_RESPONSE_BYTES;
/**
 * How long the end of a run stays news. A daemon that was restarted is back in
 * seconds; one that somebody starts hours later must not ring once for every
 * omp that is open.
 */
const UNHEARD_END_MS = 10 * 60 * 1000;

/**
 * Queue one frame for the daemon. A daemon that stopped draining is dropped
 * instead of buffered without bound inside the user's omp; the link redials
 * and the phone catches up from the session file.
 */
export function sendFrame(state: BridgeState, socket: LinkSocket, frame: string): boolean {
  if (state.socket !== socket || state.linkedAt === undefined) return false;
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    state.dropLink(state, socket, "daemon is not reading");
    return false;
  }
  try {
    socket.send(frame);
    return true;
  } catch {
    state.dropLink(state, socket, "send failed");
    return false;
  }
}

export function resetStreamState(state: BridgeState): void {
  if (state.resumeTimer) clearTimeout(state.resumeTimer);
  state.resumeTimer = undefined;
  state.currentAssistant = undefined;
  state.streamBase = undefined;
  state.lastMarkKind = undefined;
}

/**
 * Compute a minimal structural patch from `prev` to `next` matching
 * `src/omp/desktop/stream.rs::apply`. Returns `undefined` when identical.
 */
function diffValue(prev: unknown, next: unknown): Record<string, unknown> | undefined {
  if (Object.is(prev, next)) return undefined;
  if (typeof prev === "string" && typeof next === "string" && next.length > prev.length && next.startsWith(prev)) {
    return { "+": next.slice(prev.length) };
  }
  if (Array.isArray(prev) && Array.isArray(next)) {
    const a: Record<string, unknown> = {};
    let changed = false;
    for (let i = 0; i < next.length; i++) {
      if (i < prev.length) {
        const sub = diffValue(prev[i], next[i]);
        if (sub !== undefined) {
          a[String(i)] = sub;
          changed = true;
        }
      } else {
        a[String(i)] = { "=": next[i] };
        changed = true;
      }
    }
    const truncated = next.length < prev.length;
    if (!changed && !truncated) return undefined;
    return {
      ...(changed ? { a } : {}),
      ...(truncated ? { n: next.length } : {}),
    };
  }
  if (isRecord(prev) && isRecord(next)) {
    const o: Record<string, unknown> = {};
    let hasO = false;
    const x: string[] = [];
    for (const key of Object.keys(prev)) {
      if (!(key in next) || next[key] === undefined) {
        x.push(key);
      }
    }
    for (const [key, val] of Object.entries(next)) {
      if (val === undefined) continue;
      if (!(key in prev) || prev[key] === undefined) {
        o[key] = { "=": val };
        hasO = true;
      } else {
        const sub = diffValue(prev[key], val);
        if (sub !== undefined) {
          o[key] = sub;
          hasO = true;
        }
      }
    }
    if (!hasO && x.length === 0) return undefined;
    return {
      ...(hasO ? { o } : {}),
      ...(x.length > 0 ? { x } : {}),
    };
  }
  return { "=": next };
}

function cloneJsonRecord(value: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(JSON.stringify(value));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function broadcastAssistantUpdate(
  state: BridgeState,
  socket: LinkSocket,
  event: Record<string, unknown>,
): void {
  const message = event.message;
  if (!isRecord(message) || message.role !== "assistant") {
    let frame: string;
    try {
      frame = JSON.stringify(event);
    } catch {
      return;
    }
    sendFrame(state, socket, frame);
    return;
  }

  const ame = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
  const ameType = typeof ame?.type === "string" ? ame.type : undefined;

  if (state.resumeTimer) clearTimeout(state.resumeTimer);
  state.resumeTimer = undefined;
  state.currentAssistant = message;
  if (!state.watching) {
    // Nobody is watching on the phone: skip token serialisation and cloning,
    // sending at most one tiny activity mark when the phase (writing vs
    // thinking) changes so the session list stays accurate.
    state.streamBase = undefined;
    if (ameType && ameType !== state.lastMarkKind) {
      state.lastMarkKind = ameType;
      sendFrame(
        state,
        socket,
        JSON.stringify({ type: "message_mark", assistantMessageEvent: { type: ameType } }),
      );
    }
    return;
  }

  state.lastMarkKind = undefined;

  const prev = state.streamBase;
  // O(1) fast path for text_delta / thinking_delta: avoids JSON.parse(JSON.stringify(message))
  // and deep recursive tree diffing on the desktop TUI's single JS event loop on every token.
  // Produces the exact same structural patch format that `desktop/stream.rs::apply` consumes.
  if (
    prev &&
    ame &&
    (ameType === "text_delta" || ameType === "thinking_delta") &&
    typeof ame.contentIndex === "number" &&
    Number.isInteger(ame.contentIndex) &&
    ame.contentIndex >= 0 &&
    typeof ame.delta === "string" &&
    ame.delta.length > 0 &&
    Array.isArray(message.content) &&
    Array.isArray(prev.content) &&
    message.content.length === prev.content.length &&
    ame.contentIndex < prev.content.length
  ) {
    const idx = ame.contentIndex;
    const prevBlock = prev.content[idx];
    const nextBlock = message.content[idx];
    const field = ameType === "text_delta" ? "text" : "thinking";
    const expectedType = ameType === "text_delta" ? "text" : "thinking";
    if (
      isRecord(prevBlock) &&
      isRecord(nextBlock) &&
      prevBlock.type === expectedType &&
      nextBlock.type === expectedType &&
      typeof prevBlock[field] === "string" &&
      typeof nextBlock[field] === "string" &&
      nextBlock[field] === prevBlock[field] + ame.delta &&
      (!isRecord(ame.partial) || ame.partial === message)
    ) {
      prevBlock[field] = nextBlock[field];
      const seq = ++state.streamSeq;
      const patch = { o: { content: { a: { [String(idx)]: { o: { [field]: { "+": ame.delta } } } } } } };
      const partialSame = isRecord(ame.partial) && ame.partial === message;
      let strippedEvent: Record<string, unknown> = { ...event };
      delete strippedEvent.message;
      if (partialSame) {
        const slimAme: Record<string, unknown> = { ...ame };
        delete slimAme.partial;
        strippedEvent = { ...strippedEvent, assistantMessageEvent: slimAme };
      }
      try {
        sendFrame(
          state,
          socket,
          JSON.stringify({
            type: "message_delta",
            linkSeq: seq,
            patch,
            ...(partialSame ? { partial: true } : {}),
            event: strippedEvent,
          }),
        );
        return;
      } catch {
        state.streamBase = undefined;
        return;
      }
    }
  }

  const snapshot = cloneJsonRecord(message);
  if (!snapshot) return;

  if (!prev) {
    const seq = ++state.streamSeq;
    state.streamBase = snapshot;
    let frame: string;
    try {
      frame = JSON.stringify({ ...event, linkSeq: seq });
    } catch {
      state.streamBase = undefined;
      return;
    }
    sendFrame(state, socket, frame);
    return;
  }

  const patch = diffValue(prev, snapshot) ?? { o: {} };
  const seq = ++state.streamSeq;
  state.streamBase = snapshot;

  // omp sets assistantMessageEvent.partial === event.message on streaming updates;
  // strip `partial` on the wire when identical so we never ship the message twice.
  let partialSame = false;
  let strippedEvent: Record<string, unknown> = { ...event };
  delete strippedEvent.message;
  if (ame && isRecord(ame.partial)) {
    partialSame = ame.partial === message || diffValue(snapshot, ame.partial) === undefined;
    if (partialSame) {
      const slimAme: Record<string, unknown> = { ...ame };
      delete slimAme.partial;
      strippedEvent = { ...strippedEvent, assistantMessageEvent: slimAme };
    }
  }
  let frame: string;
  try {
    frame = JSON.stringify({
      type: "message_delta",
      linkSeq: seq,
      patch,
      ...(partialSame ? { partial: true } : {}),
      event: strippedEvent,
    });
  } catch {
    state.streamBase = undefined;
    return;
  }
  sendFrame(state, socket, frame);
}

/**
 * Send one agent event to the daemon. Not serialised at all while no daemon
 * is linked, so an unpaired desktop pays nothing per token.
 */
export function broadcastEvent(state: BridgeState, event: unknown): boolean {
  const socket = state.socket;
  if (!socket || state.linkedAt === undefined) return false;
  if (isRecord(event)) {
    const etype = event.type;
    if (etype === "message_update") {
      broadcastAssistantUpdate(state, socket, event);
      return true;
    }
    if (etype === "message_start" || etype === "message_end" || etype === "agent_start" || etype === "agent_end") {
      resetStreamState(state);
    }
  }
  let frame: string;
  try {
    frame = JSON.stringify(event);
  } catch {
    return false;
  }
  return sendFrame(state, socket, frame);
}

export function forgetRun(state: BridgeState): void {
  state.lastReply = undefined;
  state.unheardEnd = undefined;
  state.unwatchRun?.();
  state.unwatchRun = undefined;
}

/** The agent has stopped: the turn is over, or it waits for background work. */
export function runStopped(state: BridgeState, event: Record<string, unknown>, runState: "idle" | "awaiting"): void {
  state.runState = runState;
  const end = {
    ...event,
    isTerminal: runState === "idle",
    ...(runState === "awaiting" ? { yielded: true } : {}),
  };
  // The messages are those of the whole run; what it said last is enough.
  if (!broadcastEvent(state, end)) state.unheardEnd = { event: { ...end, messages: [] }, at: Date.now() };
}

/**
 * What the daemon missed of the last run while it was away, oldest first: how
 * it stopped, and what the agent said last. The phone was never told of a turn
 * that ended while the daemon restarted.
 */
export function missedEvents(state: BridgeState): Record<string, unknown>[] {
  const { lastReply, unheardEnd } = state;
  if (unheardEnd && Date.now() - unheardEnd.at > UNHEARD_END_MS) return [];
  const reply = lastReply && (unheardEnd || !lastReply.heard) ? [lastReply.event] : [];
  const missed = unheardEnd ? [...reply, unheardEnd.event] : reply;
  return missed.filter((event) => {
    try {
      return Buffer.byteLength(JSON.stringify(event), "utf8") <= MAX_METADATA_BYTES;
    } catch {
      return false;
    }
  });
}
