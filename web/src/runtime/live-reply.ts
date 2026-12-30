import { getAssistantDisplayBoundaries, getRawAssistantText, withRawAssistantText } from "../domain/message-provenance";
import {
  entryToUiMessage,
  parseAgentStatuses,
  endings,
  parseShellOutcome,
  parseTodoPhases,
  parseToolImages,
  parseToolPresentation,
  parseToolSearch,
  recordedEdits,
  withAgents,
} from "../domain/messages";
import { isJsonObject, type JsonObject, type OmpFrame, type OmpMessage } from "../domain/protocol";
import { appendStreamDisplay, replaceStreamDisplay, streamDisplaySnapshot, type StreamDisplay } from "../domain/stream-display";
import { mergeStreamText, mergeStreamThinking, streamedThinking } from "../domain/stream-text";
import { selectActivity, type OmpStoreApi } from "./omp-store";
import type { OpenChat } from "./open-chat";
import type { PromptTiming } from "./prompt-timing";
import type { StateIngress } from "./state-ingress";
import { heldCall, heldReply, type ToolPart } from "./transcript-record";

interface PendingDelta {
  keep: number | null;
  text: string;
  /** The frame's `th`: the same suffix edit, applied to the aggregate thinking text. */
  thinking?: { keep: number | null; text: string };
  generated: number | undefined;
}

/**
 * Flush cadence when the tab is hidden and animation frames stop firing.
 * Nothing is painted while hidden, yet every flush still publishes the live
 * message and re-renders/re-parses its markdown. 64 ms kept a backgrounded
 * WebView rendering ~15 times a second for a whole turn; once a second keeps
 * state reasonably fresh, terminal events drain synchronously, and `onVisible`
 * flushes the remainder at once.
 */
const HIDDEN_FLUSH_MS = 1_000;
// A stalled frame or a throttled timer must not retain an object per token.
// Fold into the reply in progress, without waking the UI ahead of the frame.
const MAX_PENDING_EDITS = 1024;
const MAX_PENDING_CODE_UNITS = 128 * 1024; // 256 KiB of UTF-16, including thinking.
/** Visible but without requestAnimationFrame (non-browser hosts): one frame. */
const FRAME_FALLBACK_FLUSH_MS = 64;

export interface LiveReplyOptions {
  store: OmpStoreApi;
  chat: OpenChat;
  state: StateIngress;
  timing: PromptTiming;
  /** Text came for a reply this phone never saw begin: the socket lost something. */
  onLost: () => void;
}

/**
 * The reply being written: its text, put together from full snapshots and the
 * suffix edits between them, and the tools it runs. The store hears of it once
 * an animation frame, however many frames the socket brings.
 */
export class LiveReply {
  private readonly store: OmpStoreApi;
  private readonly chat: OpenChat;
  private readonly state: StateIngress;
  private readonly timing: PromptTiming;
  private readonly onLost: () => void;
  private responseChain: string | null = null;
  /** Live replies that named neither themselves nor their start. */
  private unnamedReplies = 0;
  private streamDisplay: StreamDisplay | null = null;
  // Exact comparison proof; raw coordinates and display boundaries live together.
  private streamRawText: string | null = null;
  private pendingDeltas: PendingDelta[] = [];
  private pendingUnits = 0;
  private folded: { display: StreamDisplay; thinking: string | null; generated?: number } | null = null;
  private flushHandle: number | null = null;
  private flushKind: "raf" | "timer" | null = null;

  constructor({ store, chat, state, timing, onLost }: LiveReplyOptions) {
    this.store = store;
    this.chat = chat;
    this.state = state;
    this.timing = timing;
    this.onLost = onLost;
  }

  /** The chat is left, or opened afresh: nothing of this reply may show in the next one. */
  reset(): void {
    this.cancelStreamFlush();
    this.responseChain = null;
    this.streamRawText = null;
    this.streamDisplay = null;
  }

  handleDeltaFrame(
    frame: Extract<OmpFrame, { type: "md" }>,
    generation: number,
    path: string,
  ): void {
    if (this.responseChain !== frame.id) {
      this.cancelStreamFlush();
      // Every later delta of this response lands here too. A manual reload
      // skips the cooldown, so each one started another history read.
      this.timing.gap();
      this.onLost();
      return;
    }
    const { live } = this.store.getState().transcript;
    // The file can be ahead of the stream: the reply is there, whole.
    if (!live) return;
    const th = frame.th;
    this.timing.delta(live, frame.a, typeof th?.a === "string" ? th.a : undefined);
    this.pendingDeltas.push({
      keep: typeof frame.k === "number" ? frame.k : null,
      text: frame.a,
      thinking: th && typeof th.a === "string"
        ? { keep: typeof th.k === "number" ? th.k : null, text: th.a }
        : undefined,
      generated: typeof frame.g === "number" ? frame.g : undefined,
    });
    this.pendingUnits += frame.a.length + (th?.a?.length ?? 0);
    if (this.pendingDeltas.length >= MAX_PENDING_EDITS || this.pendingUnits >= MAX_PENDING_CODE_UNITS) {
      this.foldPendingDeltas();
    }
    this.scheduleStreamFlush(generation, path);
  }

  setStreamingMessage(message: OmpMessage, phase?: "begins" | "ends"): void {
    const uiMessage = entryToUiMessage({ type: "message", message }, 0);
    if (!uiMessage || uiMessage.role !== "assistant") return;
    this.streamRawText = getRawAssistantText(uiMessage);
    const boundaries = getAssistantDisplayBoundaries(uiMessage);
    this.streamDisplay = streamDisplaySnapshot(this.streamRawText ?? uiMessage.text, uiMessage.text, boundaries);
    // Stream events carry no entry id. Without one per reply every live
    // message was `entry:0`, so a second commit in one turn overwrote the
    // first. It is given once: the provider's own id can come at any point.
    uiMessage.id = heldReply(this.store.getState().transcript, uiMessage, phase === "begins")?.id ?? `live:${uiMessage.responseKey ?? ++this.unnamedReplies}`;
    this.timing.reply(uiMessage, phase !== undefined);
    this.responseChain = message.responseId ?? message.id ?? "live";
    this.clearPendingDeltas();
    const reply = withRawAssistantText(uiMessage, this.streamRawText, boundaries);
    this.store.getState().apply(phase === "ends" ? { type: "reply-end", reply } : { type: "reply", reply, begins: phase === "begins" });
  }

  commitStreamingMessage(message?: OmpMessage, isCurrent = () => true): void {
    if (!isCurrent()) return;
    if (message?.role === "assistant") this.setStreamingMessage(message, "ends");
    else {
      // A terminal event or authoritative idle state can beat the next frame.
      // Without a final snapshot, queued deltas are the latest received output.
      this.flushPendingStreamDeltas();
      if (!isCurrent()) return;
      this.timing.gap();
      this.store.getState().apply({ type: "idle" });
    }
    // Listing-driven idle commits can synchronously notify a subscriber that
    // replaces/resumes the controller. Do not finalize the successor's stream.
    if (!isCurrent()) return;
    this.cancelStreamFlush();
    this.store.getState().clearPartialLine();
    if (!isCurrent()) return;
    this.responseChain = null;
    this.streamRawText = null;
    this.streamDisplay = null;
  }

  private scheduleStreamFlush(generation: number, path: string): void {
    if (this.flushHandle !== null) return;
    const flush = () => {
      this.flushHandle = null;
      this.flushKind = null;
      if (!this.chat.isCurrent(generation, path)) return;
      this.flushPendingStreamDeltas();
    };
    if (
      typeof requestAnimationFrame === "function" &&
      document.visibilityState === "visible"
    ) {
      this.flushKind = "raf";
      this.flushHandle = requestAnimationFrame(flush);
    } else {
      this.flushKind = "timer";
      this.flushHandle = window.setTimeout(
        flush,
        document.visibilityState === "visible" ? FRAME_FALLBACK_FLUSH_MS : HIDDEN_FLUSH_MS,
      );
    }
  }

  /** Chromium can suspend an already requested frame on hide. Move its work
   * to the hidden cadence even if the socket sends no more deltas. */
  hide(): void {
    const { generation, path } = this.chat;
    if (this.flushKind !== "raf" || this.flushHandle === null || !path) return;
    cancelAnimationFrame(this.flushHandle);
    this.flushHandle = null;
    this.scheduleStreamFlush(generation, path);
  }

  /** Resume paints the live reply now instead of waiting out the hidden cadence. */
  flushHiddenStreamNow(): void {
    if (this.flushHandle === null || this.flushKind !== "timer") return;
    window.clearTimeout(this.flushHandle);
    this.flushHandle = null;
    this.flushKind = null;
    this.flushPendingStreamDeltas();
  }

  private clearPendingDeltas(): void {
    this.pendingDeltas = [];
    this.pendingUnits = 0;
    this.folded = null;
  }

  private foldPendingDeltas(): void {
    const deltas = this.pendingDeltas;
    this.pendingDeltas = [];
    this.pendingUnits = 0;
    if (deltas.length === 0) return;
    // INVARIANT: Rejoining the whole prefix for every delta caused quadratic
    // work (an 80KB turn over ~500 flushes copied ~20MB). Batch ordinary
    // appends without re-normalizing the response. Raw-coordinate replacements
    // may reconstruct display boundaries, including cuts into buffered text.
    const initialDisplay = this.folded?.display ?? this.streamDisplay;
    const current = this.store.getState().transcript.live;
    if (!initialDisplay || !current) return;
    let display = initialDisplay;
    let buffer: string[] = [];
    const flushBuffer = () => {
      if (buffer.length === 0) return;
      const add = buffer.length === 1 ? buffer[0] : buffer.join("");
      display = appendStreamDisplay(display, add);
      buffer = [];
    };
    let generated = this.folded?.generated;
    // Thinking text lives only in the parts, so it is read out of them on the
    // first `th` of a flush and edited as a string from there.
    let thinking = this.folded?.thinking ?? null;
    for (const delta of deltas) {
      if (delta.generated !== undefined) generated = delta.generated;
      if (delta.thinking) {
        thinking ??= streamedThinking(current.parts);
        thinking = (delta.thinking.keep === null ? thinking : thinking.slice(0, delta.thinking.keep)) + delta.thinking.text;
      }
      if (delta.keep === null) {
        if (delta.text) buffer.push(delta.text);
      } else {
        flushBuffer();
        display = replaceStreamDisplay(display, delta.keep, delta.text);
        // Fold buffered text before a raw cut, so a later cut in this same
        // flush sees exactly the prefix produced by earlier frames.
      }
    }
    flushBuffer();
    this.folded = { display, thinking, generated };
  }

  private flushPendingStreamDeltas(): void {
    this.foldPendingDeltas();
    const folded = this.folded;
    this.folded = null;
    const current = this.store.getState().transcript.live;
    if (!folded || !current) return;
    const { display, thinking, generated } = folded;
    // External prose replacement cannot reuse the controller's old proof.
    // The transport accumulator still owns its exact raw coordinate base.
    const hasSource = this.streamRawText !== null && getRawAssistantText(current) === this.streamRawText;
    // Publish coherent raw/boundary/display state once per flush, including terminal drain.
    this.streamDisplay = display;
    this.streamRawText = hasSource ? display.raw : null;
    const parts = mergeStreamText(current.parts, display.text);
    this.store.getState().apply({ type: "reply", reply: withRawAssistantText({
      ...current,
      text: display.text,
      parts: thinking === null ? parts : mergeStreamThinking(parts, thinking),
      // Tool-call args never reach the phone as delta text, so this count
      // is the only sign they are growing (live tokens/s).
      generated: generated ?? current.generated,
    }, this.streamRawText, display.anchors) });
  }

  private cancelStreamFlush(): void {
    if (this.flushHandle !== null) {
      if (this.flushKind === "raf") cancelAnimationFrame(this.flushHandle);
      else window.clearTimeout(this.flushHandle);
    }
    this.flushHandle = null;
    this.flushKind = null;
    this.clearPendingDeltas();
  }

  /** Take the reply being written and the running tools, as the daemon last heard them. */
  takeLive(cut: JsonObject): void {
    const generation = this.chat.generation, path = this.chat.path;
    if (isJsonObject(cut.message) && cut.message.role === "assistant"
      && (typeof cut.message.content === "string" || Array.isArray(cut.message.content))) {
      this.setStreamingMessage(cut.message as OmpMessage);
    }
    if (!Array.isArray(cut.tools)) return;
    for (const tool of cut.tools.slice(0, 8)) {
      if (!path || !this.chat.isCurrent(generation, path)) return;
      if (isJsonObject(tool) && (tool.type === "tool_execution_start" || tool.type === "tool_execution_update")) this.reduceToolExecution(tool, true);
    }
  }

  private toolOutput(raw: unknown): string {
    if (typeof raw === "string") return raw;
    if (Array.isArray(raw)) return raw.map((block) => this.toolOutput(block)).filter(Boolean).join("\n");
    if (isJsonObject(raw)) {
      if (raw.type === "image") return "";
      if (typeof raw.text === "string") return raw.text;
      if (raw.content !== undefined) return this.toolOutput(raw.content);
    }
    return raw == null ? "" : JSON.stringify(raw);
  }

  reduceToolExecution(event: JsonObject, fromCut = false): void {
    const callId = typeof event.toolCallId === "string" ? event.toolCallId
      : typeof event.tool_call_id === "string" ? event.tool_call_id : "";
    if (!callId) return;
    const existing = heldCall(this.store.getState().transcript, callId);
    // History is read after socket registration. It can already contain a
    // result that the immutable snapshot still considered in progress.
    if (fromCut && existing && existing.state !== "running") return;
    const type = event.type;
    const name = typeof event.toolName === "string" ? event.toolName
      : typeof event.name === "string" ? event.name : existing?.name ?? "tool";
    const rawOutput = type === "tool_execution_update" ? event.partialResult : event.result;
    const fullOutput = rawOutput === undefined ? existing?.output : this.toolOutput(rawOutput);
    const output = fullOutput?.slice(-4096);
    const details = isJsonObject(rawOutput) ? rawOutput.details : undefined;
    const content = isJsonObject(rawOutput) ? rawOutput.content : undefined;
    const search = type === "tool_execution_end" ? parseToolSearch(name, details) ?? existing?.search : existing?.search;
    const todo = parseTodoPhases(name, details);
    const presentation = parseToolPresentation(name, details, type === "tool_execution_end" ? "result" : "update")
      ?? existing?.presentation;
    // A replayed start entry records when omp started the tool, on the
    // laptop's clock: move it onto this device's. A live start without one
    // started now.
    const recorded = typeof event.startedAt === "string" ? Date.parse(event.startedAt)
      : typeof event.startedAt === "number" ? event.startedAt : NaN;
    const startStamp = Number.isFinite(recorded) ? recorded + this.state.clockShift : Date.now();
    const part: ToolPart = {
      kind: "tool", callId, name,
      args: event.args ?? event.arguments ?? event.input ?? existing?.args ?? null,
      intent: typeof event.intent === "string" ? event.intent : existing?.intent,
      // Only a start event means "it started now". An update or end for a
      // call the phone never saw start (the chat opened mid-tool) takes the
      // daemon's own tool clock when it is on this tool, else stays unknown
      // and the card falls back to its message time: stamping Date.now()
      // here reset every running timer to 0:00 on each reopen.
      startedAt: existing?.startedAt
        ?? (type === "tool_execution_start" ? startStamp : this.activeToolSince(name)),
      state: type === "tool_execution_end" ? (event.isError === true || search?.error ? "error" : "ok") : existing?.state ?? "running",
      // The end event IS the moment it finished; nothing later is closer.
      endedAt: existing?.endedAt ?? (type === "tool_execution_end" ? Date.now() : undefined),
      output,
      search,
      images: parseToolImages(name, content, details) ?? existing?.images,
      todo: todo ?? existing?.todo,
      ...(presentation ? { presentation } : {}),
      shell: type === "tool_execution_end"
        ? parseShellOutcome(name, details, fullOutput ?? "", event.isError === true)
        : existing?.shell,
      ...(type === "tool_execution_end" ? endings(details) : {}),
      // Diff stats arrive with the result, so a live "Edited N files" row
      // matches what the transcript rebuilds from the file afterwards. A
      // failed single edit is never counted; a failed batch keeps its files.
      edits: existing?.edits
        ?? (type === "tool_execution_end" && isJsonObject(event.result)
          ? recordedEdits(name, event.result.details, event.isError === true)
          : undefined),
      // A `task` reports each agent's status (async: all pending at spawn;
      // sync: progress updates until they finish); `wait` reports the jobs it
      // saw finish. Both drive the running-agents count.
      ...withAgents((type === "tool_execution_end" || type === "tool_execution_update") && isJsonObject(rawOutput)
        ? parseAgentStatuses(name, rawOutput.details) ?? existing?.agents
        : existing?.agents),
    };
    this.store.getState().apply({ type: "call", part });
    // A `view` result can report an older snapshot without changing the writer.
    if (type === "tool_execution_end" && part.state === "ok" && todo !== undefined
      && isJsonObject(details) && details.op !== "view") {
      this.store.setState({ ownerTodos: todo });
    }
  }

  /** When the daemon says the open session is running `tool`, the moment it started. */
  private activeToolSince(tool: string): number | undefined {
    const state = this.store.getState();
    const now = selectActivity(state, state.sessionPath ?? "");
    return now?.state === "tool" && now.tool === tool ? now.since : undefined;
  }
}
