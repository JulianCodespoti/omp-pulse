import { DIRP_HOME_KEY, DIRP_LAST_KEY, readPairingToken, writeBrowserPreference } from "../platform/browser-storage";
import { DaemonApi } from "./rpc-client";
import { NotificationInbox, browserInboxStorage } from "./notification-inbox";
import { heldQueueCounts, isPendingIntent, madeBetween, sentBehind } from "./browser-pending-presentation";
import { capturePairingRecovery, clearPairingRecovery } from "./offline-queue";
import { withLocalSendOwner } from "../domain/local-send-provenance";
import { ReceiptValidationError, RECEIPT_BINDING_CAPABILITY, validateBoundReceiptResponse, retainedReceiptBinding } from "./command-receipt";
import { applyListingChange } from "./listing-change";
import { invalidatePromptConfig } from "./prompt-config";
import { noteDaemonReachable } from "./daemon-reachability";
import { getLinkState, probeLink, reportChatSocket, reportLinkOk, setLinkOrigin, subscribeLink } from "./link-state";
import { clearAttachmentDrafts, getAttachmentDraftSnapshot } from "./attachment-draft";
import { clearFileDraftMemory } from "./file-draft";
import { clearNewSessionDraftMemory } from "./new-session-draft";
import { clearResourceCache, invalidateResourceScopes } from "./resource-cache";
import { prepareForReload } from "./prepare-for-reload";
import { mergeStreamText, mergeStreamThinking, streamedThinking } from "../domain/stream-text";
import { appendStreamDisplay, replaceStreamDisplay, streamDisplaySnapshot, type StreamDisplay } from "../domain/stream-display";
import { getAssistantDisplayBoundaries, getRawAssistantText, withRawAssistantText } from "../domain/message-provenance";
import { acknowledgeNativeSave, usesNativeOutbox } from "./native-outbox";
import { startVisibleInterval } from "./visible-interval";
import { noteLive } from "../platform/data-meter";
import { getPerformance, subscribePerformance } from "../platform/performance";
import { noticeText, setTelemetry, setTelemetryChat, setTelemetryStore, tally, track, type Fields } from "../platform/telemetry";
import { deliveryFailed } from "./receipt-outcome";
import {
  createUserMessage,
  entriesToTranscript,
  customMessageToTranscript,
  entryToUiMessage,
  typedText,
  recordedEdits,
  parseToolImages,
  parseToolSearch,
  parseToolPresentation,
  parseTodoBoard,
  parseTodoPhases,
  parseShellOutcome,
  newestCompactionBoundary,
  parseAgentStatuses,
  withAgents,
  type UiMessage,
} from "../domain/messages";
import { addTimelineMarkers, clearTimelineMarkers, timelineMarkers } from "../domain/timeline";
import { fetchWithDeadline, readJsonResponse, readRequestSignal } from "./request";
import { consumeReceiptAbsenceBody } from "./receipt-absence-body";
import {
  decodeBinaryFrame,
  eventMessage,
  isJsonObject,
  parseTextFrame,
  type JsonObject,
  type OmpActivity,
  type OmpEntry,
  type OmpEventFrame,
  type OmpFrame,
  type OmpHistoryPage,
  type OmpMessage,
  type OmpSessionAuthority,
  type OmpSessionSummary,
  type OmpSessionListingPage,
  onPhoneClock,
  parseOmpActivity,
  parseSessionAuthority,
} from "../domain/protocol";
import { carryDraft, clearAllDrafts, getDraftNamespace } from "../app/composer/use-draft";
import { clearPromptHistory } from "../app/composer/prompt-history-store";
import { restoreWithdrawnDraft } from "../app/composer/withdrawn-draft";
import { showBanner, showToast } from "../app/Notices";
import { humanizeReceiptError } from "../app/ui/OwnedBySession";
import { forgetPinsAndSeen, shortModel } from "../app/session-format";
import { forgetMadeFiles } from "../app/chat/made-files-known";
import { stopWatching } from "../app/chat/watched-chat";
import { forgetImageSizes } from "../app/parts/image-sizes";
import { UNCERTAIN_SEND_TOAST } from "../app/send-copy";
import { isPhoneMode } from "../platform/local-mode";
import { closeSettledNotifications } from "../platform/service-worker";
import { predictedReplies } from "../domain/reply-offer";
import { parseRetryStart } from "../domain/run-status";
import type { CommandReceipt, ReceiptResponse } from "./api-types";
import type { CachedTail } from "./offline-cache";
import {
  clearAllCachedHistory,
  clearOfflineHistory,
  loadSessionList,
  loadTail,
  pageOfTail,
  peekHotTail,
  saveSessionList,
  saveTail,
  setOfflineCacheNamespace,
  tailOf,
} from "./offline-cache";
import {
  UndispatchedError,
  clearAsync as clearOutboxAsync,
  enqueue,
  flush,
  getImages,
  getOutboxDiagnostics,
  getOfflineQueueNamespace,
  getQueued,
  getSnapshot as getOutboxSnapshot,
  offlineQueueNamespaceForCredential,
  pending,
  pendingAll,
  queuedCount,
  setOfflineQueueNamespace,
  applyReceipt,
  assertDispatchCurrent,
  captureQueueScope,
  sameQueuedIntent,
  maintainPendingSends,
} from "./offline-queue";
import { NO_QUEUED_MESSAGES, parsePassiveSessionModel, parseQueuedMessages, parseSessionModel, sameSessionBinding, selectActivity, selectSessionAuthority, selectSessionCapability, selectSessionTurn, selectCanPromoteQueuedMessage } from "./omp-store";
import { PromptTiming } from "./prompt-timing";
import type { OmpStoreApi, SessionStateEvidence } from "./omp-store";
import type { OutboxDiagnostics, QueuedPrompt } from "./offline-queue";
import type { PromptDelivery } from "../domain/send-mode";
import { loadMessageImages } from "./message-images";
import { reduceStateEvent } from "./omp-state-events";

function extractEventError(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (isJsonObject(value)) {
    if (typeof value.message === "string" && value.message.trim()) return value.message.trim();
    if (typeof value.error === "string" && value.error.trim()) return value.error.trim();
    if (isJsonObject(value.error) && typeof value.error.message === "string" && value.error.message.trim()) {
      return value.error.message.trim();
    }
  }
  return "";
}
import { createBtwStore, reduceBtwFrame, type BtwStore } from "./btw";
import { voiceCall } from "./voice-call";
import { clearExtensionDialogs, closeExtensionDialog, markExtensionDialogDelivery, reduceExtensionDialogSnapshot, reduceExtensionUiRequest, type ExtensionDialogResponse } from "./extension-dialogs";
import { clearExtensionDrafts, consumeExtensionDraft, prepareExtensionDraft, readExtensionDraft, recoverExtensionNotices, reduceExtensionFeedback } from "./extension-feedback";
import { modelFallbackMarker, parseModelFallback, type ModelFallback } from "../domain/model-fallback";
import { clearReviewNotes } from "./review-notes";
import { goalFromState, reduceGoal, type GoalSnapshot } from "./goal-state";
import { loopFromReport } from "./loop-state";
import { newestPlanMode, type PlanModeState } from "./plan-state";
import { filterAbandoned } from "./branch-view";
import { heldCall, heldReply, pageOf, type ToolPart, type TranscriptPage, type TranscriptRecord, type WaitingSends } from "./transcript-record";
import { parseQueueImages, parseWithdrawnQueue, type WithdrawnQueue } from "./withdrawn-queue";

// Markers use the same humane alias as the header pill ("Opus 4.1"), so the
// transcript and the pill never name one model two different ways.
function shortAlias(model: unknown): string {
  return typeof model === "string" ? shortModel(model) : "";
}

function dateMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value))
    return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

type SessionMarker = import("../domain/timeline").TimelineMarkerInput;

/** The summary text the model carries forward, for the tap-to-read detail. Capped: it is prose, not a transcript. */
function withDetail(marker: SessionMarker, summary: unknown): SessionMarker {
  return typeof summary === "string" && summary.trim() ? { ...marker, detail: summary.trim().slice(0, 20_000) } : marker;
}

function markerFromEntry(entry: OmpEntry, thinking: string): SessionMarker | null {
  const at = dateMs(entry.timestamp);
  // INVARIANT: ids (or entry metadata), never page-relative indexes, key events.
  const id = entry.id || JSON.stringify([entry.type, entry.customType, entry.timestamp, entry.parentId]);
  const marker = (kind: string, label: string, icon: SessionMarker["icon"]): SessionMarker => ({
    key: `marker:${kind}:${id}`, label, at, icon, tone: "muted",
  });
  // Newest 200 sessions (2026-10-03): compaction has tokensBefore/tokensAfter
  // and summary; branch_summary has summary/fromId. Neither summary is chat copy.
  // Thinking-level and mode changes make no marker: the composer's model chip
  // shows that state, and a line per toggle crowded the transcript.
  switch (entry.type) {
    case "compaction":
      return withDetail(marker("compaction", "Context compacted", "compaction"), entry.summary);
    case "reset_boundary":
      return withDetail(marker("context-clear", "Context cleared", "compaction"),
        "Earlier messages remain in saved history but are no longer included in the model’s context. No session history or files were deleted.");
    case "branch_summary":
      return withDetail(marker("branch", "Branch summary added", "branch"), entry.summary);
    // model_change has model/optional role, not thinkingLevel; thinking changes
    // carry thinkingLevel and configured separately. Reuse the adjacent level.
    case "model_change": {
      const alias = shortAlias(entry.model);
      if (!alias) return null;
      const level = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel : thinking;
      return { ...marker("model", `Switched to ${alias}${level ? ` · ${level[0]!.toUpperCase()}${level.slice(1)}` : ""}`, "model"), ...(level ? { thinkingLevel: level } : {}) };
    }
    case "custom": {
      if (entry.customType !== "omp-pulse-model-fallback") return null;
      const fallback = parseModelFallback(entry.data);
      return fallback ? modelFallbackMarker(fallback, `marker:fallback:${id}`, at) : null;
    }
    case "title_change":
      return typeof entry.title === "string" && entry.title ? marker("title", `Renamed to “${entry.title}”`, "rename") : null;
    default:
      return null;
  }
}

function collectMarkers(entries: readonly OmpEntry[]): SessionMarker[] {
  const out: SessionMarker[] = [];
  const add = ({ id: entryId }: OmpEntry, marker: SessionMarker) => out.push({ ...marker, entryId });
  const transitions = new Map<SessionMarker["icon"], string>();
  let thinking = "";
  const shortName = (value: unknown): string => {
    if (typeof value !== "string") return "";
    const line = value.replace(/\s+/g, " ").trim();
    return line.length > 44 ? `${line.slice(0, 43)}…` : line;
  };
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (!isJsonObject(entry)) continue;
    const next = entries[i + 1];
    if (entry.type === "thinking_level_change") {
      thinking = typeof entry.configured === "string" ? entry.configured
        : typeof entry.thinkingLevel === "string" ? entry.thinkingLevel
          : typeof entry.thinking_level === "string" ? entry.thinking_level : "";
    }
    const nextThinking = next?.type === "thinking_level_change"
      ? typeof next.configured === "string" ? next.configured : typeof next.thinkingLevel === "string" ? next.thinkingLevel : thinking
      : thinking;
    const m = markerFromEntry(entry, nextThinking);
    if (m) {
      const transition = !m.detail && (m.icon === "model" || m.icon === "rename");
      if (transition && transitions.get(m.icon) === m.label) continue;
      if (transition) transitions.set(m.icon, m.label);
      add(entry, m);
      continue;
    }
    if (entry.type !== "custom_message") continue;
    const details = isJsonObject(entry.details) ? entry.details : {};
    const at = dateMs(entry.timestamp);
    const id = entry.id || JSON.stringify([entry.customType, entry.timestamp, entry.parentId]);
    // 1,009 irc:incoming entries: details.from/id/message (+ optional replyTo).
    // Only the peer name belongs in the timeline, never the message body.
    if (entry.customType === "irc:incoming") {
      add(entry, { key: `marker:agent:${id}`, label: `${shortName(details.from) || "Agent"} messaged`, at, icon: "agent" });
      continue;
    }
    // INVARIANT: custom messages are allowlisted. Todo nudges, TTSR/goal
    // injections, exits, credential pins, service tiers and title duplicates
    // remain hidden; display:true alone does not make an event chat furniture.
    if (entry.customType !== "async-result" && entry.customType !== "launch-completion") continue;
    const launched = entry.customType === "launch-completion";
    // Measured: 1,624 async-result entries have details.jobs[{jobId,type,label,
    // durationMs}], without status; 131 launch-completion entries instead have
    // details.daemons[{id,name,state,exitCode?,exitReason?,...}]. Batches need
    // one keyed line per job. Async status lives only in the content envelope.
    const values = launched ? details.daemons : details.jobs;
    const jobs = Array.isArray(values) && values.length ? values : [details];
    const content = typeof entry.content === "string" ? entry.content : "";
    // The producer separates batched results with “── Job <id> (...) ──”.
    // Parse only the envelope, not arbitrary occurrences of "failed" in output.
    const sections = content.split(/^── Job .* ──\s*$/m).slice(1);
    for (let j = 0; j < jobs.length; j++) {
      const job: unknown = jobs[j];
      if (!isJsonObject(job)) continue;
      const rawJobId = launched ? job.id : job.jobId;
      const jobId = shortName(rawJobId);
      const name = shortName(launched ? job.name : job.label) || jobId;
      const result = sections.length === jobs.length ? sections[j]! : jobs.length === 1 ? content : "";
      const status = /<task-result\b[^>]*\bstatus="([^"]*)"/.exec(result)?.[1];
      const exit = /^Command exited with code (-?\d+)\s*$/m.exec(result)?.[1];
      const failed = launched
        ? typeof job.exitCode === "number" && job.exitCode !== 0 || typeof job.exitReason === "string" && !!job.exitReason
        : typeof job.exitCode === "number" && job.exitCode !== 0
        || !!status && /^(?:failed|error|cancelled|aborted|timed[- ]?out)/i.test(status)
        || exit !== undefined && Number(exit) !== 0;
      add(entry, {
        key: `marker:${launched ? "launch" : "job"}:${id}:${typeof rawJobId === "string" ? rawJobId : j}`,
        label: `Background job ${failed ? "failed" : "finished"}${name ? ` · ${name}` : ""}`,
        at, icon: "job", tone: failed ? "warn" : "muted",
      });
    }
  }
  return out;
}

/**
 * Identity of a painted transcript tail: last message id, message count, and
 * the number of unfinished tool calls.
 *
 * This is the content latch's key. Session files are append-only and ids come
 * from them, so an equal last id AND an equal count means a tail page holds
 * the messages already on screen — which is the one case where the list must
 * NOT be rewritten, because handing React a fresh array costs the reader his
 * scroll anchor for no change in content. The unfinished-call count is there
 * because ids alone are not content: a cached tail once carried phantom
 * "running" tool rows under the right ids, and the latch kept them on screen
 * against a page that had every result.
 */
function tailKey(messages: readonly UiMessage[]): string {
  if (messages.length === 0) return "";
  let running = 0;
  for (const message of messages) {
    for (const part of message.parts) if (part.kind === "tool" && part.state === "running") running += 1;
  }
  return `${messages[messages.length - 1].id}:${messages.length}:${running}`;
}

interface HistoryResponse extends JsonObject {
  entries?: OmpEntry[];
  endOffset?: number;
  nextBefore?: number | string | null;
  more?: boolean;
  running?: boolean;
  now?: OmpActivity | null;
  at?: number;
}

interface SessionListingOptions {
  query?: string;
  pinned?: readonly string[];
  includeLive?: boolean;
  project?: string | null;
}

interface SessionListingScope {
  query: string;
  pinned: string[];
  includeLive: boolean;
  project: string | null;
  key: string;
}

interface CachedSessionListingPage {
  etag: string | null;
  page: OmpSessionListingPage;
}

/** The first page on screen, and what it was asked for with. */
interface HeldListingPage {
  /** The scope the store shows; `asked` can name more rows than it. */
  scope: SessionListingScope;
  asked: SessionListingScope;
  result: CachedSessionListingPage;
}

const SESSION_PAGE_SIZE = 50;
const MAX_CACHED_SESSION_PAGES = 8;

function normalizeSessionListingScope(options: SessionListingOptions): SessionListingScope {
  const query = (options.query ?? "").trim().toLowerCase();
  const pinned = [...new Set(options.pinned ?? [])]
    .filter((path) => path.length > 0 && path.length <= 4096)
    .sort()
    .slice(0, 50);
  const includeLive = options.includeLive !== false;
  const project = typeof options.project === "string" && options.project.length > 0 ? options.project : null;
  return { query, pinned, includeLive, project, key: JSON.stringify([query, pinned, includeLive, project]) };
}

function sessionListingPageKey(scope: SessionListingScope, cursor: string | null, limit = SESSION_PAGE_SIZE): string {
  return JSON.stringify([scope.key, cursor, limit]);
}
/** One latch arbitrates the cache paint, first bundle, and HTTP fallback. */
interface OpeningHistoryPage {
  generation: number;
  path: string;
  cachedTail: Promise<CachedTail | null>;
  /** The rows kept on this device are on screen. */
  painted: boolean;
  pageApplied: boolean;
  bundleSeen: boolean;
  fallbackStarted: boolean;
  startedAt: number;
  settled: boolean;
  warmTimer: number | null;
  fallbackTimer: number | null;
  ready: Promise<void>;
  resolve: () => void;
}

interface PendingDelta {
  keep: number | null;
  text: string;
  /** The frame's `th`: the same suffix edit, applied to the aggregate thinking text. */
  thinking?: { keep: number | null; text: string };
  generated: number | undefined;
}

/** Backward page size. The daemon defaults to 50 and hard-caps at 200. */
const HISTORY_PAGE = 50;
/**
 * Entries in the FIRST page of an open (the `/ws` bundle or its HTTP
 * fallback). Every row costs React render plus a markdown parse even under
 * `content-visibility: auto`, and only the last 6-10 are on screen: profiled
 * at 306 ms of JS for a 50-row open on the phone. The page above can load
 * while idle but stays off the screen until the reader scrolls towards it.
 */
const FIRST_HISTORY_PAGE = 20;
/** A backward page showing fewer readable rows than this is "thin": see loadEarlier. */
const EARLIER_THIN_PAGE = 4;
/**
 * How long to let the history request run before painting the cached tail.
 *
 * Chosen to be longer than a healthy round trip (measured ~28ms on loopback,
 * and the daemon does no child spawn on this path) and shorter than the point
 * at which an empty screen reads as broken. Under it the authoritative page
 * wins and the transcript is written exactly once; over it the user sees the
 * conversation they were just in instead of nothing.
 *
 * The timer is a HINT, never the guard: `openSession` clears it the instant
 * the fetch settles and latches WHAT is on screen, so a throttled, starved or
 * already-fired timer can never write over fresh data.
 */
const OPTIMISTIC_TAIL_DELAY_MS = 180;
/**
 * In-memory transcript cap. The phone holds a WINDOW into the session file,
 * not the file: past this many messages the far end is evicted (reloadable
 * top pages via cursor, counted bottom drops for the jump pill) and refetched
 * on demand. 400 turns × the 15k render clamp ≈ 6 MB text worst case; the
 * daemon pages any evicted span back in ~1 ms (docs/internals/performance.md F4).
 */
const MAX_WINDOW_MESSAGES = 400;
/**
 * The cap when omp runs on this phone (`isPhoneMode`): the WebView then shares
 * RAM with the proot guest and its omp children, and the low-memory killer
 * takes the whole app. Every held message stays MOUNTED (rows are
 * `content-visibility:auto`, not virtualized), so DOM, fibers and markdown
 * trees scale with this number; their text alone measured 0.8-2.4 MB for the
 * worst 400-message window of real phone-harness sessions vs 0.4-1.6 MB for
 * 200. 200 messages is still four 50-entry history pages of scrollback; the
 * rest pages back in by cursor exactly as above.
 */
const PHONE_MODE_WINDOW_MESSAGES = 200;
/**
 * How tall the held window should render, in screens, before the cap sheds its
 * far end, and how far the cap may stretch to get there (see `windowCap`).
 */
const WINDOW_TARGET_SCREENS = 6;
const WINDOW_STRETCH_MAX = 4;

/** The transcript scroller as it stands. */
interface ViewportMetrics {
  scrollHeight: number;
  clientHeight: number;
  /** The reader is at the end for what comes next, and not among older rows. */
  awaitsNewest: boolean;
  /** The saved entries nearest its top and bottom edge, and whether its bottom is the end of what is held. */
  onScreen(): { first?: string; last?: string; atEnd: boolean };
}
const HISTORY_MAX_PAGE = 200;
/** Pages a Timeline tap may load to reach an older turn (thin pages widen to HISTORY_MAX_PAGE entries). */
const REVEAL_MAX_PAGES = 20;
/** Outcome of `revealEntry`. */
export type RevealResult = "revealed" | "off-branch" | "unreachable";
/** Floor between forward catch-ups, so bursts of poll frames cost one fetch. */
const CATCH_UP_COOLDOWN_MS = 1_500;
/** Forward pages (200 entries each) read to close a gap; past them the tail is seeded afresh. */
const CATCH_UP_PAGES = 5;
/** Heartbeat is 20s; treat three missed beats as a dead socket. */
const STALE_SOCKET_MS = 45_000;
const WATCHDOG_TICK_MS = 15_000;
/**
 * Flush cadence when the tab is hidden and animation frames stop firing.
 * Nothing is painted while hidden, yet every flush still publishes the live
 * message and re-renders/re-parses its markdown. 64 ms kept a backgrounded
 * WebView rendering ~15 times a second for a whole turn; once a second keeps
 * state reasonably fresh, terminal events drain synchronously, and `onVisible`
 * flushes the remainder at once.
 */
const HIDDEN_FLUSH_MS = 1_000;
/** Visible but without requestAnimationFrame (non-browser hosts): one frame. */
const FRAME_FALLBACK_FLUSH_MS = 64;
/**
 * Visible-only liveness probe for a socket stuck in a state the watchdog
 * skips. It used to run while hidden too and reopened sockets from the
 * background every 30 s; visible resume already reconnects, so a hidden page
 * now reconnects nothing.
 */
const LIVENESS_PROBE_MS = 30_000;
/**
 * A socket still CONNECTING after this long is closed and retried. A hung
 * handshake (packets dropped, nothing refused) used to sit in "connecting"
 * for 75 s with no sign of trouble anywhere on screen.
 */
const HANDSHAKE_TIMEOUT_MS = 8_000;
/** The heartbeat is 20 s; a frame later than this is a reason to ask the link. */
const SUSPICIOUS_SILENCE_MS = 25_000;
const SUSPICION_TICK_MS = 5_000;
/** A person acting on a chat that has been silent this long makes the app check the link first. */
const ACTIVITY_SILENCE_MS = 8_000;
/** With `/ws/sessions` down and no list of chats on screen, the listing is polled this many times less often. */
const GLANCE_POLL_SCALE = 3;
/** 5-strike ejection threshold. */
const MAX_CONSECUTIVE_FAILURES = 5;
/**
 * The one-second ticker asks how sent messages stand: every second only for
 * those the computer may not have. The socket tells when there is news of the
 * rest, and a look every this many ticks is in case that got lost. Until then
 * each message was asked for every second until its turn ended, and on Android
 * scheduled a job each time.
 */
const RECEIPT_CHECK_TICKS = 30;
/** The computer writes an outcome down up to a second after it told of the end, so a few ticks ask again. */
const OUTCOME_TICKS = 3;
/** An unconfirmed message the computer still does not know after this long is no longer asked for every second. */
const UNCONFIRMED_ASK_MS = 60_000;
/** Give the initial bundle one cellular RTT before falling back to HTTP. */
const BUNDLE_HISTORY_FALLBACK_MS = 1_500;
/** A real background suspend can leave Android's OPEN socket half-alive. */
const FOREGROUND_REVALIDATE_MS = 3_000;

/** The wire carries byte offsets as numbers or numeric strings. */
function normalizeOffset(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isNetworkError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  const lower = msg.toLowerCase();
  return (
    lower.includes("network") ||
    lower.includes("failed to fetch") ||
    lower.includes("load failed") ||
    lower.includes("fetch failed") ||
    msg.includes("TypeError") ||
    lower.includes("timed out") ||
    lower.includes("timeout")
  );
}
/** Hears one `bash_output` frame: a run's id and its new output. */
export type BashOutputListener = (runId: string, text: string) => void;
export interface ClientDiagnostics {
  releaseId: string;
  protocolVersion: number;
  serverProtocolVersion: number | null;
  serverMinClientProtocolVersion: number | null;
  connection: string;
  offline: boolean;
  session: { present: boolean; id: string | null };
  lastFrameAt: number | null;
  heartbeatAt: number | null;
  serverReleaseId: string | null;
  authRejected: boolean;
  outbox: OutboxDiagnostics;
  receipts: { count: number; states: Record<string, number> };
}

export interface UpdateSafetyStatus {
  loadedReleaseId: string;
  serverReleaseId: string | null;
  protocolVersion: number;
  serverProtocolVersion: number | null;
  serverMinClientProtocolVersion: number | null;
  compatible: boolean;
  updateAvailable: boolean;
  pendingWork: boolean;
  pendingSessionPath: string | null;
}

const CLIENT_PROTOCOL_VERSION: number = import.meta.env.VITE_PROTOCOL_VERSION;
const LOADED_RELEASE_ID =
  typeof import.meta !== "undefined" &&
    typeof import.meta.env?.VITE_RELEASE_ID === "string" &&
    import.meta.env.VITE_RELEASE_ID.trim()
    ? import.meta.env.VITE_RELEASE_ID.trim()
    : "dev";

function opaqueSessionId(path: string | null): string | null {
  if (!path) return null;
  let hash = 2166136261;
  for (let i = 0; i < path.length; i++) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Monotonic ingress ordering, for old daemons without revisioned authority and
 * for telling a restarted daemon from a late frame of the one it replaced.
 * Shared by every controller, as the store that compares it is: counting from
 * zero again after pairing again, a new controller's first thousands of frames
 * read as older than the last daemon's, so chats opened late and never showed
 * that they were working.
 */
let stateIngressSequence = 0;

export class OmpSessionController {
  private readonly store: OmpStoreApi;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly queueNamespace: string;
  private readonly cacheNamespace: string;
  /** This computer's notification inbox for this credential; started by the app, stopped on dispose. */
  readonly notificationInbox: NotificationInbox;
  private socket: WebSocket | null = null;
  private activeSession: string | null = null;
  /** Sessions whose journal replay is running; one loop per namespace and session. */
  private readonly queueRecoveryInFlight = new Set<string>();
  /** Viewport edge the reader sits at. Eviction always drops the FAR end:
   * oldest pages while at the live edge, newest while scrolled up. Reported
   * by the chat scroll listener; defaults true (open lands at the bottom). */
  private atBottom = true;
  /** The reader is in the lower half of the held window: the oldest end is the far one. */
  private lowerHalf = true;
  /** A forward read across the dropped bottom span is running (loadLater). */
  private laterInFlight = false;
  /** Transcript window cap, fixed per controller (see PHONE_MODE_WINDOW_MESSAGES). */
  private readonly windowMessages = isPhoneMode() ? PHONE_MODE_WINDOW_MESSAGES : MAX_WINDOW_MESSAGES;
  /** Last text-only prompt per the double-tap backstop (session, text, ms). */
  private lastSend: { sessionPath: string; text: string; at: number } | null =
    null;
  private generation = 0;
  private timing?: PromptTiming;
  get promptTiming(): PromptTiming {
    return (this.timing ??= new PromptTiming());
  }
  /**
   * The open socket's bundle has not come yet. It names the chat's writer, and
   * only then is that writer's state read: asked for as the socket opened, it
   * was read again as soon as the bundle told who had answered.
   */
  private seedOwed = false;
  private queueSeedTicket: object | null = null;
  /** The latest that omp can have told of the queue shown, on this phone's clock. What the computer got since is not in it. */
  private queueAsOf = 0;
  private todoSeedTicket: object | null = null;
  private todoJournalEntry: string | undefined;
  /** Live feedback can advance without changing the session authority revision. */
  private feedbackIngressSequence = 0;
  private feedbackResetSequence = 0;
  /** A terminal boundary also closes questions this client never saw. */
  private dialogLifecycleSequence = 0;
  private modelEntryAt = 0;
  private thinkingEntryAt = 0;
  private fallbackEntryAt = 0;
  private configurationPending = false;
  private titleEntryAt = 0;
  /** Timestamp of the newest `mode_change` adopted (plan-state.ts); same rule as `modelEntryAt`. */
  private planEntryAt = 0;
  /** A `plan_mode` reply is newer than anything above the tail, so backward pages cannot override it. */
  private planFromReply = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private handshakeTimer: number | null = null;
  private responseChain: string | null = null;
  /** The user message omp has begun to take, until its end is heard too. */
  private hearing: string | null = null;
  /** Live replies that named neither themselves nor their start. */
  private unnamedReplies = 0;
  private streamDisplay: StreamDisplay | null = null;
  // Exact comparison proof; raw coordinates and display boundaries live together.
  private streamRawText: string | null = null;
  private pendingDeltas: PendingDelta[] = [];
  private flushHandle: number | null = null;
  private flushKind: "raf" | "timer" | null = null;
  private disposed = false;

  private sessionsListingScope = normalizeSessionListingScope({});
  private sessionsListingGeneration = 0;
  private sessionsListingLifetime = 0;
  private readonly sessionsPageCache = new Map<string, CachedSessionListingPage>();
  // Drawer searches must not evict the main list's page/cursor retention proof.
  private readonly switcherPageCache = new Map<string, CachedSessionListingPage>();
  private sessionsTimer: number | null = null;
  /** The pending wake-up only checks on a healthy socket; it is not the poll of a missing one. */
  private sessionsPollRelaxed = false;
  private firstPage: HeldListingPage | null = null;
  /** The computer has a newer listing than `firstPage` and reading it has not worked yet. */
  private listingOwed = false;
  /** The page the daemon last said it could not start from. */
  private refusedEtag: string | null = null;
  /** Lists of chats on screen (see `browseSessions`). */
  private listsOnScreen = 0;
  /** Chats shown outside a list, and what to do when the computer no longer has one. */
  private readonly keptRows = new Map<string, () => void>();
  /** Chats asked for by name because the first page does not reach them. */
  private pinnedRows: string[] = [];
  private sessionsSocket: WebSocket | null = null;
  private sessionsLastFrameAt = 0;
  /** The app was on screen and without a listing socket for a while, so missed what one tells. */
  private sessionsSocketLost = false;
  private sessionsLive = false;
  /**
   * This device's clock minus the daemon's, from the newest stamped activity
   * frame (0 until one arrives). Transcript timestamps are written on the
   * laptop; add this to compare them with the phone's `Date.now()`.
   */
  private clockShift = 0;
  private dialledAt = 0;
  private sessionsReconnectTimer: number | null = null;
  /** Consecutive sessions-socket closes without a frame; drives the backoff. */
  private sessionsReconnectAttempt = 0;
  private sessionsRefreshGeneration = 0;
  private readonly sessionsInFlight = new Map<string, { generation: number; promise: Promise<void> }>();
  private sessionsCacheHydrated = false;
  private sessionsPollIntervalMs = 3_000;
  private earlierInFlight = false;
  // One speculative page, never a second transcript. The same byte offset can
  // name a different branch after a rewind, or a different visit after Back.
  private earlierPrefetch: {
    path: string;
    generation: number;
    cursor: number;
    page: Promise<OmpHistoryPage | null>;
  } | null = null;
  /** A second reveal can share the backward read already in flight. */
  private earlierFinished: Promise<void> | null = null;
  /** Temporary oldest-preserving window, released by the caller after landing. */
  private revealWindow: {
    entryId: string;
    sessionPath: string;
    generation: number;
    shouldApply: () => boolean;
  } | null = null;
  /** Entries per backward page; widens while pages come back thin (see loadEarlier). */
  private earlierLimit = HISTORY_PAGE;
  private catchUpInFlight = false;
  private historyAbort = new AbortController();
  private lastCatchUpAt = 0;
  /**
   * A `resync` or `poll` that could not run yet: another catch-up was in
   * flight (its page may predate what the frame reports) or the cooldown was
   * on. Both frames mean the socket lost something only a fetch restores, and
   * refusing one used to DROP it: a resync that met an in-flight catch-up left
   * that older page's "running" standing after the turn had ended, and a poll
   * inside the cooldown left the jumped-over entries missing until some
   * unrelated catch-up happened to run. Deferred now, never dropped.
   */
  private catchUpOwed: "resync" | "poll" | null = null;
  private catchUpTimer: number | null = null;
  /**
   * Tail of the in-order inbound frame queue; null when nothing is decoding.
   *
   * INVARIANT: socket frames are handled in ARRIVAL order. Frames at or above
   * the daemon's `ws_deflate_min` (4 KB) arrive as raw-deflate binary and
   * decode asynchronously, while small frames are text and parse at once.
   * Handling each as it became ready meant a text frame always overtook the
   * binary frame before it (measured in Chromium: the decode finishes after
   * the next message task, every time). The open or reconnect bundle, a
   * snapshot saying the turn runs, was applied AFTER the `agent_end` and idle
   * `activity` queued behind it; a lagging client's full message snapshot was
   * applied after the delta built on it, and that text was gone from the live
   * reply. Decodes still run concurrently; only their handling waits its
   * turn, and a text frame with nothing queued ahead keeps the direct path.
   */
  private inbound: Promise<void> | null = null;
  private lastFrameAt = 0;
  // Disposers from `startVisibleInterval`: a hidden page arms none of these.
  private watchdogTimer: (() => void) | null = null;
  private livenessProbe: (() => void) | null = null;
  private suspicionTimer: (() => void) | null = null;
  /** The `lastFrameAt` value already probed, so one silence costs one probe. */
  private probedSilenceAt = 0;
  private unsubscribeLink: (() => void) | null = null;
  private unsubscribePerformance: (() => void) | null = null;
  private performanceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Whether the open socket asked for the lean stream (Settings → Performance), to tell when a change needs a new one. */
  private socketLean = false;
  private offlineTicker: (() => void) | null = null;
  private reconcilingReceipts = false;
  private outcomeTicks = 0;
  private maintainingPendingSends = false;
  private visibilityBound = false;
  private consecutiveFailures = 0;
  private serverReleaseId: string | null = null;
  private serverProtocolVersion: number | null = null;
  private serverMinClientProtocolVersion: number | null = null;
  private heartbeatAt: number | null = null;
  private updateBannerShown = false;
  private openingHistory: OpeningHistoryPage | null = null;
  private hiddenAt: number | null = null;
  private networkChangedWhileHidden = false;
  private revalidatedWhileHidden = false;
  // Missed history remains pending until a successful read covers its version:
  // healthy socket heartbeats do not prove a failed resync recovered anything.
  private resyncPending = false;
  private resyncVersion = 0;
  /** One automatic retry per recovery burst; exhaustion keeps the error/debt. */
  private resyncRetryUsed = false;
  private readonly onVisible = () => {
    if (document.visibilityState === "hidden") {
      if (this.hiddenAt === null) {
        this.hiddenAt = Date.now();
        this.networkChangedWhileHidden = false;
        this.revalidatedWhileHidden = false;
      }
      this.promptTiming.reset();
      this.reportVisibility();
      if (this.activeSession) {
        this.resyncPending = true;
        this.resyncVersion++;
      }
      this.pauseSessionsPoll();
      if (this.sessionsReconnectTimer !== null) window.clearTimeout(this.sessionsReconnectTimer);
      this.sessionsReconnectTimer = null;
      // Nobody sees the list now, and each row pushed would wake the phone.
      this.closeSessionsSocket();
      this.saveFirstPage();
      if (this.catchUpTimer !== null) window.clearTimeout(this.catchUpTimer);
      this.catchUpTimer = null;
      return;
    }
    this.resyncRetryUsed = false;
    void this.maintainLocalPendingSends();
    const hiddenAt = this.hiddenAt;
    const hiddenForMs = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    const networkChanged = this.networkChangedWhileHidden;
    const revalidatedWhileHidden = this.revalidatedWhileHidden;
    this.hiddenAt = null;
    this.networkChangedWhileHidden = false;
    this.revalidatedWhileHidden = false;

    this.reportVisibility();
    this.syncOffline();
    this.flushHiddenStreamNow();
    void this.flushQueue();
    // Turns of other chats can have ended since. On Android the line above asks.
    if (!usesNativeOutbox()) void this.reconcileReceipts();
    // Focus alone also comes here, with the socket still up.
    if (this.listingOwed || !this.isSessionsSocketOpen()) void this.refreshSessions();

    const stale =
      this.activeSession !== null &&
      Date.now() - this.lastFrameAt >= STALE_SOCKET_MS;
    const forceReconnect =
      stale ||
      (!revalidatedWhileHidden &&
        (hiddenForMs >= FOREGROUND_REVALIDATE_MS || networkChanged));
    if (this.sessionsLive)
      this.connectSessionsSocket(forceReconnect || Date.now() - this.sessionsLastFrameAt >= STALE_SOCKET_MS);
    this.scheduleSessionsPoll();
    if (forceReconnect) {
      this.cancelReconnect();
      this.lastCatchUpAt = 0;
    }
    // A short app switch is harmless; longer hides and network changes can
    // leave a readyState-OPEN socket that will never deliver another frame.
    // Foreground recovery gets one attempt even after the five-failure gate.
    this.reviveSocket(forceReconnect, true);
    void this.catchUpWithResult(
      this.resyncPending ? "resync" : forceReconnect ? "visible-resume" : "visible",
    ).then((recovered) => {
      if (recovered) this.reviveSocket(false, true);
    });
  };
  private readonly onOnline = () => {
    this.resyncRetryUsed = false;
    if (document.visibilityState === "hidden")
      this.revalidatedWhileHidden = true;
    this.syncOffline();
    void this.flushQueue();
    this.cancelReconnect();
    this.lastCatchUpAt = 0;
    this.reviveSocket(true, true);
    void this.catchUpWithResult("online").then((recovered) => {
      if (recovered) this.reviveSocket(false, true);
    });
    void this.refreshSessions();
    if (this.sessionsLive) this.connectSessionsSocket(true);
  };
  private readonly onOffline = () => {
    if (document.visibilityState === "hidden")
      this.networkChangedWhileHidden = true;
    this.syncOffline();
    const opening = this.openingHistory;
    if (opening && !opening.pageApplied)
      this.startInitialHistoryFallback(opening);
  };
  constructor(
    store: OmpStoreApi,
    token: string,
    baseUrl = window.location.origin,
  ) {
    this.store = store;
    setTelemetryStore(store);
    this.token = token;
    this.baseUrl = baseUrl.replace(/\/$/, "");
    setLinkOrigin(this.baseUrl);
    this.queueNamespace = offlineQueueNamespaceForCredential(token);
    this.cacheNamespace = this.queueNamespace;
    const inboxApi = new DaemonApi(token, this.baseUrl);
    this.notificationInbox = new NotificationInbox({
      api: {
        list: () => inboxApi.notifications(),
        ack: (body) => inboxApi.ackNotifications(body),
        role: () => inboxApi.deviceRole(),
      },
      storage: browserInboxStorage(this.queueNamespace),
      isPushed: () => this.isSessionsSocketOpen(),
      // Best effort: the list in the app is right either way.
      onSnapshot: (inbox) => void closeSettledNotifications(inbox).catch(() => undefined),
    });
    setOfflineQueueNamespace(this.queueNamespace);
    setOfflineCacheNamespace(this.cacheNamespace);
    this.bindVisibility();
    this.syncOffline();
    this.syncQueuedCount();
    this.startOfflineTicker();
  }

  private checkHeartbeatVersion(
    served: string,
    protocolVersion?: number,
    minClientProtocolVersion?: number,
  ): void {
    const trimmed = served.trim();
    if (trimmed) this.serverReleaseId = trimmed;
    this.serverProtocolVersion = protocolVersion ?? null;
    this.serverMinClientProtocolVersion = minClientProtocolVersion ?? null;
    // Two different faults share the banner. `min > CLIENT`: THIS app is older
    // than the computer allows, so the computer is fine and the app updates.
    // Anything else out of range (or no protocol fields at all): the computer
    // is older than this app. Telling someone to update their computer for the
    // first sent them to fix the wrong machine.
    const appTooOld = minClientProtocolVersion !== undefined && minClientProtocolVersion > CLIENT_PROTOCOL_VERSION;
    const computerTooOld = protocolVersion === undefined || minClientProtocolVersion === undefined || protocolVersion < CLIENT_PROTOCOL_VERSION;
    if (appTooOld && !isPhoneMode()) {
      this.updateBannerShown = true;
      showBanner("This app needs an update to keep sending safely.", "warn", {
        label: "Update",
        onClick: () => { window.dispatchEvent(new Event("app:update-now")); },
      });
      return;
    }
    if (appTooOld || computerTooOld) {
      this.updateBannerShown = true;
      showBanner(appTooOld
        ? "Update the Android app to keep sending safely."
        : "Update omp-pulse on your computer to keep sending safely.", "warn", {
        label: "Update guide",
        onClick: () => {
          window.open(appTooOld
            ? "https://github.com/JulianCodespoti/omp-pulse/blob/main/docs/user/phone-mode.md#getting-the-app-and-updates"
            : "https://github.com/JulianCodespoti/omp-pulse#on-your-computer", "_blank", "noopener,noreferrer");
        },
      });
      return;
    }
    if (trimmed && trimmed !== LOADED_RELEASE_ID && !this.updateBannerShown) {
      this.updateBannerShown = true;
      showBanner("A new version is ready.", "info", {
        // Applies the new build here and now; Settings › About calls the same function.
        label: "Update",
        onClick: () => { window.dispatchEvent(new Event("app:update-now")); },
      });
    }
  }

  getDiagnostics(): ClientDiagnostics {
    const outbox = getOutboxDiagnostics(this.queueNamespace);
    return {
      releaseId: LOADED_RELEASE_ID,
      protocolVersion: CLIENT_PROTOCOL_VERSION,
      serverProtocolVersion: this.serverProtocolVersion,
      serverMinClientProtocolVersion: this.serverMinClientProtocolVersion,
      connection: this.store.getState().connection,
      offline: this.store.getState().offline,
      session: {
        present: this.activeSession !== null,
        id: opaqueSessionId(this.activeSession),
      },
      lastFrameAt: this.lastFrameAt || null,
      heartbeatAt: this.heartbeatAt,
      serverReleaseId: this.serverReleaseId,
      authRejected: this.store.getState().authRejected,
      outbox,
      receipts: { count: outbox.count, states: outbox.states },
    };
  }
  getUpdateSafety(): UpdateSafetyStatus {
    // What the computer has runs there, and its receipt is found again after a reload.
    const pendingSessionPath = pendingAll(this.queueNamespace).find(isPendingIntent)?.sessionPath ?? null;
    return {
      loadedReleaseId: LOADED_RELEASE_ID,
      serverReleaseId: this.serverReleaseId,
      protocolVersion: CLIENT_PROTOCOL_VERSION,
      serverProtocolVersion: this.serverProtocolVersion,
      serverMinClientProtocolVersion: this.serverMinClientProtocolVersion,
      compatible:
        this.serverProtocolVersion !== null &&
        this.serverProtocolVersion >= CLIENT_PROTOCOL_VERSION &&
        this.serverMinClientProtocolVersion !== null &&
        this.serverMinClientProtocolVersion <= CLIENT_PROTOCOL_VERSION,
      updateAvailable: this.updateBannerShown,
      pendingWork: pendingSessionPath !== null,
      pendingSessionPath,
    };
  }

  async clearCachedHistory(): Promise<void> {
    await clearAllCachedHistory(this.cacheNamespace);
  }
  /** Durably flush local editor state before a client update can reload the page. */
  async prepareForUpdate(): Promise<void> {
    await prepareForReload();
  }
  async preparePairingRepair() {
    await prepareForReload();
    return capturePairingRecovery(this.queueNamespace);
  }
  fencePairingReplacement(credential: string): void {
    if (credential && credential !== this.token && readPairingToken() === credential) {
      // This is the replacement's actual scope, never an alias for old work.
      // It also invalidates old background/composer delivery while native acks.
      setOfflineQueueNamespace(offlineQueueNamespaceForCredential(credential));
    }
  }
  private authenticationGeneration = 0;
  private rejectedGeneration: number | null = null;
  private pairingRepair = false;
  beginPairingRepair(): () => void {
    this.pairingRepair = true;
    ++this.authenticationGeneration;
    this.rejectedGeneration = null;
    this.store.getState().setAuthRejected(false);
    return () => {
      this.pairingRepair = false;
      ++this.authenticationGeneration;
      this.rejectedGeneration = null;
    };
  }
  rejectedCurrentCredential(credential: string): boolean {
    return credential === this.token && this.rejectedGeneration === this.authenticationGeneration;
  }

  async clearOutbox(): Promise<void> {
    await clearOutboxAsync(undefined, this.queueNamespace);
    this.syncQueuedCount();
  }
  /** Clear all phone-only state without touching desktop session files. */
  async clearOfflineData(): Promise<void> {
    clearAllDrafts(this.queueNamespace);
    clearNewSessionDraftMemory(this.queueNamespace);
    clearExtensionDrafts(this.queueNamespace);
    clearReviewNotes(this.queueNamespace);
    clearFileDraftMemory(this.queueNamespace);
    clearPromptHistory(this.queueNamespace);
    // What names a chat, a folder or a file of that computer, wherever it is kept.
    forgetPinsAndSeen();
    forgetImageSizes();
    forgetMadeFiles();
    stopWatching();
    for (const key of [DIRP_LAST_KEY, DIRP_HOME_KEY]) writeBrowserPreference(key, null);
    this.notificationInbox.clearLocal();
    await Promise.all([
      clearOfflineHistory(this.cacheNamespace),
      clearResourceCache(this.cacheNamespace),
      clearOutboxAsync(undefined, this.queueNamespace),
      clearAttachmentDrafts(this.queueNamespace),
      clearPairingRecovery(this.queueNamespace),
    ]);
    this.syncQueuedCount();
  }

  private get transcript(): TranscriptRecord {
    return this.store.getState().transcript;
  }
  getStore(): OmpStoreApi {
    return this.store;
  }

  /** Terminal-sheet live output listeners; see `onBashOutput`. */
  private readonly bashOutputListeners = new Set<BashOutputListener>();

  /**
   * Hear the open session's `bash_output` frames: new output from a running
   * Terminal-sheet command, keyed by the `runId` it was started with. Live
   * only; the command's reply carries the whole output. Returns unsubscribe.
   */
  readonly onBashOutput = (listener: BashOutputListener): (() => void) => {
    this.bashOutputListeners.add(listener);
    return () => {
      this.bashOutputListeners.delete(listener);
    };
  };

  /** Side questions (`/btw`) for the open session; see runtime/btw.ts. */
  private readonly btwStore: BtwStore = createBtwStore();

  getBtwStore(): BtwStore {
    return this.btwStore;
  }

  /**
   * The platform's connectivity HINT. Never a gate: Android WebView reports
   * `navigator.onLine === false` whenever Android has no validated internet
   * route, which says nothing about a daemon reached over the tailnet or the
   * LAN. Treating it as the truth refused to open any socket, overrode a
   * socket that had just opened, and parked every prompt in the outbox, so
   * every conversation read "offline" while the list and history loaded fine
   * over HTTP (the daemon logged `clients=0` for chats the user was in).
   * Connection state comes from what actually happened on the wire.
   */
  private platformOffline(): boolean {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  private socketOpen(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private syncOffline(): void {
    // Offline only when the hint says so AND nothing is actually connected.
    const offline = this.platformOffline() && !this.socketOpen();
    const state = this.store.getState();
    state.setOffline(offline);
    if (offline) {
      if (this.activeSession) state.setConnection("offline");
    } else if (state.connection === "offline") {
      state.setConnection(
        this.socketOpen() ? "open" : this.activeSession ? "reconnecting" : "closed",
      );
    }
  }
  private async ensureReceiptProtocol(): Promise<void> {
    const data = await this.request<JsonObject>("/api/version");
    const protocolVersion =
      typeof data.protocolVersion === "number" ? data.protocolVersion : null;
    const minClientProtocolVersion =
      typeof data.minClientProtocolVersion === "number"
        ? data.minClientProtocolVersion
        : null;
    this.checkHeartbeatVersion(
      typeof data.releaseId === "string" ? data.releaseId : "",
      protocolVersion ?? undefined,
      minClientProtocolVersion ?? undefined,
    );
    if (
      protocolVersion === null ||
      minClientProtocolVersion === null ||
      protocolVersion < CLIENT_PROTOCOL_VERSION ||
      minClientProtocolVersion > CLIENT_PROTOCOL_VERSION ||
      !Array.isArray(data.capabilities) ||
      !data.capabilities.every(capability => typeof capability === "string") ||
      !data.capabilities.includes(RECEIPT_BINDING_CAPABILITY)
    ) {
      throw new Error("Daemon does not support command receipts safely");
    }
  }

  private syncQueuedCount(): void {
    const path = this.activeSession;
    const count = path
      ? pending(path, this.queueNamespace).length
      : queuedCount(undefined, this.queueNamespace);
    this.store.getState().setQueuedCount(count);
  }

  private async flushQueue(): Promise<void> {
    const namespace = this.queueNamespace;
    const scope = this.getReceiptScope();
    const queueCurrent = captureQueueScope(namespace);
    const isCurrent = () => Boolean(scope) && queueCurrent() && scope === this.getReceiptScope();
    await flush(
      async (entry: QueuedPrompt, signal: AbortSignal) => {
        try {
          await this.ensureReceiptProtocol();
        } catch (error) {
          throw new UndispatchedError(error);
        }
        const images = await getImages(entry.commandId, namespace);
        await assertDispatchCurrent(entry, namespace, isCurrent);
        const data = await this.request<JsonObject>("/api/prompt", {
          method: "POST",
          signal,
          body: JSON.stringify({
            commandId: entry.commandId,
            sessionPath: entry.sessionPath,
            text: entry.text,
            ...(images.length > 0 ? { images } : {}),
            ...(entry.delivery ? { delivery: entry.delivery } : {}),
          }),
        });
        const response = validateBoundReceiptResponse(data, entry);
        this.promptTiming.receipt(entry.commandId, !["failed", "uncertain"].includes(response.receipt.state));
        return response;
      },
      {
        namespace,
        isCurrent,
        isTransient: (error) => isNetworkError(error),
        onDropped: (entry) => {
          // A failed send is shown once, by its "Not sent" bubble; only an
          // unconfirmed delivery (no failure to retry) needs the banner too.
          if (entry.state === "uncertain") {
            this.store.getState().setError(UNCERTAIN_SEND_TOAST);
          }
          this.syncQueuedCount();
        },
      },
    );
    this.syncQueuedCount();
  }

  private async maintainLocalPendingSends(): Promise<void> {
    if (this.maintainingPendingSends || usesNativeOutbox()) return;
    const namespace = this.queueNamespace;
    const scope = this.getReceiptScope();
    const generation = this.generation;
    const queueCurrent = captureQueueScope(namespace);
    const isCurrent = () => Boolean(scope) && queueCurrent() && scope === this.getReceiptScope() && generation === this.generation;
    if (!isCurrent()) return;
    this.maintainingPendingSends = true;
    try {
      await maintainPendingSends(namespace, isCurrent);
      if (isCurrent()) this.syncQueuedCount();
    } catch {
      if (isCurrent()) this.store.getState().setError("Local send status couldn't be updated. Your saved prompt was kept.");
    } finally {
      this.maintainingPendingSends = false;
    }
  }

  /** Ask the computer how unfinished sends stand; `onlyUnsure`: those it may not have. */
  private async reconcileReceipts(sessionPath?: string, onlyUnsure = false): Promise<void> {
    const open = pendingAll(this.queueNamespace).filter((entry) => (!sessionPath || entry.sessionPath === sessionPath)
      && (!onlyUnsure || entry.state === "saved" || entry.state === "dispatching"
        || entry.state === "uncertain" && Date.now() - entry.updatedAt < UNCONFIRMED_ASK_MS));
    if (open.length === 0) return;
    if (usesNativeOutbox()) {
      await this.flushQueue();
      return;
    }
    if (this.reconcilingReceipts) {
      // The answer on its way can be older than the news this was called for.
      if (!onlyUnsure) this.outcomeTicks ||= 1;
      return;
    }
    // Nobody but this phone knows of one that was never sent.
    const candidates = open.filter((entry) => entry.state !== "saved");
    if (candidates.length === 0) return;
    this.reconcilingReceipts = true;
    const namespace = this.queueNamespace;
    const scope = this.getReceiptScope();
    const generation = this.generation;
    const queueCurrent = captureQueueScope(namespace);
    const isCurrent = () => Boolean(scope) && queueCurrent() && scope === this.getReceiptScope() && generation === this.generation;
    try {
      for (const entry of candidates) {
        try {
          if (!isCurrent()) break;
          const response = await this.getReceipt(entry);
          if (response) await applyReceipt(entry, response, namespace, isCurrent);
          else if (entry.state === "uncertain" && isCurrent()) this.store.getState().noteNeverArrived(entry.commandId);
        } catch {
          // Keep the existing state. An unavailable reconciliation route is not
          // evidence that the command failed or should be replayed.
        }
      }
      this.syncQueuedCount();
    } finally {
      this.reconcilingReceipts = false;
    }
  }

  /** Stable local intent snapshot; presentation must not infer IDs from transcript text. */
  getSavedPrompts(): readonly QueuedPrompt[] {
    return getOutboxSnapshot(this.queueNamespace);
  }

  /** Phone clock minus the computer's, as of the latest daemon frame (0 before
   * any). Transcript timestamps are the computer's; add this to compare them
   * with this device's. */
  getClockShift(): number {
    return this.clockShift;
  }

  getReceiptScope(): string {
    return !this.disposed && this.queueNamespace === getOfflineQueueNamespace()
      ? JSON.stringify([this.baseUrl, this.queueNamespace]) : "";
  }

  /** On-demand observation only, including native mode: never wake or mutate delivery. */
  async inspectCommandReceipt(intent: QueuedPrompt, previous?: ReceiptResponse): Promise<ReceiptResponse | null> {
    const scope = this.getReceiptScope();
    const generation = this.generation;
    const isCurrent = captureQueueScope(this.queueNamespace);
    const retained = () => this.getSavedPrompts().find(entry => sameQueuedIntent(entry, intent));
    if (!scope || !retained()) throw new Error("Send details are no longer in the current scope");
    const response = await this.getReceipt(intent);
    const current = retained();
    if (!isCurrent() || scope !== this.getReceiptScope() || generation !== this.generation || !current)
      throw new Error("Send details scope changed");
    if (!response) return null;
    // Observation is read-only, but must respect evidence established during its GET.
    validateBoundReceiptResponse(response, current);
    if (previous) validateBoundReceiptResponse(response, {
      ...current, receipt: previous.receipt, receiptBinding: previous.receiptBinding,
    });
    return response;
  }

  private async getReceipt(intent: QueuedPrompt): Promise<ReceiptResponse | null> {
    retainedReceiptBinding(intent);
    const response = await this.fetchAuthed(
      `/api/receipts/${encodeURIComponent(intent.commandId)}?session=${encodeURIComponent(intent.sessionPath)}`,
      { method: "GET", cache: "no-store" },
    );
    if (response.status === 404) {
      await consumeReceiptAbsenceBody(response);
      return null;
    }
    if (!response.ok) throw new Error(await this.failureDetail(response));
    return validateBoundReceiptResponse(await response.json(), intent);
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
  }

  private recordFailure(): boolean {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      this.store
        .getState()
        .setError("Connection lost — session no longer available");
      // An open socket is still delivering frames; only a dead one is an
      // error, and it stays armed (scheduleReconnect slows down past the gate
      // instead of giving up).
      if (!this.socketOpen()) {
        this.store.getState().setConnection("error");
        if (!this.socket && this.activeSession)
          this.scheduleReconnect(this.generation, this.activeSession);
      }
      return true;
    }
    return false;
  }

  /**
   * Read one credential-scoped snapshot before the first network revalidation,
   * so a cold sessions screen can paint rows while the daemon is still in flight.
   */
  private async hydrateSessionListFromCache(): Promise<void> {
    if (this.sessionsCacheHydrated) return;
    this.sessionsCacheHydrated = true;
    const lifetime = this.sessionsListingLifetime;
    const snapshot = await loadSessionList(this.cacheNamespace);
    if (!snapshot || !this.isSessionListingLifetimeCurrent(lifetime)) return;
    const state = this.store.getState();
    if (state.sessionsUpdatedAt !== null) return;
    this.store.setState({
      sessions: snapshot.sessions,
      sessionProjects: snapshot.projects ?? [],
      sessionsUpdatedAt: snapshot.savedAt,
    });
  }

  /**
   * A drawer read has its own scope and never installs a main-list page.
   * Disable live overlays to bound the response to one page plus the current
   * conversation; search still runs against the server's entire catalogue.
   */
  async querySwitcherSessions({
    query,
    project = null,
    currentPath,
    signal,
    isCurrent,
  }: {
    query: string;
    project?: string | null;
    currentPath: string | null;
    signal: AbortSignal;
    isCurrent: () => boolean;
  }): Promise<OmpSessionSummary[]> {
    const page = await this.querySwitcherSessionsPage({ query, project, cursor: null, currentPath, signal, isCurrent });
    return page.sessions;
  }

  async querySwitcherSessionsPage({
    query,
    project = null,
    cursor = null,
    currentPath,
    signal,
    isCurrent,
  }: {
    query: string;
    project?: string | null;
    cursor?: string | null;
    currentPath: string | null;
    signal: AbortSignal;
    isCurrent: () => boolean;
  }): Promise<OmpSessionListingPage> {
    const lifetime = this.sessionsListingLifetime;
    const current = () => this.isSessionListingLifetimeCurrent(lifetime)
      && !signal.aborted && isCurrent();
    if (!current()) throw new Error("Session listing request is no longer active");
    const scope = normalizeSessionListingScope({
      query,
      project,
      pinned: !query.trim() && !cursor && currentPath ? [currentPath] : [],
      includeLive: false,
    });
    const result = await this.fetchSessionListingPage(scope, cursor, {
      limit: scope.query || scope.project || cursor ? 30 : 12,
      cache: this.switcherPageCache,
      signal,
      isCurrent: current,
    });
    if (!current()) throw new Error("Session listing request is no longer active");
    return result.page;
  }

  /**
   * Fetch and install the first bounded page for a listing scope. ETags and
   * cached bodies are paired per exact query/pins/cursor key; an old search
   * response can never replace a newer scope.
   */
  async loadSessions(options?: SessionListingOptions): Promise<void> {
    const lifetime = this.sessionsListingLifetime;
    if (!this.isSessionListingLifetimeCurrent(lifetime)) return;
    const requested = options === undefined
      ? this.sessionsListingScope
      : normalizeSessionListingScope(options);
    if (requested.key !== this.sessionsListingScope.key) {
      this.sessionsListingScope = requested;
    }
    const scope = this.sessionsListingScope;
    this.store.getState().setSessionScope(scope.key);
    if (!this.isSessionListingLifetimeCurrent(lifetime)) return;

    const asked = this.pinnedRows.length === 0 ? scope : normalizeSessionListingScope({
      ...scope, pinned: [...scope.pinned, ...this.pinnedRows],
    });
    const pageKey = sessionListingPageKey(asked, null);
    const existing = this.sessionsInFlight.get(pageKey);
    if (existing && existing.generation === this.sessionsListingGeneration) {
      return existing.promise;
    }
    const state = this.store.getState();
    if (state.sessionsLoadingMore && state.sessionsScope === scope.key && state.sessionsNextCursor) {
      const older = this.sessionsInFlight.get(sessionListingPageKey(scope, state.sessionsNextCursor));
      if (older?.generation === this.sessionsListingGeneration) return older.promise;
    }

    const generation = ++this.sessionsListingGeneration;
    const isCurrent = () => this.isSessionListingLifetimeCurrent(lifetime)
      && this.sessionsListingGeneration === generation && this.sessionsListingScope.key === scope.key;
    const run = (async () => {
      if (!scope.query) await this.hydrateSessionListFromCache();
      if (!isCurrent()) return;

      const modelBefore = this.store.getState().sessionModel;
      const modelGeneration = this.generation;
      let result: CachedSessionListingPage;
      try {
        result = await this.fetchSessionListingPage(asked, null);
      } catch (error) {
        if (isCurrent()) this.listingOwed = true;
        throw error;
      }
      if (!isCurrent()) return;
      const changed = result !== this.firstPage?.result;
      this.installFirstPage({ scope, asked, result });
      if (!isCurrent()) return;
      if (changed && modelGeneration === this.generation
        && this.store.getState().sessionModel === modelBefore) {
        this.adoptSessionConfiguration(result.page.sessions.find(row => row.path === this.activeSession)?.sessionModel);
      }
      if (result.page.projects) this.store.getState().setSessionProjects(result.page.projects);
      if (!isCurrent()) return;
      this.store.getState().setError(null);
      if (!isCurrent()) return;
      this.saveFirstPage();
    })();
    await this.trackListingRead(pageKey, generation, run);
  }

  private async trackListingRead(pageKey: string, generation: number, run: Promise<void>): Promise<void> {
    this.sessionsInFlight.set(pageKey, { generation, promise: run });
    try {
      await run;
    } finally {
      if (this.sessionsInFlight.get(pageKey)?.promise === run) this.sessionsInFlight.delete(pageKey);
      this.listingSettled();
    }
  }

  private installFirstPage(held: HeldListingPage): void {
    const { scope, result } = held;
    const previous = this.firstPage?.scope.key === scope.key ? this.firstPage.result : null;
    this.firstPage = held;
    this.listingOwed = false;
    const current = this.store.getState();
    if (result === previous && current.sessionsUpdatedAt !== null && current.sessions.length > 0) {
      current.touchSessionsUpdatedAt();
      return;
    }
    // A copy, never the page itself: `result` is the page the next change
    // starts from. Appending the loaded archive to it made every older row
    // count as "on the previous first page", so the second changed first page
    // after a "Load more" dropped them all while keeping the deeper cursor —
    // those rows were unreachable until reload.
    const sessions = [...result.page.sessions];
    const hasOlder = previous !== null && current.sessions.length > 0
      && current.sessionsNextCursor !== previous.page.nextCursor;
    if (hasOlder) {
      const replaced = new Set([...previous.page.sessions, ...sessions].map((row) => row.path));
      sessions.push(...current.sessions.filter((row) => !replaced.has(row.path)));
    }
    current.setSessionPage(sessions, hasOlder ? current.sessionsNextCursor : result.page.nextCursor, scope.key);
  }

  /** What the next start of the app paints before the computer has answered. */
  private saveFirstPage(): void {
    if (!this.firstPage) return;
    const { scope, result: { page } } = this.firstPage;
    if (scope.query || scope.pinned.length > 0 || !scope.includeLive || scope.project) return;
    void saveSessionList(page.sessions, this.cacheNamespace, page.projects);
  }

  /** A read that can still change the list on screen is under way. */
  private readingListing(): boolean {
    for (const read of this.sessionsInFlight.values()) if (read.generation === this.sessionsListingGeneration) return true;
    return false;
  }

  /**
   * What the daemon said of the listing during a read was not applied, so say
   * now which page this phone holds: the daemon answers when that is not the
   * current one.
   */
  private listingSettled(): void {
    if (this.disposed || this.readingListing()) return;
    if (!this.listingOwed) {
      if (!this.pinKeptRows()) this.holdListing();
    } else if (this.sessionsPollRelaxed) {
      // The read failed, and the socket is well: its wake-up is too far off to try again at.
      this.scheduleSessionsPoll();
    }
  }

  /**
   * Ask by name for the chats on screen that the first page does not reach: an
   * old one opened from search, or a watched one that dropped off the end.
   * Each used to be read on its own, again with every change to the list.
   */
  private pinKeptRows(): boolean {
    const held = this.firstPage;
    if (!held || held.scope !== this.sessionsListingScope || held.scope.query || this.readingListing()) return false;
    const listed = new Set(this.store.getState().sessions.map((row) => row.path));
    const kept = new Set(this.keptRows.keys());
    if (this.activeSession) kept.add(this.activeSession);
    const missing = [...kept].filter((path) => !listed.has(path));
    const unasked = missing.filter((path) => !this.pinnedRows.includes(path));
    for (const path of missing) if (held.asked.pinned.includes(path)) this.keptRows.get(path)?.();
    if (unasked.length === 0) return false;
    this.pinnedRows = [...this.pinnedRows.filter((path) => kept.has(path)), ...unasked];
    void this.refreshSessions();
    return true;
  }

  /** Hold one chat's row in the listing while it is on screen, however old it is. `onGone`: the computer no longer has it. */
  keepRow(path: string, onGone: () => void): () => void {
    this.keptRows.set(path, onGone);
    this.pinKeptRows();
    return () => {
      if (this.keptRows.get(path) === onGone) this.keptRows.delete(path);
    };
  }

  /** Tell the daemon which page this phone holds, so it sends the rows that change (src/sessions/index/feed.rs). */
  private holdListing(): void {
    const held = this.firstPage, socket = this.sessionsSocket;
    if (!held?.result.etag || held.scope.key !== this.sessionsListingScope.key || this.readingListing()
      || !socket || socket.readyState !== WebSocket.OPEN) return;
    const { query, project, pinned, includeLive } = held.asked;
    socket.send(JSON.stringify({
      type: "listing", q: query, project, pinned, live: includeLive, limit: SESSION_PAGE_SIZE,
      etag: held.result.etag, browsing: this.listsOnScreen > 0,
    }));
  }

  /** The computer sent the rows that differ from the page held here. */
  private applyListingFrame(frame: JsonObject): void {
    // The end of a read asks again; this frame may start from either page.
    if (this.readingListing()) return;
    const held = this.firstPage;
    const change = held && held.scope.key === this.sessionsListingScope.key && held.result.etag === frame.base
      ? applyListingChange(held.result.page, frame) : null;
    if (!held || !change || typeof frame.etag !== "string") {
      this.readListingNews();
      return;
    }
    const result = { etag: frame.etag, page: change.page };
    this.ingestSessionSummaries(change.rows, this.nextStateIngressSequence());
    this.rememberSessionPage(sessionListingPageKey(held.asked, null), result);
    this.installFirstPage({ ...held, result });
    this.adoptSessionConfiguration(change.rows.find((row) => row.path === this.activeSession)?.sessionModel);
    const { projects } = change.page;
    if (projects && projects !== held.result.page.projects) this.store.getState().setSessionProjects(projects);
    this.pinKeptRows();
  }

  /** The listing changed and the daemon cannot say how. */
  private readListingNews(etag?: unknown): void {
    if (this.readingListing()) return;
    const held = this.firstPage?.result.etag ?? null;
    if (held !== null && held === etag) return;
    if (held !== null && held === this.refusedEtag) {
      // Reading it brought the same page again. Something between here and the
      // daemon alters its name, and asking at once would never end.
      this.listingOwed = true;
      this.scheduleSessionsPoll();
      return;
    }
    this.refusedEtag = held;
    void this.refreshSessions();
  }

  /** Load one older page, appending by path to avoid repeats from pinned/live inclusions. */
  async loadMoreSessions(): Promise<void> {
    const lifetime = this.sessionsListingLifetime;
    if (!this.isSessionListingLifetimeCurrent(lifetime)) return;
    const scope = this.sessionsListingScope;
    const state = this.store.getState();
    const cursor = state.sessionsNextCursor;
    if (!cursor || state.sessionsScope !== scope.key || state.sessionsLoadingMore) return;

    const pageKey = sessionListingPageKey(scope, cursor);
    const generation = this.sessionsListingGeneration;
    const isCurrent = () => this.isSessionListingLifetimeCurrent(lifetime)
      && this.sessionsListingGeneration === generation && this.sessionsListingScope.key === scope.key;
    this.store.getState().setSessionsLoadingMore(true);
    if (!isCurrent()) return;
    const run = (async () => {
      try {
        const modelBefore = this.store.getState().sessionModel;
        const modelGeneration = this.generation;
        const result = await this.fetchSessionListingPage(scope, cursor);
        const current = this.store.getState();
        if (!isCurrent()
          || current.sessionsScope !== scope.key
          || current.sessionsNextCursor !== cursor) return;
        const sessions = result.page.sessions;
        current.appendSessionPage(sessions, result.page.nextCursor, scope.key);
        if (!isCurrent()) return;
        if (modelGeneration === this.generation && current.sessionModel === modelBefore) {
          this.adoptSessionConfiguration(sessions.find(row => row.path === this.activeSession)?.sessionModel);
        }
        if (result.page.projects) current.setSessionProjects(result.page.projects);
        if (!isCurrent()) return;
        this.store.getState().setError(null);
      } finally {
        const current = this.store.getState();
        if (isCurrent() && current.sessionsScope === scope.key
          && current.sessionsNextCursor === cursor
          && current.sessionsLoadingMore) {
          current.setSessionsLoadingMore(false);
        }
      }
    })();
    await this.trackListingRead(pageKey, generation, run);
  }

  private async fetchSessionListingPage(
    scope: SessionListingScope,
    cursor: string | null,
    options: {
      limit?: number;
      signal?: AbortSignal;
      isCurrent?: () => boolean;
      cache?: Map<string, CachedSessionListingPage>;
    } = {},
  ): Promise<CachedSessionListingPage> {
    const lifetime = this.sessionsListingLifetime;
    const isCurrent = () => this.isSessionListingLifetimeCurrent(lifetime)
      && !options.signal?.aborted && (options.isCurrent?.() ?? true);
    const limit = options.limit ?? SESSION_PAGE_SIZE;
    const key = sessionListingPageKey(scope, cursor, limit);
    const cache = options.cache ?? this.sessionsPageCache;
    const cached = cache.get(key);
    const ingressSequence = this.nextStateIngressSequence();
    const query = new URLSearchParams({ limit: String(limit), live: String(scope.includeLive) });
    if (scope.query) query.set("q", scope.query);
    if (scope.project) query.set("project", scope.project);
    for (const path of scope.pinned) query.append("pinned", path);
    if (cursor) query.set("cursor", cursor);
    const headers = new Headers();
    if (cached?.etag) headers.set("If-None-Match", cached.etag);
    const response = await this.fetchAuthed("/api/sessions?" + query.toString(), { headers, signal: options.signal });
    if (response.status === 304) {
      if (!cached) throw new Error("Session listing returned 304 without a cached page");
      if (isCurrent()) this.rememberSessionPage(key, cached, cache);
      return cached;
    }
    const body = await readJsonResponse(response);
    if (!response.ok) {
      const message = isJsonObject(body) && typeof body.error === "string" ? body.error : "HTTP " + response.status;
      throw new Error(message);
    }
    if (isJsonObject(body) && body.ok === false) {
      throw new Error(typeof body.error === "string" ? body.error : "Session listing failed");
    }
    // A malformed successful response is not evidence of an empty archive or
    // the last page. Check every row identity before any authority ingestion:
    // a bad later row must not leave earlier rows partially reconciled.
    if (!isJsonObject(body) || !Array.isArray(body.sessions)
      || !body.sessions.every((row) => isJsonObject(row) && typeof row.path === "string")
      || (body.nextCursor !== undefined && body.nextCursor !== null
        && typeof body.nextCursor !== "string")) {
      throw new Error("Invalid session listing response");
    }
    const data = body;
    const page: OmpSessionListingPage = {
      sessions: Array.isArray(data.sessions) ? data.sessions as OmpSessionSummary[] : [],
      nextCursor: typeof data.nextCursor === "string" ? data.nextCursor : null,
      projects: Array.isArray(data.projects) ? data.projects as OmpSessionListingPage["projects"] : undefined,
    };
    const result = { etag: response.headers.get("ETag"), page };
    if (isCurrent()) {
      this.ingestSessionSummaries(page.sessions, ingressSequence, lifetime, isCurrent);
      if (isCurrent()) this.rememberSessionPage(key, result, cache);
    }
    return result;
  }

  private isSessionListingLifetimeCurrent(lifetime: number): boolean {
    return !this.disposed && this.sessionsListingLifetime === lifetime;
  }

  private ingestSessionSummaries(
    sessions: readonly OmpSessionSummary[],
    ingressSequence: number,
    lifetime = this.sessionsListingLifetime,
    requestIsCurrent: () => boolean = () => true,
  ): void {
    const isCurrent = () => this.isSessionListingLifetimeCurrent(lifetime) && requestIsCurrent();
    let pending: OmpSessionSummary[] = [];
    let namespace: unknown = Symbol();
    const prepare = (session: OmpSessionSummary): SessionStateEvidence => ({
      path: session.path, evidence: this.sessionStateEvidence(session),
    });
    const flush = () => {
      if (pending.length === 0 || !isCurrent()) return;
      // Normalize immediately before each reducer step, preserving the order of
      // receipt/authority clock reads even when this passive run is large.
      const entries = function*() { for (const session of pending) yield prepare(session); };
      this.store.getState().reconcileSessionStates(entries(), ingressSequence);
      pending = [];
    };
    for (const session of sessions) {
      if (!isCurrent()) return;
      const nextNamespace = isJsonObject(session.sessionState) ? session.sessionState.daemonInstanceId : null;
      // Active idle rows commit streaming output immediately. Namespace changes
      // can invalidate the active source in imperative store subscribers. Keep
      // those boundaries observable; only same-namespace passive rows batch.
      if (session.path === this.activeSession || session.path === this.store.getState().sessionPath
        || nextNamespace !== namespace) {
        flush();
        if (!isCurrent()) return;
        this.reconcileSessionState(session.path, session, ingressSequence, isCurrent);
      } else {
        pending.push(session);
      }
      namespace = nextNamespace;
    }
    flush();
  }

  private rememberSessionPage(
    key: string,
    page: CachedSessionListingPage,
    cache = this.sessionsPageCache,
  ): void {
    cache.delete(key);
    cache.set(key, page);
    while (cache.size > MAX_CACHED_SESSION_PAGES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  /**
   * Keep the listing current for as long as the app is on screen: the daemon
   * pushes what changes over one socket, and it is polled for only while that
   * socket is down. Every screen uses this one; a list calls `browseSessions`.
   */
  startSessionsPolling(intervalMs = 3_000): void {
    this.resume();
    this.stopSessionsPolling();
    this.sessionsPollIntervalMs = intervalMs;
    this.startSessionsLive();
    this.scheduleSessionsPoll();
  }
  stopSessionsPolling(): void {
    ++this.sessionsRefreshGeneration;
    this.pauseSessionsPoll();
    this.stopSessionsLive();
  }

  /**
   * A list of chats is on screen: previews follow each message, where beside
   * an open chat they trail by two seconds to spare the phone that runs the
   * daemon itself. Returns the end of it.
   */
  browseSessions(): () => void {
    if (++this.listsOnScreen === 1) this.browsingChanged();
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.listsOnScreen === 0) this.browsingChanged();
    };
  }

  private browsingChanged(): void {
    this.holdListing();
    if (this.sessionsTimer !== null && !this.sessionsPollRelaxed) this.scheduleSessionsPoll();
  }

  private scheduleSessionsPoll(): void {
    // The socket pushes every change, and the daemon looks for what has no
    // event with each of its heartbeats, so a healthy one leaves nothing to
    // poll for. A mobile socket can die silently, though: the wake-up is then
    // set for the moment that shows. A fixed poll also kept rescheduling while
    // the page was hidden, so a backgrounded phone listed sessions every 3 s
    // for nobody; the visible resume reschedules.
    if (!this.sessionsLive || this.disposed) return;
    this.pauseSessionsPoll();
    if (document.visibilityState === "hidden") return;
    const delay = this.sessionsPollDelay();
    this.sessionsPollRelaxed = delay > this.sessionsPollInterval();
    const timer = window.setTimeout(() => {
      if (this.sessionsTimer !== timer) return;
      this.sessionsTimer = null;
      if (this.disposed || !this.sessionsLive || document.visibilityState === "hidden") return;
      if (this.listingOwed || !this.isSessionsSocketOpen()) void this.refreshSessions();
      // An existing backoff owns the next dial; polling must not defeat it.
      if (this.sessionsReconnectTimer === null)
        this.connectSessionsSocket(Date.now() - this.sessionsLastFrameAt >= STALE_SOCKET_MS);
      this.scheduleSessionsPoll();
    }, delay);
    this.sessionsTimer = timer;
  }

  /** True when `/ws/sessions` is open and has received a frame recently. */
  public isSessionsSocketOpen(): boolean {
    const socket = this.sessionsSocket;
    return (
      socket !== null &&
      socket.readyState === WebSocket.OPEN &&
      Date.now() - this.sessionsLastFrameAt < STALE_SOCKET_MS
    );
  }

  private sessionsPollDelay(): number {
    const socket = this.sessionsSocket;
    if (this.listingOwed || !socket || socket.readyState !== WebSocket.OPEN) return this.sessionsPollInterval();
    return Math.max(this.sessionsPollInterval(), STALE_SOCKET_MS - (Date.now() - this.sessionsLastFrameAt));
  }

  /** The cadence of a missing socket, stretched on Data saver and beside a chat. */
  private sessionsPollInterval(): number {
    return this.sessionsPollIntervalMs * getPerformance().profile.pollScale * (this.listsOnScreen > 0 ? 1 : GLANCE_POLL_SCALE);
  }

  private pauseSessionsPoll(): void {
    if (this.sessionsTimer !== null) window.clearTimeout(this.sessionsTimer);
    this.sessionsTimer = null;
    this.sessionsPollRelaxed = false;
  }
  private startSessionsLive(): void {
    if (this.sessionsLive) return;
    this.sessionsLive = true;
    this.connectSessionsSocket();
  }
  private stopSessionsLive(): void {
    this.sessionsLive = false;
    this.closeSessionsSocket();
    if (this.sessionsReconnectTimer !== null) {
      window.clearTimeout(this.sessionsReconnectTimer);
      this.sessionsReconnectTimer = null;
    }
    this.sessionsReconnectAttempt = 0;
  }
  private sessionsWsUrl(): string {
    const url = new URL("/ws/sessions", `${this.baseUrl}/`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("token", this.token);
    url.searchParams.set("releaseId", LOADED_RELEASE_ID);
    url.searchParams.set("protocolVersion", String(CLIENT_PROTOCOL_VERSION));
    return url.toString();
  }
  private parseActivity(raw: unknown): OmpActivity | null {
    return parseOmpActivity(raw);
  }

  private nextStateIngressSequence(): number {
    return ++stateIngressSequence;
  }

  /**
   * `sentAt`: the computer's clock as it answered. `askedAt`: this phone's as
   * it asked, where it did. The answer left between then and now, so that is
   * how far apart the clocks can be. A frame held up for five seconds read as
   * a clock five seconds off, and a message sent just before looked older than
   * the rows that were already there.
   */
  private measureClock(sentAt: unknown, askedAt = -Infinity): void {
    if (typeof sentAt !== "number" || !Number.isFinite(sentAt)) return;
    this.clockShift = Math.min(Date.now() - sentAt, Math.max(askedAt - sentAt, this.clockShift));
  }

  private sessionStateEvidence(source: JsonObject): JsonObject {
    const evidence: JsonObject = { ...source };
    if (Object.prototype.hasOwnProperty.call(source, "now")) {
      const parsed = source.now === null ? null : this.parseActivity(source.now);
      if (source.now !== null && parsed === null) delete evidence.now;
      else evidence.now = parsed && onPhoneClock(parsed, typeof source.at === "number" ? source.at : undefined, Date.now());
    }
    this.measureClock(source.at);
    if (source.at === undefined) evidence.at = Date.now() - this.clockShift;
    return evidence;
  }

  private reconcileSessionState(path: string, source: JsonObject, ingressSequence = this.nextStateIngressSequence(), isCurrent = () => true): boolean {
    const evidence = this.sessionStateEvidence(source);
    const before = this.store.getState();
    const provenanceBefore = before.sessionModelProvenance;
    const accepted = this.store.getState().reconcileSessionState(path, evidence, ingressSequence);
    if (accepted && isCurrent() && path === this.activeSession
      && this.store.getState().sessionModelProvenance !== provenanceBefore) {
      // A proven owner retirement made the old live controls file-refreshable.
      // Reuse metadata catch-up if a listing carried the release without a fold.
      this.configurationPending = true;
    }
    if (accepted && isCurrent() && path === this.activeSession) {
      const was = selectSessionAuthority(before, path)?.owner, now = selectSessionAuthority(this.store.getState(), path)?.owner;
      if (was && was.kind !== "none" && now && (now.kind !== was.kind || now.pid !== was.pid || now.processStart !== was.processStart)) {
        // omp's queue went with its process, and what this phone had there will never run.
        this.store.getState().setQueuedMessages(NO_QUEUED_MESSAGES);
        this.askForOutcomes();
        invalidatePromptConfig(path);
      }
    }
    if (accepted && isCurrent() && path === this.activeSession && !this.seedOwed && this.socket && this.socket.readyState === WebSocket.OPEN) {
      const state = this.store.getState();
      const writer = selectSessionAuthority(state, path);
      if (!state.authRejected && state.sessionPath === path
        && (writer?.owner.kind === "child" || writer?.owner.kind === "bridge")
        && !sameSessionBinding(selectSessionAuthority(before, path), writer)) {
        // What this chat's state said was another writer's word. Read the new
        // one's board and desktop edit capability.
        void this.seedQueuedMessages(this.generation, path);
      }
    }
    if (accepted && isCurrent() && path === this.activeSession && selectSessionTurn(this.store.getState(), path) === "idle") this.commitStreamingMessage(undefined, isCurrent);
    return accepted;
  }

  private applyActivity(path: string, raw: unknown, sentAt?: unknown, sessionState?: unknown): void {
    const parsed = this.parseActivity(raw);
    if (raw !== null && parsed === null) return;
    const now = parsed;
    const evidence: JsonObject = { now, at: sentAt };
    if (sessionState !== undefined) evidence.sessionState = sessionState;
    this.reconcileSessionState(path, evidence);
  }

  private setActivity(path: string, now: OmpActivity | null): void {
    this.store.getState().patchActivity(path, now, this.nextStateIngressSequence());
  }

  private setWorking(working: boolean): void {
    this.store.getState().setAgentWorking(working, this.nextStateIngressSequence());
  }

  private applyTurnState(path: string, source: JsonObject, ingressSequence = this.nextStateIngressSequence()): void {
    this.reconcileSessionState(path, source, ingressSequence);
  }

  private connectSessionsSocket(forceReconnect = false): void {
    if (!this.sessionsLive || this.disposed || document.visibilityState === "hidden") return;
    if (forceReconnect && this.sessionsSocket) {
      this.closeSessionsSocket();
      this.sessionsSocketLost = true;
    }
    if (this.sessionsSocket && this.sessionsSocket.readyState <= WebSocket.OPEN)
      return;
    try {
      const socket = new WebSocket(this.sessionsWsUrl());
      socket.binaryType = "arraybuffer";
      this.sessionsSocket = socket;
      this.sessionsLastFrameAt = Date.now();
      // Silence is not an idle snapshot. The daemon's answer to the page named
      // here and stamped activity frames reconcile only state it observed.
      socket.onopen = () => {
        if (this.sessionsSocket !== socket) return;
        this.sessionsLastFrameAt = Date.now();
        this.holdListing();
        // A change of omp's settings can have gone by while there was none.
        if (this.sessionsSocketLost) invalidatePromptConfig();
        this.sessionsSocketLost = false;
      };
      socket.onmessage = (event) => {
        if (this.sessionsSocket !== socket) return;
        reportLinkOk();
        this.sessionsLastFrameAt = Date.now();
        this.sessionsReconnectAttempt = 0;
        try {
          const data = typeof event.data === "string" ? event.data : "";
          const obj = data
            ? (JSON.parse(data) as Record<string, unknown>)
            : null;
          if (obj && obj.type === "hb") {
            const release =
              typeof obj.v === "string"
                ? obj.v
                : typeof obj.releaseId === "string"
                  ? obj.releaseId
                  : "";
            const protocol =
              typeof obj.protocolVersion === "number"
                ? obj.protocolVersion
                : undefined;
            const minimum =
              typeof obj.minClientProtocolVersion === "number"
                ? obj.minClientProtocolVersion
                : undefined;
            this.heartbeatAt = Date.now();
            setTelemetry(obj.telemetry === true);
            this.checkHeartbeatVersion(release, protocol, minimum);
            // With nothing owed the list is as current as this heartbeat.
            if (this.firstPage && !this.listingOwed && !this.readingListing()) this.store.getState().touchSessionsUpdatedAt();
          } else if (obj && obj.type === "listing") {
            this.applyListingFrame(obj as JsonObject);
          } else if (obj && obj.type === "activity" && typeof obj.path === "string") {
            this.applyActivity(obj.path, obj.now, obj.at, obj.sessionState);
          } else if (obj && obj.type === "resync") {
            // The daemon cleared this socket's queue, idle `activity` frames
            // included, so a finished turn kept its "Writing…" card in Now.
            // Reconnect requests authoritative state; silence never proves idle.
            void this.refreshSessions();
            this.closeSessionsSocket();
            this.connectSessionsSocket();
          } else if (obj && obj.type === "invalidate" && Array.isArray(obj.scopes)) {
            const scopes = obj.scopes.filter((s): s is string => typeof s === "string");
            if (scopes.length > 0) invalidateResourceScopes(this.token, scopes);
            if (scopes.includes("omp:config")) invalidatePromptConfig();
          } else if (obj && obj.type === "notification_inbox_changed") {
            // The daemon's inbox changed on this or another device; the
            // snapshot, not the frame, is what the inbox believes.
            this.notificationInbox.changed(obj.daemonId, obj.cursor);
          } else if (obj && obj.type === "sessions") {
            this.readListingNews(obj.etag);
          }
        } catch {
          this.readListingNews();
        }
      };
      socket.onclose = () => {
        if (this.sessionsSocket !== socket) return;
        this.sessionsSocket = null;
        this.sessionsSocketLost = true;
        if (this.sessionsLive && !this.disposed) {
          void probeLink();
          this.scheduleSessionsReconnect(1000);
          // The pending wake-up assumed this socket; poll until there is another.
          // Only then: a socket failing every second must not keep resetting it.
          if (this.sessionsPollRelaxed) this.scheduleSessionsPoll();
        }
      };
      socket.onerror = () => {
        try {
          socket.close();
        } catch { }
      };
    } catch {
      this.scheduleSessionsReconnect(2000);
    }
  }
  // A fixed 1 s retry, also while hidden, opened a WebSocket per second for as
  // long as the daemon stayed unreachable. Back off exponentially (reset by
  // any received frame) and leave hidden pages to `onVisible`, which reconnects
  // the listing socket on resume.
  private scheduleSessionsReconnect(baseDelayMs: number): void {
    if (!this.sessionsLive || this.disposed) return;
    if (this.sessionsReconnectTimer !== null) return;
    if (document.visibilityState === "hidden") return;
    const attempt = Math.min(this.sessionsReconnectAttempt++, 5);
    const delayMs = Math.min(30_000, baseDelayMs * 2 ** attempt);
    this.sessionsReconnectTimer = window.setTimeout(() => {
      this.sessionsReconnectTimer = null;
      this.connectSessionsSocket();
    }, delayMs);
  }
  private closeSessionsSocket(): void {
    if (this.sessionsSocket) {
      try {
        this.sessionsSocket.close();
      } catch { }
      this.sessionsSocket = null;
    }
  }

  async openSession(path: string): Promise<void> {
    this.resume();
    this.cancelOpeningHistoryPage();
    const generation = ++this.generation;
    this.promptTiming.reset();
    this.historyAbort.abort();
    this.earlierPrefetch = null;
    this.historyAbort = new AbortController();
    this.earlierInFlight = false;
    this.earlierFinished = null;
    this.revealWindow = null;
    this.earlierLimit = HISTORY_PAGE;
    this.cancelReconnect();
    this.closeSocket();
    this.cancelStreamFlush();
    this.activeSession = path;
    setTelemetryChat(path);
    track("open");
    void this.maintainLocalPendingSends();
    // A fresh window opens at the live edge; the scroller reports again on mount.
    this.atBottom = true;
    this.lowerHalf = true;
    this.laterInFlight = false;
    this.responseChain = null;
    this.hearing = null;
    this.streamRawText = null;
    this.streamDisplay = null;
    this.pendingDeltas = [];
    // A queued frame or owed fetch belongs to the previous conversation; its
    // frames would be discarded by generation anyway.
    this.inbound = null;
    this.cancelOwedCatchUp();
    // Recovery belongs to a conversation, not the lifetime of the controller.
    // A hung request from the previous chat must not block this one.
    this.catchUpInFlight = false;
    this.lastCatchUpAt = 0;
    this.consecutiveFailures = 0;
    clearTimelineMarkers();
    this.store.getState().beginSession(path);
    this.store.getState().setExtensionFeedback((state) => ({ ...state, editorDraft: readExtensionDraft(this.queueNamespace, path) }));
    this.pinKeptRows();
    this.modelEntryAt = 0;
    this.thinkingEntryAt = 0;
    this.fallbackEntryAt = 0;
    this.configurationPending = false;
    this.titleEntryAt = 0;
    this.forgetBranch();
    this.syncOffline();
    this.syncQueuedCount();
    this.store.getState().setStaleHistory(null);
    this.startOfflineTicker();
    this.startLivenessProbe();

    // ONE cached-tail read for the whole open. The warm paint and offline
    // fallback await THIS promise: two independent `loadTail` calls raced the
    // same IndexedDB record, and which one the fallback observed decided
    // whether the store was written once or twice.
    const cachedTail = loadTail(path, this.cacheNamespace).catch(() => null);
    // Paint the cached tail WHILE the first bundle is in flight, rather than
    // only after the network fails.
    //
    // The IndexedDB tail was already being written on every load; it was just
    // reserved for the offline path. Locally the bundle has no child-spawn
    // work, but the phone reaches the daemon over Tailscale, where that round
    // trip is the difference between the conversation being there and an
    // empty screen. Reopening a session the user was just in is the common
    // case, and for that case the correct content is already on the device.
    //
    // The page that follows joins these rows by their place in the session
    // file (transcript-record.ts), so nothing painted here is taken away again.
    // The paint deliberately does NOT set staleHistory: the banner means "we
    // could not reach the daemon", which is not the case yet.
    let resolveFirstPage = () => { };
    const firstPageReady = new Promise<void>((resolve) => {
      resolveFirstPage = resolve;
    });
    const opening: OpeningHistoryPage = {
      generation,
      path,
      cachedTail,
      painted: false,
      pageApplied: false,
      bundleSeen: false,
      fallbackStarted: false,
      startedAt: performance.now(),
      settled: false,
      warmTimer: null,
      fallbackTimer: null,
      ready: firstPageReady,
      resolve: resolveFirstPage,
    };
    this.openingHistory = opening;
    const applyCachedTail = (cached: CachedTail) => {
      if (!opening.pageApplied && this.isCurrent(generation, path)) this.paintCachedTail(opening, cached);
    };
    const summary = this.store.getState().sessions.find((row) => row.path === path);
    const listingActiveAt = typeof summary?.activeAt === "number" && Number.isFinite(summary.activeAt)
      ? summary.activeAt
      : null;
    const isTailCurrent = (savedAt: number): boolean =>
      listingActiveAt !== null && savedAt >= listingActiveAt;
    // Synchronous hot-memory hit: switching back into a conversation visited
    // earlier in this app lifetime (including active desktop sessions!) paints
    // the cached window at 0 ms before `openSession` yields to React; `/ws`
    // seamlessly appends any new delta/turn that arrived since `savedAt`.
    const hot = peekHotTail(path, this.cacheNamespace);
    if (hot && hot.messages.length > 0) {
      applyCachedTail(hot);
    }
    const openStartedAt = Date.now();
    void cachedTail.then((cached) => {
      if (!cached || cached.messages.length === 0 || opening.pageApplied || !this.isCurrent(generation, path)) return;
      if (opening.painted || isTailCurrent(cached.savedAt)) {
        applyCachedTail(cached);
        return;
      }
      const remaining = Math.max(0, OPTIMISTIC_TAIL_DELAY_MS - (Date.now() - openStartedAt));
      if (remaining === 0) {
        applyCachedTail(cached);
        return;
      }
      opening.warmTimer = window.setTimeout(() => {
        opening.warmTimer = null;
        applyCachedTail(cached);
      }, remaining);
    });
    opening.fallbackTimer = window.setTimeout(() => {
      opening.fallbackTimer = null;
      this.startInitialHistoryFallback(opening);
    }, BUNDLE_HISTORY_FALLBACK_MS);

    // /ws sends the same tail page as /api/history (FIRST_HISTORY_PAGE
    // entries), so its first frame replaces the old HTTP-then-socket
    // two-round-trip open.
    try {
      this.connectSocket(generation, path);
    } catch {
      this.startInitialHistoryFallback(opening);
    }
    if (this.platformOffline())
      this.startInitialHistoryFallback(opening);
    await firstPageReady;
  }

  private paintCachedTail(opening: OpeningHistoryPage, cached: CachedTail): void {
    const page = pageOfTail(cached);
    if (!page) return;
    const state = this.store.getState();
    if (cached.contextBoundary !== undefined) state.setContextBoundary(cached.contextBoundary);
    state.apply({ type: "page", page });
    this.addMarkers(cached.place?.markers ?? []);
    state.setOpening(false);
    track("open.copy", { ms: Math.round(performance.now() - opening.startedAt), held: cached.messages.length, savedMs: Date.now() - cached.savedAt });
    opening.painted = true;
  }

  private finishOpeningHistoryPage(opening: OpeningHistoryPage): void {
    if (opening.warmTimer !== null) {
      window.clearTimeout(opening.warmTimer);
      opening.warmTimer = null;
    }
    if (opening.fallbackTimer !== null) {
      window.clearTimeout(opening.fallbackTimer);
      opening.fallbackTimer = null;
    }
    if (opening.settled) return;
    opening.settled = true;
    opening.resolve();
  }

  private cancelOpeningHistoryPage(): void {
    const opening = this.openingHistory;
    if (!opening) return;
    this.openingHistory = null;
    this.finishOpeningHistoryPage(opening);
  }

  private applyOpeningHistoryPage(
    opening: OpeningHistoryPage,
    page: OmpHistoryPage,
  ): boolean {
    if (
      opening.pageApplied ||
      !this.isCurrent(opening.generation, opening.path) ||
      this.store.getState().authRejected
    )
      return false;
    opening.pageApplied = true;
    const joined = this.takeTail(page);
    this.store.getState().setOpening(false);
    this.store.getState().setStaleHistory(null);
    this.store.getState().setError(null);
    if (this.socket?.readyState === WebSocket.OPEN)
      this.store.getState().setConnection("open");
    this.recordSuccess();
    this.persistCurrentTail(opening.path);
    void this.reconcileReceipts(opening.path);
    void this.flushQueue();
    this.finishOpeningHistoryPage(opening);
    track("open.ready", () => ({
      via: opening.bundleSeen ? "socket" : "http",
      ms: Math.round(performance.now() - opening.startedAt),
      hadCopy: opening.painted,
      // Set against `held`: a page full of messages that shows none looks like a new chat.
      messages: page.entries?.filter((entry) => entry.type === "message").length,
      held: this.store.getState().messages.length,
    }));
    // A resync/restore can arrive before this older initial snapshot. Defer
    // until the bundle's remaining state/cursors have also been applied.
    void Promise.resolve().then(() => {
      if (!this.isCurrent(opening.generation, opening.path)) return;
      const owed = this.catchUpOwed;
      this.catchUpOwed = null;
      if (!joined) void this.closeGap(page);
      else if (owed) void this.catchUp(owed);
    });
    return true;
  }

  private startInitialHistoryFallback(opening: OpeningHistoryPage): void {
    if (
      opening.fallbackStarted ||
      opening.pageApplied ||
      !this.isCurrent(opening.generation, opening.path)
    )
      return;
    opening.fallbackStarted = true;
    if (opening.fallbackTimer !== null) {
      window.clearTimeout(opening.fallbackTimer);
      opening.fallbackTimer = null;
    }
    void (async () => {
      let error: unknown;
      try {
        const page = await this.fetchHistory(opening.path, {
          limit: FIRST_HISTORY_PAGE,
        });
        if (
          !this.isCurrent(opening.generation, opening.path) ||
          opening.pageApplied
        )
          return;
        const applied = this.applyOpeningHistoryPage(opening, page);
        if (!applied && !opening.pageApplied) {
          if (this.store.getState().authRejected) {
            this.cancelReconnect();
            this.closeSocket();
            this.store.getState().setOpening(false);
            this.store
              .getState()
              .setConnection(
                this.platformOffline()
                  ? "offline"
                  : "error",
              );
            this.store.getState().setError("Authentication failed");
          }
          this.finishOpeningHistoryPage(opening);
        }
        return;
      } catch (cause) {
        error = cause;
      }
      if (
        !this.isCurrent(opening.generation, opening.path) ||
        opening.pageApplied
      )
        return;

      let cached: CachedTail | null = null;
      if (!this.store.getState().authRejected) {
        // The same read the warm paint used, so this can never race it: the
        // latch, not a settle-wait, is what keeps the store written once.
        cached = await opening.cachedTail;
        if (
          !this.isCurrent(opening.generation, opening.path) ||
          opening.pageApplied
        )
          return;
      }
      if (this.store.getState().authRejected) {
        this.cancelReconnect();
        this.closeSocket();
        this.store.getState().setOpening(false);
        this.store
          .getState()
          .setConnection(
            this.platformOffline()
              ? "offline"
              : "error",
          );
        this.store
          .getState()
          .setError(this.errorMessage(error, "Could not open session"));
        this.finishOpeningHistoryPage(opening);
        return;
      }
      track("open.failed", { ms: Math.round(performance.now() - opening.startedAt), hadCopy: !!cached?.messages.length, error: noticeText(this.errorMessage(error, "")) });
      if (cached && cached.messages.length > 0) {
        if (!opening.painted) this.paintCachedTail(opening, cached);
        // The warm paint deliberately leaves the banner and connection alone:
        // only this failed network path knows the cached tail is stale.
        this.store.getState().setStaleHistory({ savedAt: cached.savedAt });
        this.store.getState().setOpening(false);
        this.store.getState().setError(null);
        // Try the socket even when the platform claims offline: that claim is
        // routinely wrong on Android while the tailnet path works.
        this.reviveSocket(false, true);
        this.finishOpeningHistoryPage(opening);
        return;
      }
      this.store.getState().setOpening(false);
      this.store
        .getState()
        .setConnection(
          this.platformOffline()
            ? "offline"
            : "error",
        );
      this.store
        .getState()
        .setError(this.errorMessage(error, "Could not open session"));
      this.finishOpeningHistoryPage(opening);
    })();
  }
  closeSession(): void {
    ++this.generation;
    this.promptTiming.reset();
    this.historyAbort.abort();
    this.earlierPrefetch = null;
    this.earlierInFlight = false;
    this.earlierFinished = null;
    this.revealWindow = null;
    this.cancelOpeningHistoryPage();
    this.cancelReconnect();
    this.stopWatchdog();
    this.stopLivenessProbe();
    this.closeSocket();
    reportChatSocket("none");
    this.cancelStreamFlush();
    this.activeSession = null;
    track("close");
    setTelemetryChat(null);
    this.atBottom = true;
    this.responseChain = null;
    this.streamRawText = null;
    this.streamDisplay = null;
    this.pendingDeltas = [];
    this.inbound = null;
    this.cancelOwedCatchUp();
    this.catchUpInFlight = false;
    this.lastCatchUpAt = 0;
    this.consecutiveFailures = 0;
    clearTimelineMarkers();
    this.store.getState().clearSession();
    this.syncQueuedCount();
  }

  /**
   * Send a prompt to `target` (default: the active session).
   *
   * WHY the explicit target: the composer used to call this with no session
   * at all, so the POST went to whatever `activeSession` happened to be when
   * the async body ran. A fast session switch between tap and send retargeted
   * the message into the newly-opened session — and with two identically
   * named rows nothing on screen revealed the switch. The tap-time path wins;
   * `activeSession` is only the fallback.
   *
   * `onSaved` fires the moment the outbox durably owns the prompt, BEFORE any
   * network work. The composer clears on it: waiting for the delivery receipt
   * left the text sitting in the input for a full round trip after its bubble
   * had already appeared, which is the opposite of how sending should feel.
   *
   * `delivery` is how the message joins a turn already running (steer, queue
   * or stop-and-send). It is stored with the durable intent, so a replay
   * keeps it; idle sends pass none.
   */
  async sendPrompt(
    text: string,
    images: readonly { data: string; mimeType: string }[] = [],
    target?: string | null,
    onSaved?: () => Promise<boolean> | void,
    delivery?: PromptDelivery,
  ): Promise<CommandReceipt | null> {
    const started = performance.now();
    const sessionPath = target ?? this.activeSession;
    const gen = this.generation;
    const trimmed = text.trim();
    if (!sessionPath || (!trimmed && images.length === 0)) return null;
    if (getOfflineQueueNamespace() !== this.queueNamespace)
      throw new Error("Pairing changed. This message wasn't sent and your draft was kept.");
    if (selectSessionCapability(this.store.getState(), sessionPath, "send") === false)
      throw new Error("This session does not currently allow sending.");

    // Always attempt delivery. The outbox already owns the prompt durably, and
    // a transient failure keeps it queued; short-circuiting on the platform's
    // offline hint parked every message as "Saved offline" on a phone whose
    // WebView misreported connectivity while the daemon answered fine.
    // Persist the complete intent, including image bytes, before painting an
    // optimistic message or allowing Composer to clear its draft. Capacity or
    // storage failures therefore leave both text and attachments recoverable.
    const namespace = this.queueNamespace;
    const echoScope = this.getReceiptScope();
    const echoQueueCurrent = captureQueueScope(namespace);
    const echoCurrent = () => echoQueueCurrent() && this.isCurrent(gen, sessionPath) && echoScope === this.getReceiptScope();
    const entry = await enqueue({
      sessionPath,
      text: trimmed,
      images,
      namespace,
      ...(delivery ? { delivery } : {}),
    });
    // A steer, concurrent send or queued retry has no unambiguous first reply.
    if (echoCurrent()) {
      this.promptTiming.reset();
      const state = this.store.getState();
      if (!delivery && !state.agentWorking && !state.streamingMessage && entry.state === "saved" &&
        document.visibilityState === "visible" && !trimmed.startsWith("/")) {
        this.promptTiming.start(entry.commandId, started);
      }
    }
    track("send", {
      cmd: entry.commandId, stage: "saved", ms: Math.round(performance.now() - started),
      chars: trimmed.length, images: images.length, delivery, working: this.store.getState().agentWorking,
    });
    const savedAt = entry.createdAt;
    const savedReceipt: CommandReceipt = {
      commandId: entry.commandId,
      sessionPath,
      state: "saved",
      createdAt: savedAt,
      updatedAt: savedAt,
      error: "Saved locally; delivery has not started.",
    };
    const current = this.store.getState();
    // A recovered draft can acknowledge a command already in the transcript.
    // Only locally saved work needs an echo, keyed by the durable command ID
    // so an offline retry cannot append the same optimistic bubble twice.
    if (current.sessionPath === sessionPath && entry.state === "saved") {
      const echo = createUserMessage(trimmed, entry.commandId, savedAt, entry.imageCount);
      current.apply({
        type: "sent", waits: current.agentWorking || current.transcript.live !== null,
        message: echoCurrent() ? withLocalSendOwner(echo, entry, echoScope, this, echoCurrent) : echo,
      });
      // The message stands at the live edge, so the window has to reach it.
      if (current.evictedBottom > 0) void this.jumpToLatest();
    }
    const draftCommit = onSaved?.();
    if (draftCommit) {
      // Keep retry identity until photo-draft clearing also commits. A process
      // death between native save and that IDB write must not resend a photo.
      void draftCommit.then((cleared) => {
        if (cleared) acknowledgeNativeSave(entry, namespace);
      }).catch(() => undefined);
    } else acknowledgeNativeSave(entry, namespace);
    await this.flushQueue();
    const delivered = await getQueued(entry.commandId, namespace);
    track("send", {
      cmd: entry.commandId, stage: delivered?.receipt?.state ?? "waiting", code: delivered?.receipt?.code,
      ms: Math.round(performance.now() - started),
    });
    if (!delivered?.receipt) {
      this.promptTiming.receipt(entry.commandId, false);
      return savedReceipt;
    }
    // Native delivery can return its bound receipt without our HTTP callback.
    this.promptTiming.receipt(entry.commandId, !["saved", "failed", "uncertain"].includes(delivered.receipt.state));
    if (this.isCurrent(gen, sessionPath)) {
      if (delivered.state === "uncertain") {
        this.store.getState().setError(UNCERTAIN_SEND_TOAST);
      } else if (deliveryFailed(delivered)) {
        // The failed bubble already carries the reason, Retry and Remove.
        this.store.getState().setError(null);
      } else {
        this.store.getState().setError(null);
        this.recordSuccess();
      }
    }
    return delivered.receipt;
  }

  /**
   * Re-run a failed turn by sending its user message again, text and images,
   * through the same durable path as every other send. omp's `/retry` builtin
   * would avoid repeating the user bubble, but it only runs through
   * `/api/command`, which refuses a conversation open on the desktop. One
   * mechanism that works for every owner beats two that
   * behave differently depending on where the session happens to live.
   *
   * An image that cannot be recovered aborts the retry: sending the text
   * alone would quietly ask a different question.
   */
  async retryFailedTurn(prompt: UiMessage, target?: string | null): Promise<CommandReceipt | null> {
    const images = await loadMessageImages(prompt, (path) => this.fetchAuthed(path));
    return this.sendPrompt(prompt.text, images, target);
  }

  /** Viewport edge reporter for the chat scroll listener. Returning to the
   * bottom immediately sheds scrollback the reader left behind. `lowerHalf`:
   * the reader is in the lower half of what is held, which is when the
   * oldest end is the far one even short of the exact bottom.
   *
   * Reading back a dropped tail is LoadLater's job alone (`loadLater`),
   * paged only while the reader heads down. This reporter used to start it
   * too, on every report of the bottom, and a tool-heavy window renders so
   * short that a reader scrolling UP was "at the bottom" between pages: it
   * loaded the tail back, which shed the top LoadEarlier had just loaded,
   * which LoadEarlier loaded again, and so on for seconds after one flick. */
  setAtBottom(atBottom: boolean, lowerHalf = atBottom): void {
    const was = this.atBottom;
    this.atBottom = atBottom;
    this.lowerHalf = lowerHalf || atBottom;
    if (!atBottom || was) return;
    this.enforceWindow();
  }
  private activeRevealWindow(): boolean {
    const reveal = this.revealWindow;
    return !!reveal && this.isCurrent(reveal.generation, reveal.sessionPath) && reveal.shouldApply();
  }
  /** Reads the transcript scroller's size; set by the chat screen (`setViewportMetrics`). */
  private viewportMetrics: (() => ViewportMetrics | null) | null = null;

  setViewportMetrics(read: (() => ViewportMetrics | null) | null): void {
    this.viewportMetrics = read;
  }

  /**
   * Whether the reader is at the end of the chat, and so should have its newest rows. Asked of the view, not of the last
   * scroll event (`atBottom`): a chat that fits on the screen has none, so its end was never shown after a long absence.
   */
  private awaitsNewest(): boolean {
    return this.store.getState().evictedBottom === 0 && (this.viewportMetrics?.()?.awaitsNewest ?? this.atBottom);
  }
  /** The same of a reader who looks up from the end while the file is still being read: at replies heard since, and at no row it has given. */
  private staysWithNewest(): boolean {
    if (this.awaitsNewest()) return true;
    const { evictedBottom, transcript: { live, unsaved, lines } } = this.store.getState(), view = this.viewportMetrics?.();
    if (evictedBottom > 0 || !view || (!live && unsaved.length === 0)) return false;
    const { first } = view.onScreen();
    return first === undefined || !lines.some((line) => line.id === first);
  }

  /**
   * The window cap for what is held now: `windowMessages`, stretched (up to
   * WINDOW_STRETCH_MAX times) while those messages render shorter than
   * WINDOW_TARGET_SCREENS screens. In a tool-heavy chat 400 messages fold into
   * a few "Worked for" rows, about 1,300-4,300 px, so the far end the cap shed
   * was the end the reader was looking at: a page loaded at one end removed
   * the rows on screen at the other, and the view jumped by whole screens
   * (measured 1,452 to 310 to 4,237 px on one flick). Folded rows are not
   * mounted, so the stretch costs message data, not DOM; a prose chat renders
   * tall long before 400 messages and keeps the plain cap.
   */
  private windowCap(): number {
    const base = this.windowMessages;
    const metrics = this.viewportMetrics?.();
    const held = this.store.getState().messages.length;
    if (!metrics || held === 0 || metrics.clientHeight <= 0 || metrics.scrollHeight <= 0) return base;
    const wanted = Math.ceil((WINDOW_TARGET_SCREENS * metrics.clientHeight * held) / metrics.scrollHeight);
    return Math.min(base * WINDOW_STRETCH_MAX, Math.max(base, wanted));
  }

  /**
   * Shed the end the reader is furthest from. `keepOldest`: `loadEarlier` is
   * paging BACKWARD. Even when a tool-heavy transcript has not overflowed
   * `clientHeight` yet (so `scrollTop === 0` still reports `atBottom`), it MUST
   * shed the bottom rather than the page it just fetched.
   */
  private enforceWindow(keepOldest = false): void {
    this.shedOver(!keepOldest && (this.atBottom || this.lowerHalf) && !this.activeRevealWindow() ? "newest" : "oldest");
  }
  /** What is on the screen stays, whatever the cap: the longest turns fold into less than a screen even at its widest. */
  private shedOver(keep: "newest" | "oldest"): void {
    const max = this.windowCap();
    if (this.store.getState().messages.length <= max) return;
    const seen = this.viewportMetrics?.()?.onScreen();
    // The reply being written stands under the last saved row, and goes out of sight with it.
    if (keep === "oldest" && seen?.atEnd) return;
    this.store.getState().apply({ type: "window", max, keep, spare: keep === "newest" ? seen?.first : seen?.last });
  }

  /**
   * Boot the daemon child while the user is still typing (src/server/http.rs
   * /api/prewarm). Fire-and-forget: a failure here only costs latency.
   */
  async prewarm(): Promise<void> {
    const sessionPath = this.activeSession;
    if (!sessionPath) return;
    try {
      await this.request<JsonObject>("/api/prewarm", {
        method: "POST",
        body: JSON.stringify({ sessionPath }),
      });
    } catch {
      // Prewarming is an optimisation; the prompt still works without it.
    }
  }

  /**
   * Forget a cut-off turn's notice (src/server/http.rs /api/interrupted/dismiss),
   * then refresh the list so its row loses the badge. Throws on failure so
   * the caller can say so; nothing is sent to the agent.
   */
  async dismissInterruption(sessionPath: string): Promise<void> {
    await this.request<JsonObject>("/api/interrupted/dismiss", {
      method: "POST",
      body: JSON.stringify({ sessionPath }),
    });
    void this.refreshSessions();
  }

  /** Slash-command catalogue for the composer palette. */
  async loadCommands(): Promise<unknown[]> {
    const sessionPath = this.activeSession;
    if (!sessionPath) return [];
    try {
      const data = await this.request<JsonObject>("/api/rpc", {
        method: "POST",
        body: JSON.stringify({
          sessionPath,
          command: "get_available_commands",
          params: {},
        }),
      });
      const payload = (data.data ?? data.result ?? data) as JsonObject;
      const list = Array.isArray(payload)
        ? payload
        : (payload.commands as unknown);
      if (!Array.isArray(list)) return [];
      // Return raw entries preserving aliases, input, subcommands, source for classifyCommand.
      return list.filter((entry) => entry !== null && entry !== undefined);
    } catch {
      return [];
    }
  }

  async execRpc(
    command: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const sessionPath = this.activeSession;
    if (!sessionPath) throw new Error("no session");
    const result = await this.request<JsonObject>("/api/rpc", {
      method: "POST",
      body: JSON.stringify({ sessionPath, command, params }),
    });
    if (result.ok !== false && ["set_model", "set_thinking_level", "set_fast_mode"].includes(command) && sessionPath === this.activeSession) {
      await this.seedQueuedMessages(this.generation, sessionPath);
    }
    return result;
  }

  private addFallbackMarker(fallback: ModelFallback | null | undefined): void {
    if (fallback?.entryId && typeof fallback.at === "number") {
      this.addMarkers([modelFallbackMarker(fallback, `marker:fallback:${fallback.entryId}`, fallback.at)]);
    }
  }

  private adoptHistoryConfiguration(page: OmpHistoryPage): void {
    if (typeof page.sessionModelPending === "boolean") this.configurationPending = page.sessionModelPending;
    if (page.sessionModelPending === true) return;
    this.adoptSessionConfiguration(page.sessionModel);
  }

  /** Complete active-branch folds refresh file-owned controls, never live-owned ones. */
  private adoptSessionConfiguration(source: unknown): void {
    if (!this.activeSession || !isJsonObject(source)) return;
    this.configurationPending = false;
    const state = this.store.getState();
    const patch = parsePassiveSessionModel({ ...source, source: "file" }, state.sessionModel, state.sessionModelProvenance);
    state.setSessionModel(patch, "file");
    if ((patch.thinkingLevel !== undefined || patch.effectiveThinkingLevel !== undefined)
      && typeof source.thinkingAt === "number" && Number.isFinite(source.thinkingAt)) {
      this.thinkingEntryAt = Math.max(this.thinkingEntryAt, source.thinkingAt);
    }
    if (patch.modelFallback?.at !== undefined) this.fallbackEntryAt = Math.max(this.fallbackEntryAt ?? 0, patch.modelFallback.at);
    this.addFallbackMarker(this.store.getState().sessionModel?.modelFallback);
  }

  /**
   * Restore the latest model/effort (and the newest rename) from history when
   * passive state is unavailable.
   * `fillOnly` is for BACKWARD pages: they can only supply what nothing newer has
   * (a long session's last thinking change is often pages above the tail), and
   * must never replace a value the daemon reported.
   */
  private adoptSessionModelEntries(entries: readonly OmpEntry[], fillOnly = false, hasBranchConfiguration = false): void {
    // Until the whole-file fold resolves the active leaf, even an apparently
    // filtered bounded tail can be an abandoned branch.
    const deferConfiguration = hasBranchConfiguration || this.configurationPending;
    const patch: import("./omp-store").SessionModel = {};
    for (const entry of entries) {
      const at = dateMs(entry.timestamp);
      // INVARIANT: backwards history and duplicate tails cannot roll back the header model.
      if (entry.type === "model_change" && at > this.modelEntryAt) {
        const model = parseSessionModel({ model: entry.model });
        if (model.model) {
          this.modelEntryAt = at;
          patch.model = model.model;
          patch.provider = model.provider ?? "";
        }
      } else if (!deferConfiguration && entry.type === "thinking_level_change" && at > this.thinkingEntryAt) {
        const level = entry.configured ?? entry.thinkingLevel ?? entry.thinking_level;
        const effective = entry.thinkingLevel ?? entry.thinking_level;
        if (typeof level === "string" || typeof effective === "string") {
          this.thinkingEntryAt = at;
          if (typeof level === "string") patch.thinkingLevel = level;
          if (typeof effective === "string") patch.effectiveThinkingLevel = effective;
        }
      } else if (!deferConfiguration && entry.type === "custom" && entry.customType === "omp-pulse-model-fallback" && at > (this.fallbackEntryAt ?? 0)) {
        const fallback = parseModelFallback(entry.data);
        if (fallback) {
          this.fallbackEntryAt = at;
          patch.modelFallback = { ...fallback, entryId: entry.id, at };
        }
      }
    }
    if (fillOnly) {
      const known = this.store.getState().sessionModel;
      if (known?.model !== undefined) {
        delete patch.model;
        delete patch.provider;
      }
      if (known?.thinkingLevel !== undefined) delete patch.thinkingLevel;
      if (known?.effectiveThinkingLevel !== undefined) delete patch.effectiveThinkingLevel;
      if (known?.modelFallback !== undefined) delete patch.modelFallback;
    }
    this.store.getState().setSessionModel(patch, "file");
    // A rename lands in the file as a `title_change` entry; the listing only
    // learns it on its next refresh, so the header adopts it from the tail.
    // Backward pages never do: the listing already names the file's newest
    // title, and an older page can only hold an older one.
    if (fillOnly || !this.activeSession) return;
    let title: string | null = null;
    for (const entry of entries) {
      const at = dateMs(entry.timestamp);
      if (entry.type === "title_change" && typeof entry.title === "string" && entry.title.trim() && at >= this.titleEntryAt) {
        this.titleEntryAt = at;
        title = entry.title.trim();
      }
    }
    if (title !== null) this.store.getState().setSessionTitle(this.activeSession, title);
  }

  /**
   * Plan mode from `mode_change` entries on the current branch, newest wins.
   * `older` marks a backward page: it only says what nothing newer has, and
   * never overrides a `plan_mode` reply.
   *
   * `reachedStart` (pages only; live appends omit it): the page ends at the
   * file's first line. With no `mode_change` adopted and no reply, plan mode
   * is then known off; until then it stays unknown (null), because the entry
   * may sit in history the phone has not read, and a bare `/plan` asks
   * instead of guessing.
   */
  private adoptPlanEntries(entries: readonly OmpEntry[], older = false, reachedStart?: boolean): void {
    if (older && this.planFromReply) return;
    const found = newestPlanMode(entries, this.planEntryAt);
    if (found) {
      this.planEntryAt = found.at;
      this.takePlanMode(found.state);
      return;
    }
    if (this.planEntryAt !== 0 || this.planFromReply) return;
    // A tail reseed that stops short of the start may have skipped a gap, so a
    // known "off" from an earlier full read no longer holds.
    if (reachedStart === true) this.store.getState().setPlanMode({ enabled: false });
    else if (reachedStart === false && !older) this.store.getState().setPlanMode(null);
  }

  /**
   * Show a `plan_mode` reply at once. Its `mode_change` entry follows and
   * agrees; on a brand-new chat the entry is not on disk until the first
   * reply, so until then this is the only evidence and must survive pages
   * that say nothing about plan mode.
   */
  applyPlanModeReply(sessionPath: string, state: PlanModeState): void {
    if (sessionPath !== this.activeSession || this.store.getState().sessionPath !== sessionPath) return;
    this.planFromReply = true;
    this.takePlanMode(state);
  }

  private takePlanMode(state: PlanModeState): void {
    const before = this.store.getState().planMode?.enabled ?? false;
    this.store.getState().setPlanMode(state);
    // Plan mode takes the tools away that some keywords stand for.
    if (state.enabled !== before && this.activeSession) invalidatePromptConfig(this.activeSession);
  }

  /** What the turns read so far said of the plan and the to-do list no longer holds. */
  private forgetBranch(): void {
    this.planEntryAt = 0;
    this.planFromReply = false;
    this.todoSeedTicket = null;
    this.todoJournalEntry = undefined;
    if (this.store.getState().ownerTodos !== undefined) this.store.setState({ ownerTodos: undefined });
  }

  private peekFlight?: {
    path: string; generation: number; auth: number; askedAt: number; promise: Promise<JsonObject>;
    writer: OmpSessionAuthority | null; isAnswered: boolean;
  };

  /** Overlapping passive reads are shared, never a cached reply. An explicit
   * owner update must take a fresh measurement. The one exception is the open
   * itself: what was read since the socket opened serves its bundle too. */
  peekSessionState(path: string, fresh = false): Promise<JsonObject> {
    const generation = this.generation;
    const auth = this.authenticationGeneration;
    const current = this.peekFlight;
    if (!fresh && current?.generation === generation && current.auth === auth && current.path === path) return current.promise;
    const promise = this.request<JsonObject>("/api/rpc", {
      method: "POST",
      body: JSON.stringify({ sessionPath: path, command: "get_state", params: {}, peek: true }),
      signal: readRequestSignal(),
    }).then(data => isJsonObject(data.data) ? data.data : data).finally(() => {
      if (this.peekFlight?.promise !== promise) return;
      if (this.seedOwed) this.peekFlight.isAnswered = true;
      else this.peekFlight = undefined;
    });
    this.peekFlight = {
      path, generation, auth, askedAt: Date.now(), promise,
      writer: selectSessionAuthority(this.store.getState(), path), isAnswered: false,
    };
    return promise;
  }

  /** Peek seeds owner state on socket open without booting an idle child. */
  private async seedQueuedMessages(generation: number, path: string, fresh = true): Promise<void> {
    try {
      const startingState = this.store.getState();
      const queueBefore = startingState.queuedMessages;
      const todoBinding = selectSessionAuthority(startingState, path);
      const ticket = this.isCurrent(generation, path) && this.store.getState().sessionPath === path
        ? {} : null;
      if (ticket !== null) {
        this.queueSeedTicket = ticket;
        this.todoSeedTicket = ticket;
      }
      const before = startingState.sessionModel;
      const reading = this.peekSessionState(path, fresh);
      const askedAt = this.peekFlight?.askedAt;
      const snapshot = await reading;
      if (generation !== this.generation || path !== this.activeSession) return;
      const name = isJsonObject(snapshot) && typeof snapshot.sessionName === "string" ? snapshot.sessionName.trim() : "";
      if (name && startingState.sessionName === this.store.getState().sessionName) this.store.setState({ sessionName: name });
      const queued = parseQueuedMessages(snapshot);
      if (queued && ticket !== null && this.queueSeedTicket === ticket
        && this.store.getState().queuedMessages === queueBefore
        && this.isCurrent(generation, path) && this.store.getState().sessionPath === path) {
        this.store.getState().setQueuedMessages(queued, askedAt);
        this.queueAsOf = Date.now();
      }
      if (this.store.getState().sessionModel === before) {
        if (isJsonObject(snapshot)) {
          if (typeof snapshot.sessionModelPending === "boolean") this.configurationPending = snapshot.sessionModelPending;
          else if (typeof snapshot.configuredThinkingLevel === "string") this.configurationPending = false;
        }
        const current = this.store.getState();
        current.setSessionModel(
          parsePassiveSessionModel(snapshot, before, current.sessionModelProvenance),
          isJsonObject(snapshot) && snapshot.source === "file" ? "file" : "live",
        );
        this.addFallbackMarker(this.store.getState().sessionModel?.modelFallback);
      }
      // Only a live child's state speaks for goals; the file-only peek has no
      // `goal` key and leaves what `goal_updated` reported alone.
      const goal = goalFromState(snapshot);
      if (goal !== undefined && this.isCurrent(generation, path) && this.store.getState().sessionPath === path) {
        this.store.getState().setGoal(goal);
      }
      if (this.isCurrent(generation, path) && this.store.getState().sessionPath === path && isJsonObject(snapshot)) {
        // Neither may undo a change that arrived while this read was in flight.
        // Only a live worker can loop, so a file-only answer means there is none.
        const loop = snapshot.source === "file" ? null : loopFromReport(snapshot);
        if (loop !== undefined && this.store.getState().loop === startingState.loop) this.store.setState({ loop });
        const { planModeEnabled } = snapshot;
        const known = this.store.getState().planMode;
        // The live agent settles what the journal has not shown yet. A known
        // state comes from an entry or a reply; those still win.
        if (typeof planModeEnabled === "boolean" && known === null && startingState.planMode === null) {
          this.applyPlanModeReply(path, { enabled: planModeEnabled });
        }
      }
      // A push can supersede the board without superseding that writer's capabilities.
      const current = this.store.getState();
      if (ticket !== null && this.todoSeedTicket === ticket && current.sessionPath === path && !current.authRejected
        && sameSessionBinding(todoBinding, selectSessionAuthority(current, path))
        && isJsonObject(snapshot) && snapshot.source !== "file") {
        const ownerTodos = current.ownerTodos === startingState.ownerTodos ? parseTodoBoard(snapshot.todoPhases) : undefined;
        const todoEditingSupported = snapshot.todoEditingSupported;
        if (ownerTodos !== undefined || typeof todoEditingSupported === "boolean") this.store.setState({
          ownerTodos: ownerTodos ?? current.ownerTodos,
          todoEditingSupported: typeof todoEditingSupported === "boolean" ? todoEditingSupported : current.todoEditingSupported,
        });
      }
    } catch {
      // A passive snapshot: the next owner event or peek corrects it.
    }
  }

  /** Restore one journal record at a time; acknowledge only durable local drafts. */
  private async recoverWithdrawnQueue(path: string, namespace = this.queueNamespace): Promise<void> {
    const key = `${namespace}\0${path}`;
    if (this.queueRecoveryInFlight.has(key)) return;
    this.queueRecoveryInFlight.add(key);
    try {
      while (this.activeSession === path && this.queueNamespace === namespace) {
        const reply = await this.request<JsonObject>("/api/rpc", {
          method: "POST", body: JSON.stringify({ sessionPath: path, command: "get_queue_recovery", params: {} }),
        });
        const data = reply.data as JsonObject | undefined;
        if (!Array.isArray(data?.recoveries) || !data.recoveries.length) return;
        for (const record of data.recoveries) {
          if (this.queueNamespace !== namespace || getOfflineQueueNamespace() !== namespace) return;
          if (!isJsonObject(record) || record.sessionPath !== path || typeof record.id !== "string") throw new Error("Invalid queued-content recovery record");
          const withdrawn = parseWithdrawnQueue(record.data);
          if (!withdrawn || withdrawn.recoveryPending) throw new Error("Queued content is not ready to recover");
          const notice = await restoreWithdrawnDraft(path, withdrawn, namespace, record.id);
          await this.acknowledgeQueueRecovery(path, record.id, namespace);
          if (notice && this.activeSession === path && this.queueNamespace === namespace) showToast(notice);
        }
        if (data.hasMore !== true) return;
      }
    } catch (error) {
      // A read-only device cannot withdraw anything, and /api/rpc refuses it (403).
      const refused = error instanceof Error && "status" in error && error.status === 403;
      if (!refused && this.activeSession === path && this.queueNamespace === namespace)
        this.store.getState().setError(this.errorMessage(error, "Queued content remains saved on its owner; reconnect to retry recovery"));
    } finally {
      this.queueRecoveryInFlight.delete(key);
    }
  }

  /** Idempotent: the daemon treats an already-acknowledged record as done. */
  async acknowledgeQueueRecovery(sessionPath: string, recoveryId?: string, namespace = this.queueNamespace): Promise<void> {
    if (!recoveryId) return;
    if (this.queueNamespace !== namespace || getOfflineQueueNamespace() !== namespace)
      throw new Error("Connection changed; recovered content is saved and its owner retains the recovery record");
    await this.request("/api/rpc", {
      method: "POST", body: JSON.stringify({ sessionPath, command: "acknowledge_queue_recovery", params: { recoveryId } }),
    });
  }

  /**
   * Cancel omp's pending auto-retry (the turn then ends with the provider
   * error). Resolves to a refusal to show, or null once cancelled. The line is
   * cleared at once because omp's own end event for a cancelled backoff is not
   * guaranteed, and a countdown left running after Cancel reads as ignored.
   */
  async abortRetry(): Promise<string | null> {
    const path = this.activeSession;
    const result = (await this.execRpc("abort_retry")) as JsonObject;
    if (result.ok === false) return typeof result.error === "string" ? result.error : "Couldn't cancel the retry";
    if (path === this.activeSession) this.store.getState().setAutoRetry(null);
    return null;
  }

  /**
   * Drop the exact held occurrence selected from the owner's snapshot. The
   * chip list re-arrives as a `queue_update`; matching text is never identity.
   * With `restore` false the caller discards the content, so a journalled
   * record that was too large to return inline is acknowledged at once.
   */
  async removeQueuedMessage(queue: "steering" | "followUp", message: string, itemId: string, restore = true): Promise<{
    removed: boolean; withdrawn: WithdrawnQueue; namespace: string; sessionPath: string | null;
  }> {
    const namespace = this.queueNamespace;
    const sessionPath = this.activeSession;
    const gen = this.generation;
    const { queuedMessages, apply } = this.store.getState();
    const had = new Map<string, boolean>();
    for (const { commandId, state, receipt } of this.getSavedPrompts()) {
      if (state === "failed") had.set(`local:${commandId}`, false);
      else if (receipt) had.set(`local:${commandId}`, receipt.createdAt + this.clockShift <= this.queueAsOf);
    }
    const sent = sentBehind(queuedMessages, this.transcript.waiting, itemId, had);
    const result = (await this.execRpc("remove_queued_message", { itemId, queue })) as JsonObject;
    const data = result.data as JsonObject | undefined;
    // The chip goes with omp's word of its queue. The bubble of a message sent from here nobody else takes away.
    if ((data?.removed === true || data?.recoveryPending === true) && sessionPath && this.isCurrent(gen, sessionPath)) apply({ type: "withdrawn", ...(sent ? { id: sent } : { texts: [message] }) });
    if (data?.recoveryPending === true && sessionPath) {
      if (restore) await this.recoverWithdrawnQueue(sessionPath, namespace);
      else await this.acknowledgeQueueRecovery(sessionPath, typeof data.recoveryId === "string" ? data.recoveryId : undefined, namespace);
      return { removed: true, namespace, sessionPath, withdrawn: { messages: [], imagesDropped: false, truncated: false } };
    }
    return {
      removed: data?.removed === true, namespace, sessionPath,
      withdrawn: {
        messages: [{ text: typeof data?.text === "string" ? data.text : message, images: parseQueueImages(data?.images) }],
        imagesDropped: data?.imagesDropped === true, truncated: data?.truncated === true,
        recoveryId: typeof data?.recoveryId === "string" ? data.recoveryId : undefined,
      },
    };
  }

  /**
   * Move a held follow-up to the steering queue so it lands at the next
   * opportunity. Never falls back to `steer`: that would enqueue a duplicate.
   */
  async promoteQueuedMessage(_message: string, itemId: string): Promise<boolean> {
    if (!this.activeSession || !selectCanPromoteQueuedMessage(this.store.getState(), this.activeSession))
      throw new Error("This session owner cannot send queued messages now.");
    const result = (await this.execRpc("promote_queued_message", { itemId })) as JsonObject;
    return (result.data as JsonObject | undefined)?.promoted === true;
  }

  /**
   * Run a `goal` op (get/create/resume/pause/drop) on the active session and
   * show its result at once; the `goal_updated` that follows agrees with it.
   */
  async runGoal(op: "get" | "create" | "resume" | "pause" | "drop", params: { objective?: string; token_budget?: number } = {}): Promise<GoalSnapshot | null> {
    const sessionPath = this.activeSession;
    const gen = this.generation;
    const result = (await this.execRpc("goal", { op, ...params })) as JsonObject;
    if (sessionPath && this.isCurrent(gen, sessionPath) && this.store.getState().sessionPath === sessionPath) {
      const state = this.store.getState();
      state.setGoal(reduceGoal(state.goal, result.data));
    }
    return this.store.getState().goal;
  }

  /**
   * Abort `target` (default: the active session). Same tap-time capture as
   * sendPrompt: stopping session A must never abort session B just because a
   * switch landed in between.
   *
   * Resolves `false` only when the daemon says no agent was running (its
   * process had already exited; the daemon settles the stale turn and pushes
   * the idle state itself), `true` otherwise.
   *
   * Messages omp was still holding are withdrawn rather than run after the
   * stop (`restoreQueue`). Their chips and optimistic echoes go, and
   * `onWithdrawn` receives their original text and photos for the composer; their receipts settle
   * as stopped, so the outbox never re-sends them.
   */
  async abortTurn(target?: string | null, onWithdrawn?: (
    withdrawn: WithdrawnQueue, destination: { namespace: string; sessionPath: string },
  ) => void | Promise<void>): Promise<boolean> {
    const sessionPath = target ?? this.activeSession;
    const namespace = this.queueNamespace;
    const gen = this.generation;
    if (!sessionPath) return true;
    try {
      if (selectSessionCapability(this.store.getState(), sessionPath, "stop") === false)
        throw new Error("This session owner does not allow stopping the agent.");
      const result = await this.request<JsonObject>("/api/abort", {
        method: "POST",
        body: JSON.stringify({ sessionPath, restoreQueue: true }),
      });
      const withdrawn = parseWithdrawnQueue(result?.withdrawn);
      if (withdrawn) {
        const state = this.store.getState();
        if (this.isCurrent(gen, sessionPath) && state.sessionPath === sessionPath) {
          // omp's queue is empty now; an older passive seed must not refill it.
          this.queueSeedTicket = null;
          state.setQueuedMessages(NO_QUEUED_MESSAGES);
          state.apply({ type: "withdrawn", texts: withdrawn.messages.map((message) => message.text) });
        }
        if (withdrawn.recoveryPending) await this.recoverWithdrawnQueue(sessionPath, namespace);
        else {
          if (withdrawn.messages.length || withdrawn.imagesDropped || withdrawn.truncated) {
            if (onWithdrawn) await onWithdrawn(withdrawn, { namespace, sessionPath });
            else await restoreWithdrawnDraft(sessionPath, withdrawn, namespace);
          }
          // Stop already succeeded; a failed acknowledgement only means the
          // journal replays this record, which the draft de-duplicates.
          await this.acknowledgeQueueRecovery(sessionPath, withdrawn.recoveryId, namespace).catch(() => undefined);
        }
      }
      return result?.stopped !== false;
    } catch (error) {
      if (!this.isCurrent(gen, sessionPath)) throw error;
      this.store
        .getState()
        .setError(this.errorMessage(error, "Could not stop the agent"));
      throw error;
    }
  }

  /** Prepare text for explicit review without replacing the user's composer. */
  prepareEditorDraft(path: string, text: string): boolean {
    if (this.activeSession !== path || this.store.getState().authRejected
      || this.queueNamespace !== getOfflineQueueNamespace()) return false;
    const draft = prepareExtensionDraft(this.queueNamespace, path, text);
    this.store.getState().setExtensionFeedback((state) => ({ ...state, editorDraft: draft }));
    return true;
  }

  consumeEditorDraft(path: string, id: string): void {
    if (this.activeSession !== path || this.store.getState().authRejected
      || this.queueNamespace !== getOfflineQueueNamespace()) return;
    consumeExtensionDraft(this.queueNamespace, path, id);
    this.store.getState().setExtensionFeedback((state) =>
      state.editorDraft?.id === id ? { ...state, editorDraft: null } : state);
  }

  /**
   * HTTP success proves a child pipe handoff, not callback acceptance. Fence
   * completion by generation as well as path: switch-away/back can reuse ids.
   */
  async answerExtensionDialog(id: string, response: ExtensionDialogResponse, expectedSession = this.activeSession): Promise<void> {
    const sessionPath = this.activeSession;
    const generation = this.generation;
    if (!sessionPath || sessionPath !== expectedSession) throw new Error("That question belongs to another session.");
    const close = (): void => {
      if (this.isCurrent(generation, sessionPath))
        this.store.getState().setExtensionDialogs((state) => closeExtensionDialog(state, id));
    };
    try {
      await this.request("/api/panes/answer", {
        method: "POST",
        body: JSON.stringify({ sessionPath, requestId: id, response }),
      });
      if (this.isCurrent(generation, sessionPath))
        this.store.getState().setExtensionDialogs((state) => markExtensionDialogDelivery(state, id, "handoff"));
    } catch (error) {
      if (error instanceof Error && error.message === "that question is no longer waiting") close();
      throw error;
    }
  }

  sendAgentCommand(command: string, agentId = "", text?: string): void {
    this.sendSocketFrame({ type: "agent-cmd", cmd: command, agentId, text });
  }

  /** Warm the next backward read without moving the cursor, evicting rows or
   * mounting offscreen markdown. A failure leaves the real scroll free to retry. */
  prefetchEarlier(): void {
    const path = this.activeSession;
    const { historyCursor: cursor } = this.store.getState();
    if (!path || cursor === null || this.earlierInFlight || this.earlierPrefetch || this.activeRevealWindow()) return;
    // A speculative read must not change the active model, even if a late
    // response names the same cursor as a replacement branch. Only reuse
    // its entries. Authoritative tail and live updates own configuration.
    const page = this.fetchHistory(path, { before: cursor, id: this.transcript.lines[0]?.id, limit: this.earlierLimit }).catch(() => null);
    this.earlierPrefetch = { path, generation: this.generation, cursor, page };
  }

  /**
   * Load the page above the current transcript. `historyCursor` is the byte
   * offset of the oldest line we hold; the daemon returns the entries that end
   * strictly before it, so pages never overlap and never skip
   * (src/sessions/jsonl.rs:628-639). A window replaced while the page was on
   * its way does not start there, and the record then leaves the page out.
   */
  async loadEarlier(): Promise<boolean> {
    const sessionPath = this.activeSession;
    const cursor = this.store.getState().historyCursor;
    if (!sessionPath || cursor === null || this.earlierInFlight) return true;
    const reveal = this.revealWindow;
    // Auto-prefetch must not move the freshly revealed span during paint/scroll.
    if (reveal && this.activeRevealWindow() && this.store.getState().messages.some((message) => message.sourceEntryId === reveal.entryId)) return true;
    const gen = this.generation;
    this.earlierInFlight = true;
    let finish!: () => void;
    this.earlierFinished = new Promise<void>((resolve) => { finish = resolve; });
    this.store.getState().setLoadingEarlier(true);
    let ok = true;
    try {
      const warm = this.earlierPrefetch;
      this.earlierPrefetch = null;
      const oldest = this.transcript.lines[0]?.id;
      const cached = warm && warm.path === sessionPath && warm.generation === gen && warm.cursor === cursor
        ? await warm.page : null;
      if (!this.isCurrent(gen, sessionPath) || this.store.getState().historyCursor !== cursor) return true;
      const page = cached ?? await this.fetchHistory(sessionPath, {
        before: cursor, id: oldest,
        // An explicit jump has a known destination. Do not make a 1,500-tool
        // conversation pay a round trip for each folded row on the way there.
        limit: this.activeRevealWindow() ? Math.min(HISTORY_MAX_PAGE, this.windowMessages) : this.earlierLimit,
      });
      if (!this.isCurrent(gen, sessionPath)) return true;
      if (page.lost) return await this.seedTail();
      const before = this.store.getState().messages;
      if (!this.takePage(page.entries ?? [], { from: normalizeOffset(page.nextBefore), to: cursor, before: oldest },
        { older: true, configured: page.sessionModel !== undefined })) return true;
      if (!cached) this.adoptHistoryConfiguration(page);
      // A page is a fixed number of ENTRIES, and a tool-heavy conversation is
      // mostly tool entries that fold into one collapsed run: on a real 2,586
      // entry session a page added a single row. Widen the next page while pages
      // keep coming back thin, so auto-loading reaches readable history in a few
      // requests instead of dozens; reset as soon as a page is substantial.
      // Count what the reader would SEE: user turns and replies with prose. Tool
      // and thinking turns fold into one collapsed run, so counting them made a
      // page of 50 tool calls look substantial.
      const { messages } = this.store.getState();
      const visible = messages.slice(0, messages.length - before.length)
        .filter((m) => m.role === "user" || m.parts.some((p) => p.kind === "text" || p.kind === "async-notify") || (m.parts.length === 0 && m.text !== "")).length;
      this.earlierLimit = visible < EARLIER_THIN_PAGE ? Math.min(this.earlierLimit * 2, HISTORY_MAX_PAGE) : HISTORY_PAGE;
      this.enforceWindow(true);
      // When the initial 20-entry tail folded into a thin screenful (<12 rows,
      // e.g. tool-heavy sessions where 20 entries = 1–3 collapsed rows), save
      // the wider window so reopening paints a full screenful at once instead
      // of re-chaining 4 backward history pages from 1 collapsed row.
      if (before.length < 12 && this.awaitsNewest()) this.persistCurrentTail(sessionPath);
    } catch (error) {
      ok = false;
      if (this.isCurrent(gen, sessionPath))
        this.store.getState().setError(this.errorMessage(error, "Could not load earlier messages"));
    } finally {
      if (this.isCurrent(gen, sessionPath)) {
        this.earlierInFlight = false;
        this.store.getState().setLoadingEarlier(false);
      }
      finish();
    }
    return ok;
  }

  /** Timeline text is a preview, and the selected turn may be on another
   * branch. Read just that entry without moving the chat's viewport or leaf.
   * A rewritten file invalidates the offset, never substitute a nearby turn. */
  async readEditablePrompt(sessionPath: string, entryId: string, endOffset: number | null): Promise<UiMessage | null> {
    const generation = this.generation;
    if (!entryId.trim() || !this.isCurrent(generation, sessionPath)) return null;
    const loaded = this.store.getState().messages.find(row => row.sourceEntryId === entryId && row.role === "user");
    if (loaded) return loaded;
    if (endOffset == null || !Number.isSafeInteger(endOffset) || endOffset <= 0) return null;
    const { entries } = await this.fetchHistory(sessionPath, { before: endOffset, limit: 1 });
    const [entry] = entries;
    if (!this.isCurrent(generation, sessionPath) || entry?.id !== entryId || entry.type !== "message" || entry.message?.role !== "user") return null;
    return entryToUiMessage(entry, 0);
  }

  /**
   * Load history until the transcript holds `entryId`: a Timeline tap on a
   * turn older than the loaded window used to search the DOM and do nothing.
   * Returns to the live edge first when the window stops short of it, then
   * pages back, bounded by REVEAL_MAX_PAGES. "off-branch" as soon as the turn is known to sit on a
   * branch the chat does not show (the branch filter dropped it);
   * "unreachable" when it stays out of reach otherwise.
   */
  async revealEntry(entryId: string, shouldApply: () => boolean = () => true): Promise<RevealResult> {
    const sessionPath = this.activeSession;
    if (!sessionPath || !shouldApply()) return "unreachable";
    // A warm tail can render before the new visit has its history cursor.
    // Paging from that provisional window would declare older entries lost.
    const opening = this.openingHistory;
    if (opening && !opening.settled) {
      await opening.ready;
      if (!this.isCurrent(opening.generation, sessionPath) || !shouldApply()) return "unreachable";
    }
    const reveal = {
      entryId, sessionPath, generation: this.generation, shouldApply,
    };
    this.revealWindow = reveal;
    const current = () => this.revealWindow === reveal && this.activeRevealWindow();
    const settled = (): RevealResult | null => {
      if (!current()) return "unreachable";
      return this.store.getState().messages.some((m) => m.sourceEntryId === entryId)
        ? "revealed" : this.transcript.abandoned.has(entryId) ? "off-branch" : null;
    };
    let result: RevealResult = "unreachable";
    try {
      let known = settled();
      if (known) return (result = known);
      const stopsShort = () => this.store.getState().evictedBottom > 0;
      if (stopsShort()) await this.seedTail(false, () => current() && stopsShort());
      if (!current()) return result;
      if (this.earlierInFlight) {
        if (!this.earlierFinished) return result;
        await this.earlierFinished;
      }
      for (let page = 0; page < REVEAL_MAX_PAGES; page++) {
        if ((known = settled())) return (result = known);
        if (this.earlierInFlight) return result;
        if (this.store.getState().historyCursor === null || !(await this.loadEarlier())) return result;
      }
      return (result = settled() ?? "unreachable");
    } finally {
      // A successful reveal must survive React's paint and the scroll settle.
      // Its caller releases the pin; failure cannot leave a viewport override.
      if (result !== "revealed") this.releaseRevealedEntry(entryId, shouldApply);
    }
  }

  /** End a reveal's paint/scroll handoff without releasing a newer same-id jump. */
  releaseRevealedEntry(entryId: string, shouldApply?: () => boolean): void {
    const reveal = this.revealWindow;
    if (!reveal || reveal.entryId !== entryId || (shouldApply && reveal.shouldApply !== shouldApply)) return;
    this.revealWindow = null;
    if (this.isCurrent(reveal.generation, reveal.sessionPath)) this.enforceWindow();
  }

  /**
   * Jump to the newest rows when the window stops short of them. Where the span
   * in between was never read or was let go, the tail of the file is held alone.
   * Returns false when nothing is missing there and the caller should just scroll.
   */
  async jumpToLatest(shouldApply: () => boolean = () => true): Promise<boolean> {
    const stopsShort = () => this.store.getState().evictedBottom > 0;
    if (!stopsShort()) return false;
    // The reader has left the turn a Timeline tap went to.
    this.revealWindow = null;
    // The newest rows can be read another way while this page is on its way, and go further than it does.
    return this.seedTail(false, () => shouldApply() && stopsShort());
  }

  /** Hold the tail of the file: `alone`, or with the rows held next to it, as long as none of them were let go. */
  private async seedTail(alone = true, shouldApply: () => boolean = () => true): Promise<boolean> {
    const sessionPath = this.activeSession;
    if (!sessionPath) return false;
    const gen = this.generation;
    track("history", { read: "latest" });
    const { heard } = this.transcript;
    try {
      const page = await this.fetchHistory(sessionPath, { limit: HISTORY_PAGE });
      if (!this.isCurrent(gen, sessionPath) || !shouldApply()) return false;
      // Every line heard of by then was in the file. One that ends before it has got shorter: what was heard says nothing
      // now, and the rows held would wait for ever for the rest.
      const isShorter = (normalizeOffset(page.endOffset) ?? 0) < heard;
      if (isShorter) this.store.getState().apply({ type: "adrift" });
      if (alone || isShorter || this.transcript.below > 0 || !this.takeTail(page)) this.takeTail(page, true);
      this.store.getState().setError(null);
      this.recordSuccess();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read on below the window by cursor, as the reader nears its end: the
   * mirror of `loadEarlier`. Scrolling down through a long chat slides the
   * window the way scrolling up does. Reseeding from the tail instead swapped
   * every row under the reader, which read as the bottom loading in again.
   * Returns false when the read failed or was superseded.
   */
  async loadLater(): Promise<boolean> {
    const sessionPath = this.activeSession;
    if (!sessionPath) return false;
    // One read at a time; the one running will report the next cursor.
    if (this.store.getState().evictedBottom === 0 || this.laterInFlight || this.activeRevealWindow()) return true;
    const { lines, gap } = this.transcript;
    const cursor = this.store.getState().evictedBottomAfter!;
    const gen = this.generation;
    this.laterInFlight = true;
    track("history", { read: "later", dropped: this.store.getState().evictedBottom });
    try {
      const after = lines[gap < 0 ? lines.length - 1 : gap - 1]?.id;
      const page = await this.fetchHistory(sessionPath, { after: cursor, id: after });
      if (!this.isCurrent(gen, sessionPath)) return false;
      if (page.lost) return await this.seedTail();
      const end = normalizeOffset(page.endOffset);
      if (end === null || !this.takePage(page.entries ?? [], { from: page.from ?? cursor, to: end, after }, { later: true })) return false;
      if (page.more && this.transcript.below === 0) this.store.getState().apply({ type: "behind" });
      return true;
    } catch (error) {
      if (this.isCurrent(gen, sessionPath))
        this.store.getState().setError(this.errorMessage(error, "Could not load newer messages"));
      return false;
    } finally {
      if (this.isCurrent(gen, sessionPath)) this.laterInFlight = false;
    }
  }

  /**
   * Read the tail again after an in-place tree move. Which rows the move left
   * behind follows from the file's newest line, so the page brings that line;
   * what the abandoned turns said of the model, plan and context is forgotten
   * and taken from the tail as well. False when the rows held are not the
   * newest: the read failed or, with `keepsPlace`, the reader is among rows
   * too far up for the new ones to join.
   */
  async reloadBranch(keepsPlace = false): Promise<boolean> {
    const sessionPath = this.activeSession;
    if (!sessionPath) return false;
    const gen = this.generation;
    const resyncVersion = this.resyncVersion;
    track("history", { read: "branch" });
    const modelBefore = this.store.getState().sessionModel;
    try {
      const page = await this.fetchHistory(sessionPath, { limit: HISTORY_PAGE });
      if (!this.isCurrent(gen, sessionPath)) return false;
      this.forgetBranch();
      if (this.store.getState().sessionModel === modelBefore) {
        const model = { ...modelBefore };
        delete model.thinkingLevel;
        delete model.effectiveThinkingLevel;
        delete model.modelFallback;
        delete model.ctxPercent;
        delete model.measuredContext;
        delete model.contextMeasuredAfter;
        this.store.setState({ sessionModel: model, sessionModelProvenance: {}, sessionModelAuthority: null });
        this.modelEntryAt = 0;
        this.thinkingEntryAt = 0;
        this.fallbackEntryAt = 0;
      }
      this.store.getState().setContextBoundary(null);
      // The move may have left plan mode behind with the turns it abandoned;
      // the new tail says what holds now.
      this.store.getState().setPlanMode(null);
      const markers = timelineMarkers(0);
      clearTimelineMarkers();
      // Where the reader is now: he can have started to scroll while the page was on its way.
      const isNewest = this.takeTail(page) || (!keepsPlace || this.staysWithNewest()) && this.takeTail(page, true);
      // The page has brought its own. Those above it go with the rows they stand between.
      const { lines, abandoned } = this.transcript, held = new Set(lines.map(({ id }) => id));
      this.addMarkers(markers.filter(({ entryId }) => entryId !== undefined && held.has(entryId) && !abandoned.has(entryId)));
      this.store.getState().setError(null);
      this.store.getState().setStaleHistory(null);
      if (isNewest && resyncVersion === this.resyncVersion) this.resyncPending = false;
      this.recordSuccess();
      this.persistCurrentTail(sessionPath);
      void this.seedQueuedMessages(gen, sessionPath, false);
      return isNewest;
    } catch (error) {
      if (this.isCurrent(gen, sessionPath))
        this.store.getState().setError(this.errorMessage(error, "Could not refresh conversation"));
      return false;
    }
  }

  /**
   * Forward catch-up: ask only for what landed after the bytes we already have
   * (src/server/http.rs:758-803, `after` branch). Used on reconnect, on `poll`, on
   * `resync` and when the tab becomes visible — all the cases where the socket
   * may have missed appends. Refetching the tail instead would re-download
   * what we hold and would clobber pages the user scrolled up to.
   */
  async catchUp(reason: string): Promise<void> {
    await this.catchUpWithResult(reason);
  }

  /**
   * The newest page starts past the rows held. What lies between is read when
   * that takes one page. Otherwise a reader at the end gets the newest page at
   * once, and one who scrolls among the rows above keeps them.
   */
  private async closeGap(newest: OmpHistoryPage): Promise<void> {
    const { generation, activeSession } = this;
    const isClosed = await this.catchUpWithResult("gap", 1);
    if (isClosed || !activeSession || !this.isCurrent(generation, activeSession) || this.catchUpInFlight || this.transcript.heard <= this.transcript.to) return;
    if (!this.staysWithNewest()) return this.store.getState().apply({ type: "behind" });
    this.takeTail(newest, true);
    this.persistCurrentTail(activeSession);
  }

  private async catchUpWithResult(reason: string, maxPages = CATCH_UP_PAGES): Promise<boolean> {
    const sessionPath = this.activeSession;
    if (!sessionPath) return false;
    const owes = reason === "resync" ? "resync" : reason === "poll" || reason === "gap" ? "poll" : null;
    if (owes) {
      this.resyncPending = true;
      this.resyncVersion++;
    }
    if (document.visibilityState === "hidden") {
      track("sync", { why: reason, skipped: "hidden" });
      return false;
    }
    if (this.catchUpInFlight) {
      // The running fetch may predate what this frame reports: run once more
      // when it lands. A resync outranks a poll.
      if (owes && this.catchUpOwed !== "resync") this.catchUpOwed = owes;
      track("sync", { why: reason, skipped: "one running" });
      return false;
    }
    const opening = this.openingHistory;
    if (opening && opening.generation === this.generation && !opening.pageApplied) {
      if (owes && this.catchUpOwed !== "resync") this.catchUpOwed = owes;
      track("sync", { why: reason, skipped: "still opening" });
      // Retry and Reload are the reader asking for the page that never came;
      // its one automatic read has already failed.
      if (reason === "manual") {
        opening.fallbackStarted = false;
        this.startInitialHistoryFallback(opening);
        this.reviveSocket(false, true);
      }
      return false;
    }
    const now = Date.now();
    const cooldown = CATCH_UP_COOLDOWN_MS - (now - this.lastCatchUpAt);
    if (cooldown > 0) {
      // Coalesce a burst into this trailing fetch; never drop it.
      if (owes && this.catchUpTimer === null) {
        const timer = window.setTimeout(() => {
          if (this.catchUpTimer !== timer) return;
          this.catchUpTimer = null;
          void this.catchUpWithResult(owes);
        }, cooldown);
        this.catchUpTimer = timer;
      }
      track("sync", { why: reason, skipped: "too soon", retry: owes !== null });
      return false;
    }
    // Cancel scheduling, not the recovery debt. Only a successful page can
    // settle it, and a hint arriving during this read belongs to a newer version.
    if (this.catchUpTimer !== null) window.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    this.catchUpOwed = null;
    const recovering = this.resyncPending;
    const resyncVersion = this.resyncVersion;
    const gen = this.generation;
    this.lastCatchUpAt = now;
    this.catchUpInFlight = true;
    const began = performance.now();
    const note: Fields = { why: reason, result: "superseded" };
    const reread = async (keepsPlace = false) => {
      const isNewest = await this.reloadBranch(keepsPlace);
      if (isNewest || !keepsPlace) note.result = "reloaded";
      return isNewest;
    };
    try {
      const { to: offset, lines } = this.transcript;
      const newest = lines.at(-1);
      note.after = offset;
      const feedbackSequence = this.feedbackIngressSequence;
      const feedbackReset = this.feedbackResetSequence;
      const feedbackBefore = this.store.getState().extensionFeedback;
      const dialogsBefore = this.store.getState().extensionDialogs;
      const dialogLifecycle = this.dialogLifecycleSequence;
      const authorityBefore = this.store.getState().sessionAuthorities[sessionPath];
      const draftBefore = feedbackBefore.editorDraft;
      let page = await this.fetchHistory(sessionPath, newest ? { after: offset, id: newest.id, feedback: true } : { limit: HISTORY_PAGE, feedback: true });
      if (!this.isCurrent(gen, sessionPath)) return false;
      if (page.lost) return await reread();
      const from = page.from ?? offset;
      // One full page is not the whole gap. Stopping there left the chat at an
      // old point, looking finished, until the next message was written. Nor is
      // it closed while a line heard of meanwhile lies past what was read. Read
      // it all before merging: the branch is judged from its newest entry.
      const entries = [...(page.entries ?? [])];
      let reached = normalizeOffset(page.endOffset) ?? offset;
      let more = page.more === true;
      for (let pages = 1; newest && pages < maxPages && (more || this.transcript.heard > reached); pages++) {
        note.pages = pages + 1;
        page = await this.fetchHistory(sessionPath, { after: reached, id: entries.at(-1)?.id ?? newest.id, feedback: true });
        if (!this.isCurrent(gen, sessionPath)) return false;
        if (page.lost) return await reread();
        entries.push(...(page.entries ?? []));
        more = page.more === true;
        const end = normalizeOffset(page.endOffset) ?? reached;
        if (end <= reached) break;
        reached = end;
      }
      // Too far to read it all. A reader at the end wants the end; one who is
      // elsewhere keeps his rows, and reads on from them when he gets there.
      if (more && this.awaitsNewest()) {
        // `closeGap` holds the newest page already.
        if (maxPages < CATCH_UP_PAGES) return false;
        if (await reread(true)) return true;
        if (!this.isCurrent(gen, sessionPath)) return false;
      }
      const authority = parseSessionAuthority(page.sessionState);
      const current = this.store.getState().sessionAuthorities[sessionPath];
      const feedback = page.extensionFeedback;
      if (feedback && authority && current
        && authority.daemonInstanceId === current.daemonInstanceId
        && authority.bindingEpoch === current.bindingEpoch
        && feedbackReset === this.feedbackResetSequence
        && (!authorityBefore || authority.daemonInstanceId !== authorityBefore.daemonInstanceId
          || authority.bindingEpoch !== authorityBefore.bindingEpoch
          || authority.revision >= authorityBefore.revision)
        && !this.store.getState().authRejected) {
        this.store.getState().setExtensionFeedback((state) => {
          // A live question/status or authority update must not suppress an
          // unrelated missed failure. Only stable notices can cross that race;
          // mutable surfaces still require the complete freshness fence.
          if (authority.revision < current.revision || feedbackSequence !== this.feedbackIngressSequence)
            return recoverExtensionNotices(state, feedback, feedbackBefore, this.queueNamespace, sessionPath);
          // A local preparation/consumption made while HTTP was in flight is
          // newer than its replay. Keep it without retaining stale surfaces.
          const snapshot = state.editorDraft === draftBefore ? feedback : {
            ...feedback,
            requests: Array.isArray(feedback.requests)
              ? feedback.requests.filter((request) => !isJsonObject(request) || request.method !== "set_editor_text")
              : undefined,
          };
          return reduceExtensionFeedback(state, snapshot, this.queueNamespace, sessionPath);
        });
      }
      const dialogs = page.extensionDialogs;
      if (isJsonObject(dialogs) && authority && current
        && authority.owner.kind === "child" && current.owner.kind === "child"
        && authority.daemonInstanceId === current.daemonInstanceId
        && authority.bindingEpoch === current.bindingEpoch
        && dialogLifecycle === this.dialogLifecycleSequence
        && (!authorityBefore || authority.daemonInstanceId !== authorityBefore.daemonInstanceId
          || authority.bindingEpoch !== authorityBefore.bindingEpoch
          || authority.revision >= authorityBefore.revision)
        && !this.store.getState().authRejected) {
        this.store.getState().setExtensionDialogs((state) =>
          reduceExtensionDialogSnapshot(state, dialogs, Date.now(), dialogsBefore));
      }
      // Set the pending/complete branch contract before inspecting page receipts.
      this.adoptHistoryConfiguration(page);
      const configured = page.sessionModel !== undefined;
      // The page snapshot was reconciled by `fetchHistory` at request time; do
      // not reapply a delayed response as fresh evidence here.
      if (!newest) this.takeTail(page);
      else if (!this.takePage(entries, { from, to: reached, after: newest.id }, { configured })) {
        note.result = "reloaded";
        return false;
      }
      if (more) {
        if (this.staysWithNewest()) {
          if (maxPages < CATCH_UP_PAGES) return false;
          if (await reread(true)) return true;
          if (!this.isCurrent(gen, sessionPath)) return false;
        }
        this.store.getState().apply({ type: "behind" });
      }
      this.store.getState().setError(null);
      this.store.getState().setStaleHistory(null);
      if (resyncVersion === this.resyncVersion) this.resyncPending = false;
      this.resyncRetryUsed = false;
      this.recordSuccess();
      if (entries.length > 0) this.persistCurrentTail(sessionPath);
      note.result = "done";
      note.entries = entries.length;
      note.end = reached;
      return true;
    } catch (error) {
      if (!this.isCurrent(gen, sessionPath)) return false;
      note.result = "failed";
      note.error = noticeText(this.errorMessage(error, ""));
      const ejected = this.recordFailure();
      if (ejected) return false;
      this.store
        .getState()
        .setError(this.errorMessage(error, "Could not refresh conversation"));
      // A healthy OPEN socket may keep heartbeating forever after this failed
      // read. Retry actual missing-history recovery once, not generic requests.
      // The same timer is canceled on hide/close/dispose, leaving truthful debt
      // for an explicit restore, fresh daemon hint or manual retry after exhaustion.
      // The page can hide while fetchHistory is awaited; TS retains the earlier
      // visibility narrowing across that await, so re-read the full state type.
      if (recovering && this.resyncPending && !this.resyncRetryUsed &&
        !this.store.getState().authRejected && (document.visibilityState as DocumentVisibilityState) !== "hidden" &&
        this.catchUpTimer === null) {
        this.resyncRetryUsed = true;
        const timer = window.setTimeout(() => {
          if (this.catchUpTimer !== timer) return;
          this.catchUpTimer = null;
          if (!this.isCurrent(gen, sessionPath)) return;
          void this.catchUpWithResult("resync");
        }, CATCH_UP_COOLDOWN_MS);
        this.catchUpTimer = timer;
      }
      return false;
    } finally {
      note.ms = Math.round(performance.now() - began);
      track("sync", note);
      if (this.isCurrent(gen, sessionPath)) {
        this.catchUpInFlight = false;
        const owed = this.catchUpOwed;
        this.catchUpOwed = null;
        if (owed) void this.catchUpWithResult(owed);
      }
    }
  }

  private cancelOwedCatchUp(): void {
    if (this.catchUpTimer !== null) window.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = null;
    this.catchUpOwed = null;
    this.resyncPending = false;
    this.resyncVersion++;
    this.resyncRetryUsed = false;
  }

  async reloadHistory(): Promise<void> {
    this.resyncRetryUsed = false;
    this.lastCatchUpAt = 0;
    await this.catchUp("manual");
  }
  /**
   * Undo dispose() for the component that owns this instance. StrictMode runs
   * App's dispose cleanup between its two effect setups; a chat booted from a
   * deep link never starts polling or opens a listing on its own, so without
   * an explicit resume its listing was never fetched (empty switcher, header
   * reading "Session"). Listing entry points stay inert while disposed (a
   * retired credential's controller must not fetch), and dispose() already
   * advanced the lifetime, so reads begun before it stay fenced.
   */
  resume(): void {
    this.disposed = false;
    this.bindVisibility();
    this.startOfflineTicker();
  }
  dispose(): void {
    this.disposed = true;
    ++this.authenticationGeneration;
    this.rejectedGeneration = null;
    // The shared store outlives credential-dependent controllers. A later
    // start/open can resume this instance, but must never revive its old reads.
    ++this.sessionsListingLifetime;
    ++this.sessionsListingGeneration;
    this.sessionsCacheHydrated = false;
    this.stopSessionsPolling();
    this.notificationInbox.stop();
    this.stopOfflineTicker();
    this.stopLivenessProbe();
    this.stopWatchdog();
    this.unbindVisibility();
    this.closeSession();
  }

  private async fetchHistory(
    path: string,
    // `id`: the entry the cursor stands at, so the daemon can tell when a rewrite of the file has moved it.
    cursor: { before?: number; after?: number; id?: string; limit?: number; feedback?: boolean },
  ): Promise<OmpHistoryPage> {
    const params = new URLSearchParams({ session: path });
    if (cursor.feedback) params.set("feedback", "true");
    if (cursor.id !== undefined) params.set("id", cursor.id);
    if (cursor.after !== undefined) params.set("after", String(cursor.after));
    else {
      if (cursor.before !== undefined) params.set("before", String(cursor.before));
      params.set("limit", String(Math.min(cursor.limit ?? HISTORY_PAGE, HISTORY_MAX_PAGE)));
    }
    const ingressSequence = this.nextStateIngressSequence(), askedAt = Date.now();
    const data = await this.request<HistoryResponse>(`/api/history?${params}`, { signal: this.historyAbort.signal });
    this.measureClock(data.at, askedAt);
    const page: OmpHistoryPage = {
      entries: Array.isArray(data.entries) ? data.entries : [],
      endOffset: data.endOffset,
      nextBefore: data.nextBefore,
      more: data.more,
      from: typeof data.from === "number" ? data.from : undefined,
      // A daemon that does not know `id` answers a cursor past the end of a shortened file with the end.
      lost: data.lost === true || cursor.after !== undefined && typeof data.endOffset === "number" && data.endOffset < cursor.after && data.from === undefined,
      running: data.running,
      now: data.now,
      at: data.at,
      sessionState: isJsonObject(data.sessionState) ? data.sessionState as OmpHistoryPage["sessionState"] : undefined,
      extensionFeedback: isJsonObject(data.extensionFeedback) ? data.extensionFeedback : undefined,
      extensionDialogs: isJsonObject(data.extensionDialogs) ? data.extensionDialogs : undefined,
      sessionModel: isJsonObject(data.sessionModel) ? data.sessionModel : undefined,
      sessionModelPending: data.sessionModelPending === true,
    };
    this.reconcileSessionState(path, page, ingressSequence);
    return page;
  }

  private persistCurrentTail(sessionPath: string): void {
    const tail = tailOf(this.transcript);
    if (!tail) return;
    const markers = timelineMarkers(tail.messages[0]?.createdAt?.getTime() ?? 0);
    void saveTail(sessionPath, tail.messages, this.cacheNamespace, this.store.getState().contextBoundary, markers.length > 0 ? { ...tail.place, markers } : tail.place);
  }

  // Model usage isn't a chat message. Resolve it only at the active end,
  // never when prepending older pages or replaying an abandoned branch.
  private adoptReplyOffer(entries: readonly OmpEntry[], replace = false): void {
    const state = this.store.getState();
    const { leaf } = state.transcript;
    // Desktop extensions can append a custom UI entry during the request.
    // In that case omp keeps that leaf instead of switching to model_usage.
    const item = leaf ? entries.findLast(row => row.type === "model_usage" &&
      (row.activeLeafId === undefined ? row.id === leaf : row.activeLeafId === leaf)) : undefined;
    const tail = state.messages.at(-1);
    const previous = state.replyOffer;
    if (state.sessionPath && leaf && item?.id && tail?.role === "assistant"
      && tail.sourceEntryId && item.parentId === tail.sourceEntryId && item.activeLeafId !== item.parentId) {
      const choices = predictedReplies(item.composerPrediction);
      if (choices.length) {
        if (previous?.id !== item.id) {
          this.store.setState({ replyOffer: { sessionPath: state.sessionPath, id: item.id, leaf, choices } });
        }
        return;
      }
    }
    if (previous && (replace || leaf !== previous.leaf)) this.store.setState({ replyOffer: null });
  }

  /** Take the newest page of the file. `alone` drops everything else held of it. */
  private takeTail(page: OmpHistoryPage, alone = false): boolean {
    this.earlierPrefetch = null;
    this.adoptHistoryConfiguration(page);
    const { lines, to } = this.transcript, from = normalizeOffset(page.nextBefore);
    // Nobody has read the lines between, and one of them can have turned plan mode on or off.
    const isPlanUnknown = alone && lines.length > 0 && from !== null && from > to;
    if (isPlanUnknown) {
      this.planEntryAt = 0;
      this.planFromReply = false;
    }
    const joined = this.takePage(page.entries ?? [], { from, to: normalizeOffset(page.endOffset) ?? 0 },
      { tail: true, alone, configured: page.sessionModel !== undefined });
    if (isPlanUnknown && this.activeSession && this.store.getState().planMode === null) void this.seedQueuedMessages(this.generation, this.activeSession);
    return joined;
  }

  /**
   * Take one stretch of the session file: its rows into the record, and what
   * its entries say of the model, plan, context and agents to where each is
   * kept. False when it does not touch the held run. A newer page then still
   * tells what holds now, and a catch-up reads what lies between.
   */
  private takePage(
    entries: readonly OmpEntry[], range: Omit<TranscriptPage, "lines">,
    { tail = false, alone = false, older = false, later = false, configured = false }:
      { tail?: boolean; alone?: boolean; older?: boolean; later?: boolean; configured?: boolean } = {},
  ): boolean {
    const { leaf } = this.transcript;
    const drawn = entriesToTranscript(entries);
    this.store.getState().apply({ type: "page", page: pageOf(entries, drawn, range), alone, clockShift: this.clockShift, ...this.waitingSends() });
    if (!range.isNews) this.store.getState().setAwaitsComputer(false);
    const held = this.transcript;
    const known = entries.findLast((entry) => entry.id)?.id;
    const joined = alone || (known === undefined ? held.to >= range.to : held.lines.some((line) => line.id === known));
    if (older && !joined) return false;
    // A bounded page can omit model_usage.activeLeafId's target and retain an
    // abandoned tail. Its receipts cannot override whole-file branch metadata.
    const kept = joined ? entries.filter((entry) => !entry.id || !held.abandoned.has(entry.id)) : filterAbandoned(entries).kept;
    this.adoptSessionModelEntries(kept, older, configured);
    this.adoptPlanEntries(kept, older, older || tail ? range.from === null : undefined);
    this.adoptContextBoundary(kept);
    this.addMarkers(collectMarkers(kept));
    if (drawn.settledAgents.length > 0) this.store.getState().settleAgents(drawn.settledAgents);
    if (older) return true;
    if (entries.length > 0) this.store.getState().clearPartialLine();
    this.adoptReplyOffer(kept, tail);
    // A terminal `/todo` edit has no native event in omp 19.1. Read the
    // writer again rather than letting a replayed board override its state.
    const todoEdit = tail ? undefined : kept.findLast((entry) => entry.type === "custom" && entry.customType === "user_todo_edit");
    if (todoEdit?.id && todoEdit.id !== this.todoJournalEntry && this.activeSession) {
      this.todoJournalEntry = todoEdit.id;
      void this.seedQueuedMessages(this.generation, this.activeSession);
    }
    // A page read on the way down goes in at the end the reader is heading for.
    // Shed by where they were a moment ago, it was dropped as it arrived.
    if (later) this.shedOver("newest");
    else this.enforceWindow();
    // The conversation went on from an earlier point (TUI `/tree`, phone "Go
    // here"). The rows it left are gone already; what they said of the model,
    // plan and context has to be read again.
    if (joined && leaf !== null && held.abandoned.has(leaf)) {
      const { generation, activeSession } = this;
      void this.reloadBranch(true).then((isNewest) => {
        // What follows the reader's rows is read from their end.
        if (!isNewest && activeSession && this.isCurrent(generation, activeSession)) void this.catchUp("gap");
      });
    }
    return joined;
  }

  private async fetchAuthed(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const generation = this.authenticationGeneration;
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.token}`);
    if (init.body && !headers.has("Content-Type"))
      headers.set("Content-Type", "application/json");
    const response = await fetchWithDeadline(new URL(path, `${this.baseUrl}/`), {
      ...init,
      headers,
    });
    if (response.status === 401) {
      // A repair can save a replacement before this controller is torn down.
      // Neither that old credential nor a previous lifetime may reject it.
      if (!this.disposed && !this.pairingRepair && generation === this.authenticationGeneration && readPairingToken() === this.token) {
        this.rejectedGeneration = generation;
        this.store.getState().setAuthRejected(true);
      }
      throw new Error("Authentication failed");
    }
    return response;
  }

  private async failureDetail(response: Response): Promise<string> {
    try {
      const body: unknown = await response.json();
      if (isJsonObject(body) && typeof body.error === "string")
        return body.error;
    } catch {
      // Keep the status as the actionable error when the body is not JSON.
    }
    return `HTTP ${response.status}`;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchAuthed(path, init);
    const body = await readJsonResponse(response);
    if (!response.ok) {
      const message = isJsonObject(body) && typeof body.error === "string" ? body.error : `HTTP ${response.status}`;
      throw Object.assign(new Error(message), { status: response.status, code: isJsonObject(body) ? body.code : undefined });
    }
    if (isJsonObject(body) && body.ok === false) {
      if (path === "/api/prompt" && ("receipt" in body || "receiptBinding" in body))
        throw new ReceiptValidationError();
      const message =
        typeof body.error === "string" ? body.error : "request failed";
      throw Object.assign(new Error(message), { status: response.status, code: body.code });
    }
    return body as T;
  }

  /** Listing refresh that reports failures without throwing at every caller. */
  private async refreshSessions(): Promise<void> {
    const sessionGeneration = this.generation;
    const refreshGeneration = this.sessionsRefreshGeneration;
    const request = this.loadSessions();
    // loadSessions advances its generation synchronously, or reuses the current
    // request. Capture after invoking it so both observers share the same owner.
    const listingGeneration = this.sessionsListingGeneration;
    try {
      await request;
    } catch (error) {
      // Polling/reconnect reads can reject after navigation, disposal or a
      // newer listing has succeeded. Retiring their observer must not turn that
      // old failure into the new screen's error. Direct callers still reject.
      if (this.disposed || this.generation !== sessionGeneration
        || this.sessionsRefreshGeneration !== refreshGeneration
        || this.sessionsListingGeneration !== listingGeneration) return;
      this.store
        .getState()
        .setError(this.errorMessage(error, "Could not load sessions"));
    }
  }

  private bindVisibility(): void {
    if (this.visibilityBound) return;
    this.visibilityBound = true;
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("focus", this.onVisible);
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    window.addEventListener("omp-network-changed", this.onOnline);
    // The computer answering again is the moment to dial, not the end of a
    // backoff that can run to 30 s. Only the turn to `live` counts:
    // `reportChatSocket` notifies listeners too.
    let previousKind = getLinkState().kind;
    this.unsubscribeLink = subscribeLink(() => {
      const kind = getLinkState().kind;
      const was = previousKind;
      previousKind = kind;
      if (was === "live" || kind !== "live") return;
      if (this.activeSession && !this.socketOpen()) this.reviveSocket(false, true);
      if (this.sessionsLive) this.connectSessionsSocket();
    });
    // A change in Settings → Performance reaches the open chat now, not at its next reconnect.
    // An automatic link change (2g ↔ 3g flapping on a marginal cellular edge) is debounced so
    // transient signal drops do not trigger WebSocket reconnect + catch-up storms.
    this.unsubscribePerformance = subscribePerformance(() => {
      if (this.performanceTimer !== null) {
        clearTimeout(this.performanceTimer);
        this.performanceTimer = null;
      }
      const perf = getPerformance();
      if (!this.activeSession || perf.profile.lean === this.socketLean) return;
      const apply = () => {
        this.performanceTimer = null;
        if (!this.activeSession || getPerformance().profile.lean === this.socketLean) return;
        this.lastCatchUpAt = 0;
        this.reviveSocket(true, true);
        void this.catchUpWithResult("performance");
      };
      if (perf.source === "connection") {
        this.performanceTimer = setTimeout(apply, 10_000);
      } else {
        apply();
      }
    });
  }

  private unbindVisibility(): void {
    if (!this.visibilityBound) return;
    this.visibilityBound = false;
    this.unsubscribeLink?.();
    this.unsubscribeLink = null;
    this.unsubscribePerformance?.();
    this.unsubscribePerformance = null;
    if (this.performanceTimer !== null) {
      clearTimeout(this.performanceTimer);
      this.performanceTimer = null;
    }
    document.removeEventListener("visibilitychange", this.onVisible);
    window.removeEventListener("focus", this.onVisible);
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener("offline", this.onOffline);
    window.removeEventListener("omp-network-changed", this.onOnline);
  }

  /**
   * A person is about to act on this chat (the composer calls it on focus). If
   * the socket is down or has been quiet, ask the link now, so by the time a
   * message is typed the indicator already knows.
   */
  noteUserActivity(): void {
    if (!this.activeSession || this.disposed) return;
    if (!this.socketOpen() || Date.now() - this.lastFrameAt >= ACTIVITY_SILENCE_MS) void probeLink();
  }

  /** Reconnect immediately instead of waiting out the backoff after a resume. */
  private reviveSocket(
    forceReconnect = false,
    bypassFailureGate = false,
  ): void {
    const path = this.activeSession;
    if (!path || this.disposed || this.store.getState().authRejected) return;
    if (this.socket?.readyState === WebSocket.CONNECTING && !forceReconnect) return;
    if (this.socket?.readyState === WebSocket.OPEN && !forceReconnect) return;
    if (this.socket) {
      track("socket", { event: "replaced", forced: forceReconnect, state: this.socket.readyState, silentMs: Date.now() - this.lastFrameAt });
      this.closeSocket();
      this.store.getState().setConnection("reconnecting");
    }
    if (
      this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES &&
      !bypassFailureGate
    )
      return;
    this.cancelReconnect();
    this.connectSocket(this.generation, path, bypassFailureGate);
  }

  private connectSocket(
    generation: number,
    path: string,
    bypassFailureGate = false,
  ): void {
    if (
      this.disposed ||
      !this.isCurrent(generation, path) ||
      this.store.getState().authRejected
    )
      return;
    if (
      this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES &&
      !bypassFailureGate
    )
      return;
    const url = new URL("/ws", `${this.baseUrl}/`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("session", path);
    url.searchParams.set("token", this.token);
    url.searchParams.set("releaseId", LOADED_RELEASE_ID);
    url.searchParams.set("protocolVersion", String(CLIENT_PROTOCOL_VERSION));
    const lean = getPerformance().profile.lean;
    this.socketLean = lean;
    const caps = ["delta", "bundle"];
    if ("DecompressionStream" in globalThis) caps.splice(1, 0, "defl");
    if (lean) caps.push("lean");
    url.searchParams.set("caps", caps.join(","));
    // Only the opening socket asks for the short first page; a reconnect's
    // bundle is a catch-up merge and keeps the daemon's default depth.
    const opening = this.openingHistory;
    if (opening?.generation === generation && opening.path === path && !opening.pageApplied)
      url.searchParams.set("limit", String(FIRST_HISTORY_PAGE));

    const socket = new WebSocket(url);
    const dialled = performance.now();
    track("socket", { event: "dial", attempt: this.reconnectAttempt, lean });
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.dialledAt = Date.now();
    // A handshake gets its own liveness window, even before onopen. Pending
    // decompression from the retired socket must not hold this queue hostage.
    this.lastFrameAt = Date.now();
    this.inbound = null;
    this.startWatchdog();
    reportChatSocket("down");
    this.store.getState().setConnection("connecting");

    socket.onopen = () => {
      if (this.handshakeTimer !== null) {
        window.clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      if (!this.isCurrent(generation, path) || this.socket !== socket) return;
      track("socket", { event: "open", ms: Math.round(performance.now() - dialled) });
      this.reconnectAttempt = 0;
      this.lastFrameAt = Date.now();
      this.startLivenessProbe();
      // The daemon counts a new socket as visible, so only a hidden page has
      // to say otherwise on (re)open. Unsaid, a reconnect made while
      // backgrounded re-pinned the child, and the daemon kept tailing the
      // session file for a viewer nobody could see.
      if (document.visibilityState === "hidden") this.reportVisibility(socket);
      // The socket opening is proof of connectivity, whatever the hint says.
      reportChatSocket("open");
      this.store.getState().setConnection("open");
      this.store.getState().setOffline(false);
      noteDaemonReachable();
      reportLinkOk();
      void this.reconcileReceipts(path);
      void this.flushQueue();
      this.seedOwed = true;
      this.peekFlight = undefined;
      void this.recoverWithdrawnQueue(path);
      const opening = this.openingHistory;
      if (
        !opening ||
        opening.generation !== generation ||
        opening.path !== path ||
        opening.pageApplied
      )
        void this.catchUp("ws-open");
    };
    socket.onmessage = (event) => {
      if (!this.isCurrent(generation, path) || this.socket !== socket) return;
      this.lastFrameAt = Date.now();
      noteLive(typeof event.data === "string" ? event.data.length : event.data instanceof ArrayBuffer ? event.data.byteLength : 0);
      reportLinkOk();
      this.receiveSocketData(event.data, generation, path, socket);
    };
    socket.onerror = () => {
      if (this.socket !== socket) return;
      reportChatSocket("down");
      void probeLink();
      const opening = this.openingHistory;
      if (
        opening?.generation === generation &&
        opening.path === path &&
        !opening.pageApplied
      )
        this.startInitialHistoryFallback(opening);
      if (this.platformOffline()) {
        this.store.getState().setConnection("offline");
      } else {
        this.store.getState().setConnection("reconnecting");
      }
    };
    const handleClose = (event?: CloseEvent) => {
      if (this.handshakeTimer !== null) {
        window.clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      if (!this.isCurrent(generation, path) || this.socket !== socket) return;
      track("socket", {
        event: event ? "closed" : "no answer", code: event?.code, clean: event?.wasClean,
        ms: Math.round(performance.now() - dialled), silentMs: Date.now() - this.lastFrameAt,
      });
      this.socket = null;
      reportChatSocket("down");
      void probeLink();
      const opening = this.openingHistory;
      if (
        opening?.generation === generation &&
        opening.path === path &&
        !opening.pageApplied
      )
        this.startInitialHistoryFallback(opening);
      // Child dialogs: the daemon replays every one still open on attach.
      this.store.getState().setExtensionDialogs(clearExtensionDialogs);
      // Keep retrying under an offline hint: the `online` event never fires
      // when the hint is wrong, so waiting for it waited forever.
      this.store
        .getState()
        .setConnection(this.platformOffline() ? "offline" : "reconnecting");
      this.scheduleReconnect(generation, path);
    };
    socket.onclose = handleClose;
    // Closing a CONNECTING socket by hand: its close event can be slow to
    // arrive on a dead link, so run the close path directly.
    if (this.handshakeTimer !== null) window.clearTimeout(this.handshakeTimer);
    this.handshakeTimer = window.setTimeout(() => {
      this.handshakeTimer = null;
      if (this.socket !== socket || socket.readyState !== WebSocket.CONNECTING) return;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch { }
      handleClose();
    }, HANDSHAKE_TIMEOUT_MS);
  }

  /** Hand one socket message to `handleFrame` in arrival order; see `inbound`. */
  private receiveSocketData(data: unknown, generation: number, path: string, socket: WebSocket): void {
    if (typeof data === "string" && this.inbound === null) {
      const frame = parseTextFrame(data);
      if (frame) this.handleFrame(frame, generation, path);
      return;
    }
    // Start decoding now so decodes overlap; only handling is serialized.
    const decoded = this.decodeSocketData(data).catch(() => null);
    const link = (this.inbound ?? Promise.resolve()).then(async () => {
      const frame = await decoded;
      if (!frame || !this.isCurrent(generation, path) || this.socket !== socket) return;
      try {
        this.handleFrame(frame, generation, path);
      } catch (error) {
        // Still an uncaught error, but one bad frame must not stall the queue.
        queueMicrotask(() => {
          throw error;
        });
      }
    });
    this.inbound = link;
    void link.then(() => {
      if (this.inbound === link) this.inbound = null;
    });
  }

  private async decodeSocketData(data: unknown): Promise<OmpFrame | null> {
    if (typeof data === "string") return parseTextFrame(data);
    if (data instanceof ArrayBuffer) return decodeBinaryFrame(data);
    if (data instanceof Blob) return decodeBinaryFrame(await data.arrayBuffer());
    return null;
  }

  private handleFrame(frame: OmpFrame, generation: number, path: string): void {
    tally(frame.type);
    let overtaken = false;
    if (frame.sessionState !== undefined) {
      const incoming = parseSessionAuthority(frame.sessionState);
      if (!incoming) return tally(`${frame.type} refused: no owner`);
      this.reconcileSessionState(path, frame);
      const current = this.store.getState().sessionAuthorities[path];
      // A stale snapshot can carry valid-looking owner events (including starts
      // and tool updates), so fence every side effect, not just terminal commits.
      const refusal = !current || current.daemonInstanceId !== incoming.daemonInstanceId || current.bindingEpoch !== incoming.bindingEpoch ? "other owner"
        : incoming.revision < current.revision ? "older" : null;
      if (refusal) {
        tally(`${frame.type} refused: ${refusal}`);
        // What a bundle read from the session file is true whoever is the owner. Dropped with the rest when an HTTP
        // answer overtook it, the first one left the chat waiting for its page for good, deaf to every later catch-up.
        if (frame.type !== "bundle") return;
        overtaken = true;
      }
    }
    if (frame.type === "bundle" && this.seedOwed) {
      this.seedOwed = false;
      const hasNewWriter = !sameSessionBinding(this.peekFlight?.writer ?? null, selectSessionAuthority(this.store.getState(), path));
      void this.seedQueuedMessages(generation, path, hasNewWriter);
      if (this.peekFlight?.isAnswered) this.peekFlight = undefined;
    }
    switch (frame.type) {
      case "bundle": {
        setTelemetry(frame.telemetry === true);
        const opening = this.openingHistory;
        const firstBundle =
          opening !== null &&
          opening.generation === generation &&
          opening.path === path &&
          !opening.bundleSeen;
        if (firstBundle && this.store.getState().authRejected) {
          opening.bundleSeen = true;
          this.finishOpeningHistoryPage(opening);
          this.cancelReconnect();
          this.closeSocket();
          this.openingHistory = null;
          return;
        }
        this.adoptHistoryConfiguration(frame.history);
        // Before the page, whose rows are compared with messages sent from here by time.
        this.measureClock(frame.at, this.dialledAt);
        if (firstBundle) {
          opening.bundleSeen = true;
          if (opening.pageApplied) this.takeBundle(frame, path);
          else if (!this.applyOpeningHistoryPage(opening, frame.history)) {
            this.finishOpeningHistoryPage(opening);
            this.openingHistory = null;
            return;
          }
          this.openingHistory = null;
        } else this.takeBundle(frame, path);
        if (overtaken) return;
        this.applyTurnState(path, { ...frame, ...frame.history, sessionState: frame.sessionState ?? frame.history.sessionState });
        // The cut and initial history travel together. Subsequent frames
        // are ordered behind this bundle by the same socket's ingress queue.
        const cut = frame.live;
        const authority = parseSessionAuthority(frame.sessionState);
        const current = selectSessionAuthority(this.store.getState(), path);
        if (authority?.turn === "running" && current?.turn === "running" && authority.connection === "connected"
          && current.revision === authority.revision && sameSessionBinding(current, authority) && isJsonObject(cut)
          && cut.bindingEpoch === authority.bindingEpoch && cut.daemonInstanceId === authority.daemonInstanceId
          && typeof cut.sequence === "number" && Number.isSafeInteger(cut.sequence) && cut.sequence > 0
          && this.isCurrent(generation, path)) {
          this.takeLive(cut);
        }
        this.store.getState().clearPartialLine();
        return;
      }
      case "event":
        this.handleEventFrame(frame, generation, path);
        return;
      case "md":
        this.handleDeltaFrame(frame, generation, path);
        this.store.getState().clearPartialLine();
        return;
      case "entries": {
        const joined = this.takePage(frame.entries, { from: frame.from > 0 ? frame.from : null, to: frame.to, isNews: true });
        this.store.getState().clearPartialLine();
        if (joined) this.persistCurrentTail(path);
        // Lines are missing before these. A recovery already under way reads on until it reaches them.
        else {
          track("gap", { end: this.transcript.to, from: frame.from, to: frame.to });
          if (!this.transcript.behind) void this.catchUp("gap");
        }
        return;
      }
      case "live":
        // Sent where the frames it stands for were dropped, so it is as current as they were.
        this.setWorking(true);
        this.takeLive(frame.live);
        return;
      case "resync":
        track("told", { to: "resync", reason: frame.reason });
        this.resyncRetryUsed = false;
        this.lastCatchUpAt = 0;
        this.store.getState().apply({ type: "adrift" });
        void this.catchUp("resync");
        // The end of a turn can be among what was dropped, and omp's last word on its queue.
        this.outcomeTicks = OUTCOME_TICKS;
        if (this.hasOpenSends(path) || heldQueueCounts(this.store.getState().queuedMessages).size > 0) void this.seedQueuedMessages(generation, path);
        // Events (including the matching retry/compaction end) were dropped
        // with the rest; a stale "Retrying in 3s" must not outlive them.
        this.store.getState().setAutoRetry(null);
        this.store.getState().setCompacting(null);
        return;
      case "poll":
        track("told", { to: "poll" });
        this.resyncRetryUsed = false;
        this.store.getState().apply({ type: "adrift" });
        void this.catchUp("poll");
        return;
      case "error":
        this.store.getState().setError(frame.message ?? "Connection error");
        return;
      case "bash_result": {
        const id =
          typeof (frame as JsonObject).id === "string"
            ? ((frame as JsonObject).id as string)
            : "";
        if (id) {
          const raw = (frame as JsonObject).result;
          let output: string;
          if (typeof raw === "string") output = raw;
          else if (raw === null || raw === undefined) output = "";
          else {
            try {
              output = JSON.stringify(raw, null, 2);
            } catch {
              output = String(raw);
            }
          }
          this.store.getState().apply({
            type: "results",
            results: [{ callId: id, name: "bash", output, isError: false, pruned: false }],
          });
        }
        return;
      }
      case "bash_output":
        if (typeof frame.id === "string" && typeof frame.text === "string") {
          for (const listener of this.bashOutputListeners) listener(frame.id, frame.text);
        }
        return;
      case "hb": {
        const raw = frame as JsonObject;
        const served =
          typeof raw.v === "string"
            ? raw.v
            : typeof raw.releaseId === "string"
              ? raw.releaseId
              : "";
        const protocol =
          typeof raw.protocolVersion === "number"
            ? raw.protocolVersion
            : undefined;
        const minimum =
          typeof raw.minClientProtocolVersion === "number"
            ? raw.minClientProtocolVersion
            : undefined;
        this.heartbeatAt = Date.now();
        setTelemetry(raw.telemetry === true);
        this.checkHeartbeatVersion(served, protocol, minimum);
        return;
      }
      case "partial":
        this.handlePartialFrame(frame as JsonObject, generation, path);
        return;
      case "activity":
        // Only this conversation's frames reach this socket; the path check
        // guards a stale socket from a previous session painting over it.
        if (frame.path === path) this.applyActivity(path, frame.now, "at" in frame ? frame.at : undefined, frame.sessionState);
        return;
    }
  }

  private handlePartialFrame(
    frame: JsonObject,
    generation: number,
    path: string,
  ): void {
    if (!this.isCurrent(generation, path)) return;
    const offset = normalizeOffset(frame.offset);
    const text = typeof frame.text === "string" ? (frame.text as string) : "";
    if (offset === null) return;
    // Keyed by offset: replace latest; empty text still counts as provisional.
    this.store.getState().setPartialLine({ text, offset });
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

  private reduceToolExecution(event: JsonObject, fromCut = false): void {
    const callId = typeof event.toolCallId === "string" ? event.toolCallId
      : typeof event.tool_call_id === "string" ? event.tool_call_id : "";
    if (!callId) return;
    const existing = heldCall(this.transcript, callId);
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
    const startStamp = Number.isFinite(recorded) ? recorded + this.clockShift : Date.now();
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

  /**
   * Optimistic activity from the open conversation's own event stream, so a
   * tool start shows the instant it happens. The daemon's `activity` frames
   * on this same socket (throttled to ~700ms) are authoritative and replace
   * whatever this guessed, including the thinking/writing split that token
   * deltas never carry here.
   *
   * A turn start is never invented from "now": when nothing better is known
   * it is the newest user message's own timestamp. Starting the clock at the
   * first event the phone happened to see is what made a turn opened
   * mid-flight read "12s" when it had been running for minutes.
   */
  private noteLocalActivity(path: string, event: JsonObject): void {
    const type = event.type;
    const at = Date.now();
    const previous = selectActivity(this.store.getState(), path);
    const turnStartedAt = previous?.turnStartedAt ?? this.lastUserMessageAt() ?? at;
    let next: OmpActivity | null | undefined;
    if (type === "agent_start") {
      next = { state: "thinking", since: at, turnStartedAt: at, tools: 0, title: previous?.title };
    } else if (type === "agent_end") {
      if (event.isTerminal === false || event.bridgeLost === true) return;
      next = null;
    } else if (type === "prompt_result") {
      if (event.agentInvoked === false) return;
      if (typeof event.id === "string" && (event.id.startsWith("pulse-command:") || event.id.startsWith("pulse-ext:"))) return;
      next = null;
    } else if (type === "tool_execution_start") {
      const args = isJsonObject(event.args) ? event.args : {};
      const label = [event.intent, args.command, args.path, args.pattern, args.query]
        .find((value): value is string => typeof value === "string" && value.trim() !== "");
      next = {
        state: "tool",
        tool: typeof event.toolName === "string" ? event.toolName : "tool",
        label: label?.split("\n")[0].slice(0, 80),
        since: at,
        turnStartedAt,
        tools: previous?.tools ?? 0,
        title: previous?.title,
      };
    } else if (type === "tool_execution_end") {
      next = {
        state: "thinking",
        since: at,
        turnStartedAt,
        tools: (previous?.tools ?? 0) + 1,
        title: previous?.title,
      };
    }
    if (next === undefined) return;
    this.setActivity(path, next);
  }

  /** Epoch ms of the newest user message in the loaded window, if any. */
  private lastUserMessageAt(): number | null {
    const messages = this.store.getState().messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== "user") continue;
      const ms = message.createdAt?.getTime();
      return ms !== undefined && Number.isFinite(ms) ? ms : null;
    }
    return null;
  }

  /** Whether the newest turn already carries an assistant error row in the transcript. */
  private latestTurnHasAssistantError(): boolean {
    const messages = this.store.getState().messages;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role === "user") return false;
      if (message.role === "assistant" && (message.errorMessage || message.stopReason === "error")) return true;
    }
    return false;
  }

  private handleEventFrame(
    frame: OmpEventFrame,
    generation: number,
    path: string,
  ): void {
    const event = frame.event;
    if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path
      || this.store.getState().authRejected || this.queueNamespace !== getOfflineQueueNamespace()) return;
    const message = eventMessage(event);
    const toldAt = typeof frame.at === "number" ? frame.at + this.clockShift : Date.now();
    const closesDialogs = event.type === "session_binding_retired" || event.type === "session_settled"
      || event.type === "agent_end" && event.isTerminal !== false && event.bridgeLost !== true
      || event.type === "prompt_result" && event.agentInvoked !== false
      && !(typeof event.id === "string" && (event.id.startsWith("pulse-command:") || event.id.startsWith("pulse-ext:")));
    if (closesDialogs) {
      ++this.dialogLifecycleSequence;
      this.store.getState().setExtensionDialogs(state =>
        state.pending.reduce((next, dialog) => closeExtensionDialog(next, dialog.id), state));
    }
    if ((event.type === "agent_start" || event.type === "message_start") && this.store.getState().replyOffer) {
      this.store.setState({ replyOffer: null });
    }
    this.noteLocalActivity(path, event as JsonObject);
    switch (event.type) {
      case "session_follow": {
        const destination = event.sessionPath;
        // omp goes on in a copy when another omp has the chat open. The daemon
        // has already sent the message there, so nothing is posted again.
        const copied = event.reason === "continued";
        if ((!copied && event.reason !== "approved_plan") || typeof destination !== "string" || !destination || destination === path) return;
        // Source + generation fencing prevents a late approval from stealing
        // a different conversation, including while photos are being saved.
        // A plan's drafts stay with their chats; opening restores the
        // destination's own. Photos are saved under their chat, so a draft
        // with some stays there too.
        void (async () => {
          await prepareForReload();
          if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path
            || this.store.getState().authRejected || this.queueNamespace !== getOfflineQueueNamespace()) return;
          if (copied) {
            if (!getAttachmentDraftSnapshot(getDraftNamespace(), path).images.length) carryDraft(path, destination);
            if (typeof event.message === "string") showToast(event.message);
          }
          await this.openSession(destination);
        })().catch((error: unknown) => {
          const what = copied ? "Your message continued in a copy of this chat" : "The approved plan started in a new conversation";
          showToast(`${what}, but this draft could not be saved: ${String(error)}`, "error");
        });
        return;
      }
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        this.reduceToolExecution(event);
        return;
      case "agent_start":
        this.setWorking(true);
        return;
      case "message_start":
        if (message?.role === "custom" || message?.role === "hookMessage") {
          this.hearMessage(message, false, toldAt);
          return;
        }
        if (message?.role === "user") this.hearMessage(message, false, toldAt);
        this.setWorking(true);
        if (message?.role === "assistant") this.setStreamingMessage(message, "begins");
        return;
      case "message_update":
        if (message?.role === "custom" || message?.role === "hookMessage") return;
        this.setWorking(true);
        // With nobody looking the desktop sends only that a reply goes on, without the reply. Taken for one, it
        // blanked what was on screen, and the saved copy could not be matched to it.
        if (message?.role === "assistant" && (message.content?.length || message.responseId || message.timestamp !== undefined)) this.setStreamingMessage(message);
        return;
      case "message_end":
        if (message?.role === "assistant") this.commitStreamingMessage(message);
        else if (message?.role === "user") this.hearMessage(message, true, toldAt);
        else if (message) {
          // A mention outcome has no live renderer; the saved row does.
          if (message.role === "fileMention") void this.catchUp("poll");
          const custom = customMessageToTranscript(message);
          if (custom) {
            if (custom.messages.some((row) => typedText(row) !== null)) this.hearMessage(message, true, toldAt);
            this.store.getState().settleAgents(custom.settledAgents);
            // Native custom ends carry message timestamps, not persisted entry
            // identity. Read canonical appends instead of inventing duplicates.
            if (custom.messages.length) void this.catchUp("poll");
          }
        }
        return;
      case "agent_end":
        if (event.isTerminal === false || event.bridgeLost === true) return;
        this.commitStreamingMessage();
        this.setWorking(false);
        this.store.getState().setAutoRetry(null);
        this.store.getState().setCompacting(null);
        // omp's own word on the prompt follows, and the computer waits for it.
        this.outcomeTicks = OUTCOME_TICKS;
        // Of a command handed to a desktop nobody says that it is done. It is when omp's queue is without it.
        // An owner that measures its own context has more in it now, and says so only when asked.
        if (this.hasUntoldCommand() || this.store.getState().sessionModel?.ctxPercent != null) void this.seedQueuedMessages(generation, path);
        // A turn can have added or removed tools, and two of the keywords belong to one.
        invalidatePromptConfig(path);
        return;
      case "prompt_result": {
        if (typeof event.id === "string" && (event.id.startsWith("pulse-command:") || event.id.startsWith("pulse-ext:"))) return;
        this.askForOutcomes();
        if (event.agentInvoked === false) return;
        this.commitStreamingMessage();
        this.setWorking(false);
        this.store.getState().setAutoRetry(null);
        this.store.getState().setCompacting(null);
        if (event.status === "error") {
          const reason = extractEventError(event.error) || "The provider returned an error without details.";
          const commandId = typeof event.commandId === "string" ? event.commandId : "";
          const tracked = commandId ? getOutboxSnapshot().some((entry) => entry.commandId === commandId) : false;
          if (!this.latestTurnHasAssistantError() && !tracked) {
            this.store.getState().setError(reason);
          }
          // Fetch any assistant error entry written to JSONL right before prompt_result;
          // if none landed and no local receipt owns the failure, restore the error notice
          // that catchUp's refresh-error reset would otherwise clear.
          void this.catchUp("poll").then(() => {
            if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
            if (!this.latestTurnHasAssistantError() && !tracked) {
              this.store.getState().setError(reason);
            }
          }).catch(() => undefined);
        }
        return;
      }
      // How a message ended that no run was about: taken back from omp's queue, or answered before this run.
      case "prompt_settled":
        this.askForOutcomes();
        return;
      case "prompt_response": {
        // Also when omp dealt with it and no turn follows.
        if (event.success === false || isJsonObject(event.data) && event.data.agentInvoked === false) this.askForOutcomes();
        if (event.success !== false) return;
        const reason = extractEventError(event.error);
        if (reason) {
          const commandId = typeof event.commandId === "string" ? event.commandId : "";
          const tracked = commandId ? getOutboxSnapshot().some((entry) => entry.commandId === commandId) : false;
          if (!tracked) {
            // The chat owns the recovery action. A second, global toast can outlive this session.
            this.store.getState().setError(reason);
          }
        }
        return;
      }
      // omp is retrying a failed provider call. The attempt that just failed
      // is marked superseded at once (the session file says so only later),
      // so it joins the one muted retry row, which counts down the backoff.
      case "auto_retry_start": {
        if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const retry = parseRetryStart(event, Date.now());
        this.store.getState().apply({ type: "retry", attempt: retry.attempt ?? 1 });
        this.store.getState().setAutoRetry(retry);
        return;
      }
      case "auto_retry_end":
        if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        this.store.getState().setAutoRetry(null);
        if (event.success === false) {
          // Without this the retry row just vanishes and the turn looks finished.
          const reason = typeof event.finalError === "string" && event.finalError.trim() ? event.finalError : "Automatic recovery stopped without a final reply.";
          this.addMarkers([{ key: `recovery:${path}:${Date.now()}`, label: "Automatic recovery stopped", detail: reason, at: Date.now(), tone: "warn", icon: "job" }]);
          showToast(humanizeReceiptError(reason), "error");
        }
        return;
      // An accepted local observation fences older passive seeds, even when
      // normalized queue equality keeps the same store snapshot.
      case "queue_update": {
        if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const queued = parseQueuedMessages(event as JsonObject);
        if (queued) {
          this.queueSeedTicket = null;
          this.store.getState().setQueuedMessages(queued, toldAt);
          this.queueAsOf = toldAt;
        }
        return;
      }
      // Goal mode changed: a host `goal` op or the agent's own `goal` tool.
      case "goal_updated": {
        if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const state = this.store.getState();
        state.setGoal(reduceGoal(state.goal, event));
        return;
      }
      case "loop_updated": {
        const loop = loopFromReport(event);
        if (loop !== undefined && this.isCurrent(generation, path) && this.store.getState().sessionPath === path) this.store.setState({ loop });
        return;
      }
      // `todo_update` is Pulse's desktop link; `todo_updated` is omp's own
      // frame (19.8.7) for `/todo`, eval cells and subagents.
      case "todo_updated":
      case "todo_update": {
        const ownerTodos = parseTodoBoard(event.type === "todo_updated" ? event.phases : event.todoPhases);
        if (ownerTodos !== undefined) this.store.setState({ ownerTodos });
        return;
      }
      // A native agent changed state: settle its row now rather than at the
      // next roster read. The daemon forwards the child's frame as is, with
      // the fields under `payload`.
      case "subagent_lifecycle": {
        if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const body = isJsonObject(event.payload) ? event.payload : event;
        const id = typeof body.id === "string" ? body.id : "";
        const status = typeof body.status === "string" ? body.status : "";
        if (id && (status === "completed" || status === "failed" || status === "cancelled")) {
          this.store.getState().settleAgents([{ id, status }]);
        } else if (id && (status === "started" || status === "running")) {
          // A restarted agent is no longer settled.
          this.store.setState((state) => {
            if (!(id in state.settledAgents)) return state;
            const settledAgents = { ...state.settledAgents };
            delete settledAgents[id];
            return { settledAgents };
          });
        }
        return;
      }
      // The desktop host pushes its agent roster over the desktop link. How
      // many run comes with the owner's state (selectActiveAgentCount).
      case "live_agents": {
        const agents = (event as JsonObject).agents;
        if (Array.isArray(agents))
          this.store.getState().setLiveAgents(agents);
        return;
      }
      // Feedback is presentation only; blocking dialogs keep their separate state.
      case "extension_error":
      case "command_output":
        ++this.feedbackIngressSequence;
        this.store.getState().setExtensionFeedback((state) => reduceExtensionFeedback(state, event, this.queueNamespace, path));
        return;
      case "session_binding_retired":
        ++this.feedbackIngressSequence;
        ++this.feedbackResetSequence;
        this.store.getState().setExtensionFeedback((state) => reduceExtensionFeedback(state, { type: "extension_ui_snapshot", requests: [] }, this.queueNamespace, path));
        return;
      case "extension_ui_snapshot":
        ++this.feedbackIngressSequence;
        ++this.feedbackResetSequence;
        this.store.getState().setExtensionFeedback((state) => reduceExtensionFeedback(state, event, this.queueNamespace, path));
        return;
      case "extension_ui_response_ack": {
        const id = event.id;
        const phase = event.phase;
        if (typeof id === "string" && (phase === "handoff" || phase === "uncertain"))
          this.store.getState().setExtensionDialogs((state) => markExtensionDialogDelivery(state, id, phase));
        return;
      }
      case "extension_ui_request":
        ++this.feedbackIngressSequence;
        this.store.getState().setExtensionFeedback((state) => reduceExtensionFeedback(state, event, this.queueNamespace, path));
        this.store.getState().setExtensionDialogs((state) => reduceExtensionUiRequest(state, event, Date.now()));
        return;
      // State frames (runtime/omp-state-events.ts): header model, thinking
      // level, title, compaction status, omp notices, command catalogue.
      // Native model_changed has no payload; both owner paths refresh their
      // authoritative configured selector independently from effective effort.
      case "model_changed":
      case "config_update":
      case "thinking_level_changed":
      case "retry_fallback_applied":
      case "session_info_update":
      case "auto_compaction_start":
      case "auto_compaction_end":
      case "notice":
      case "available_commands_update": {
        if (!this.isCurrent(generation, path) || this.store.getState().sessionPath !== path) return;
        const follow = reduceStateEvent(this.store.getState(), path, event as JsonObject);
        this.addFallbackMarker(this.store.getState().sessionModel?.modelFallback);
        if (follow?.notice) showToast(follow.notice.message, follow.notice.tone);
        if (follow?.refreshModel) void this.seedQueuedMessages(generation, path);
        if (event.type === "model_changed" || event.type === "config_update" || event.type === "available_commands_update") invalidatePromptConfig(path);
        return;
      }
      case "live_phase":
      case "live_transcript":
      case "live_end":
        if (this.isCurrent(generation, path)) voiceCall.receive(path, event as JsonObject);
        return;
      // Side questions run beside the turn and never touch the transcript.
      case "btw_delta":
      case "btw_record":
        if (!this.isCurrent(generation, path)) return;
        this.btwStore.setState(reduceBtwFrame(this.btwStore.getState(), path, event as JsonObject));
        return;
      default:
        if (generation !== this.generation || path !== this.activeSession)
          return;
    }
  }

  private handleDeltaFrame(
    frame: Extract<OmpFrame, { type: "md" }>,
    generation: number,
    path: string,
  ): void {
    if (this.responseChain !== frame.id) {
      this.cancelStreamFlush();
      // Every later delta of this response lands here too. A manual reload
      // skips the cooldown, so each one started another history read.
      void this.catchUp("resync");
      return;
    }
    const { live } = this.transcript;
    // The file can be ahead of the stream: the reply is there, whole.
    if (!live) return;
    const th = frame.th;
    this.promptTiming.text(live.responseKey ?? live.id, frame.a);
    this.pendingDeltas.push({
      keep: typeof frame.k === "number" ? frame.k : null,
      text: frame.a,
      thinking: th && typeof th.a === "string"
        ? { keep: typeof th.k === "number" ? th.k : null, text: th.a }
        : undefined,
      generated: typeof frame.g === "number" ? frame.g : undefined,
    });
    this.scheduleStreamFlush(generation, path);
  }

  /** Whether something sent to this chat may still wait there. */
  private hasOpenSends(path: string): boolean {
    return this.getSavedPrompts().some(({ sessionPath, state }) => sessionPath === path && state !== "completed" && state !== "failed");
  }

  /** Whether a command that waits here was handed to a desktop, and nothing has been heard of omp's queue since. */
  private hasUntoldCommand(): boolean {
    const waiting = new Set(this.transcript.waiting.map(({ id }) => id)), { queueHeardAt } = this.store.getState();
    return this.getSavedPrompts().some(({ commandId, text, state, receipt }) => state === "forwarded" && text.startsWith("/") && waiting.has(`local:${commandId}`)
      && receipt !== undefined && receipt.createdAt + this.clockShift >= queueHeardAt);
  }

  /** What the outbox says of the messages shown as sent that omp has not taken yet. */
  private waitingSends(): WaitingSends {
    const { waiting } = this.transcript;
    if (waiting.length === 0) return {};
    const sends = new Map<string, QueuedPrompt>(this.getSavedPrompts().map((entry) => [`local:${entry.commandId}`, entry]));
    return {
      unconfirmed: new Set([...sends].filter(([, entry]) => isPendingIntent(entry) || entry.state === "failed").map(([id]) => id)),
      words: new Set([...sends.values()].map((entry) => entry.text.trim())),
      made: new Map(waiting.flatMap(({ id }) => {
        const entry = sends.get(id), span = entry && madeBetween(entry);
        return span ? [[id, [span[0] + this.clockShift, span[1] + this.clockShift]] as const] : [];
      })),
    };
  }

  /** omp took a message. Its start and its end both say so, and a socket can miss either. */
  private hearMessage(message: OmpMessage, ended: boolean, toldAt = Date.now()): void {
    const row = entryToUiMessage({ type: "message", message }, 0), text = message.role === "user" ? row?.text ?? "" : row && typedText(row);
    const heard = JSON.stringify([message.timestamp, text]);
    const known = ended && this.hearing === heard;
    this.hearing = ended ? null : heard;
    if (known) return;
    this.store.getState().apply({
      type: "taken", text, startKey: row?.startKey, at: typeof message.timestamp === "number" ? message.timestamp + this.clockShift : undefined, toldAt,
      ...(message.attribution === "agent" ? {} : this.waitingSends()),
    });
    if (text === null) return;
    // One that waited for a free agent, or behind this chat's turn, waits no more.
    if (this.activeSession) void this.reconcileReceipts(this.activeSession);
  }

  private askForOutcomes(): void {
    this.outcomeTicks = OUTCOME_TICKS;
    if (this.activeSession) void this.reconcileReceipts(this.activeSession);
  }

  private setStreamingMessage(message: OmpMessage, phase?: "begins" | "ends"): void {
    const uiMessage = entryToUiMessage({ type: "message", message }, 0);
    if (!uiMessage || uiMessage.role !== "assistant") return;
    this.streamRawText = getRawAssistantText(uiMessage);
    const boundaries = getAssistantDisplayBoundaries(uiMessage);
    this.streamDisplay = streamDisplaySnapshot(this.streamRawText ?? uiMessage.text, uiMessage.text, boundaries);
    // Stream events carry no entry id. Without one per reply every live
    // message was `entry:0`, so a second commit in one turn overwrote the
    // first. It is given once: the provider's own id can come at any point.
    uiMessage.id = heldReply(this.transcript, uiMessage, phase === "begins")?.id ?? `live:${uiMessage.responseKey ?? ++this.unnamedReplies}`;
    this.promptTiming.text(uiMessage.responseKey ?? uiMessage.id, uiMessage.text);
    this.responseChain = message.responseId ?? message.id ?? "live";
    this.pendingDeltas = [];
    const reply = withRawAssistantText(uiMessage, this.streamRawText, boundaries);
    this.store.getState().apply(phase === "ends" ? { type: "reply-end", reply } : { type: "reply", reply, begins: phase === "begins" });
  }

  private commitStreamingMessage(message?: OmpMessage, isCurrent = () => true): void {
    if (!isCurrent()) return;
    if (message?.role === "assistant") this.setStreamingMessage(message, "ends");
    else {
      // A terminal event or authoritative idle state can beat the next frame.
      // Without a final snapshot, queued deltas are the latest received output.
      this.flushPendingStreamDeltas();
      if (!isCurrent()) return;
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
    this.pendingDeltas = [];
  }

  private scheduleStreamFlush(generation: number, path: string): void {
    if (this.flushHandle !== null) return;
    const flush = () => {
      this.flushHandle = null;
      this.flushKind = null;
      if (!this.isCurrent(generation, path)) return;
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

  /** Resume paints the live reply now instead of waiting out the hidden cadence. */
  private flushHiddenStreamNow(): void {
    if (this.flushHandle === null || this.flushKind !== "timer") return;
    window.clearTimeout(this.flushHandle);
    this.flushHandle = null;
    this.flushKind = null;
    this.flushPendingStreamDeltas();
  }

  private flushPendingStreamDeltas(): void {
    const deltas = this.pendingDeltas;
    this.pendingDeltas = [];
    if (deltas.length === 0) return;
    // INVARIANT: Rejoining the whole prefix for every delta caused quadratic
    // work (an 80KB turn over ~500 flushes copied ~20MB). Batch ordinary
    // appends without re-normalizing the response. Raw-coordinate replacements
    // may reconstruct display boundaries, including cuts into buffered text.
    const initialDisplay = this.streamDisplay;
    const current = this.transcript.live;
    if (!initialDisplay || !current) return;
    let display = initialDisplay;
    // External prose replacement cannot reuse the controller's old proof.
    // The transport accumulator still owns its exact raw coordinate base.
    const hasSource = this.streamRawText !== null && getRawAssistantText(current) === this.streamRawText;
    let buffer: string[] = [];
    const flushBuffer = () => {
      if (buffer.length === 0) return;
      const add = buffer.length === 1 ? buffer[0] : buffer.join("");
      display = appendStreamDisplay(display, add);
      buffer = [];
    };
    let generated: number | undefined;
    // Thinking text lives only in the parts, so it is read out of them on the
    // first `th` of a flush and edited as a string from there.
    let thinking: string | null = null;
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
    this.pendingDeltas = [];
  }

  private adoptContextBoundary(entries: readonly OmpEntry[]): void {
    const state = this.store.getState();
    const boundary = newestCompactionBoundary(entries, state.contextBoundary?.at ?? -Infinity);
    if (boundary) state.setContextBoundary(boundary);
  }

  private addMarkers(markers: readonly SessionMarker[]): void {
    if (addTimelineMarkers(markers)) {
      this.store.setState((state) => ({ timelineRevision: state.timelineRevision + 1 }));
    }
  }

  /** Take the reply being written and the running tools, as the daemon last heard them. */
  private takeLive(cut: JsonObject): void {
    const generation = this.generation, path = this.activeSession;
    if (isJsonObject(cut.message) && cut.message.role === "assistant"
      && (typeof cut.message.content === "string" || Array.isArray(cut.message.content))) {
      this.setStreamingMessage(cut.message as OmpMessage);
    }
    if (!Array.isArray(cut.tools)) return;
    for (const tool of cut.tools.slice(0, 8)) {
      if (!path || !this.isCurrent(generation, path)) return;
      if (isJsonObject(tool) && (tool.type === "tool_execution_start" || tool.type === "tool_execution_update")) this.reduceToolExecution(tool, true);
    }
  }

  /** Take a tail page that came with a socket opened over a chat already on screen. */
  private takeBundle(frame: Extract<OmpFrame, { type: "bundle" }>, path: string): void {
    if (this.takeTail(frame.history)) {
      this.persistCurrentTail(path);
      this.store.getState().setStaleHistory(null);
    } else if (!this.transcript.behind) void this.closeGap(frame.history);
    this.store.getState().setOpening(false);
    this.recordSuccess();
  }

  /**
   * The daemon heartbeats every 20s (src/server/http.rs:2115-2129). A visible tab
   * that has heard nothing for 45s is on a dead socket the OS never closed —
   * a classic phone-suspend outcome — so force a reconnect. Visible-only: it
   * used to tick (and return early) while hidden too.
   */
  private startWatchdog(): void {
    if (this.watchdogTimer) return;
    this.suspicionTimer ??= startVisibleInterval(() => {
      if (!this.activeSession || this.disposed) return;
      if (Date.now() - this.lastFrameAt < SUSPICIOUS_SILENCE_MS) return;
      if (this.probedSilenceAt === this.lastFrameAt) return;
      this.probedSilenceAt = this.lastFrameAt;
      void probeLink();
    }, SUSPICION_TICK_MS);
    this.watchdogTimer = startVisibleInterval(() => {
      if (!this.activeSession) return;
      if (Date.now() - this.lastFrameAt < STALE_SOCKET_MS) return;
      if (!this.socket || this.socket.readyState > WebSocket.OPEN) return;
      track("socket", { event: "silent", silentMs: Date.now() - this.lastFrameAt });
      void probeLink();
      this.closeSocket();
      this.store.getState().setConnection("reconnecting");
      this.cancelReconnect();
      this.lastCatchUpAt = 0;
      void this.catchUpWithResult("watchdog-stale").then((recovered) => {
        if (recovered) this.reviveSocket(false, true);
      });
      this.reviveSocket(false, true);
    }, WATCHDOG_TICK_MS);
  }

  private stopWatchdog(): void {
    this.watchdogTimer?.();
    this.suspicionTimer?.();
    this.suspicionTimer = null;
    this.watchdogTimer = null;
  }

  // This probe used to keep firing while hidden and reopen a stale socket
  // from the background, so a pocketed phone redialled the daemon every 30 s
  // for frames nobody could see. Now it runs only while visible; showing the
  // page runs `onVisible`, which revalidates and reconnects at once. Visible,
  // it also catches a socket stuck CLOSING, which the watchdog skips.
  private startLivenessProbe(): void {
    if (this.livenessProbe) return;
    this.livenessProbe = startVisibleInterval(() => {
      if (!this.activeSession || this.disposed) return;
      if (Date.now() - this.lastFrameAt < STALE_SOCKET_MS) return;
      // startWatchdog already handles CONNECTING/OPEN stale sockets (with a
      // catch-up fetch); this probe only rescues sockets stuck CLOSING or absent.
      if (this.socket && this.socket.readyState <= WebSocket.OPEN) return;
      void probeLink();
      if (this.socket) {
        this.closeSocket();
        this.store.getState().setConnection("reconnecting");
      }
      this.cancelReconnect();
      this.reviveSocket();
    }, LIVENESS_PROBE_MS);
  }

  private stopLivenessProbe(): void {
    this.livenessProbe?.();
    this.livenessProbe = null;
  }

  private startOfflineTicker(): void {
    if (this.offlineTicker) return;
    let tick = 0;
    this.offlineTicker = startVisibleInterval(() => {
      tick += 1;
      void this.maintainLocalPendingSends();
      const offline = this.platformOffline() && !this.socketOpen();
      if (!offline) {
        const isDue = this.outcomeTicks > 0;
        if (isDue) this.outcomeTicks -= 1;
        if (tick % RECEIPT_CHECK_TICKS === 0) void this.reconcileReceipts();
        else if (isDue && this.activeSession) void this.reconcileReceipts(this.activeSession);
        else void this.reconcileReceipts(undefined, true);
      }
      // A prompt whose dispatch hit a transient failure goes back to `saved`
      // and nothing retried it while the socket stayed open: it sat queued
      // until an unrelated resume or the next send. Retry on a slow cadence.
      if (tick % 5 === 0 && pendingAll(this.queueNamespace).some((entry) => entry.state === "saved"))
        void this.flushQueue();
      if (!this.activeSession) return;
      // Continue the daemon's bounded fold even in a quiet chat; the listing
      // is not polled here. Reuse catch-up's single-flight and generation fences.
      if (this.configurationPending && !offline && tick % 5 === 0) void this.catchUp("metadata");
      const conn = this.store.getState().connection;
      if (offline && conn !== "offline") {
        this.store.getState().setConnection("offline");
        this.store.getState().setOffline(true);
      } else if (!offline && conn === "offline") {
        this.store.getState().setOffline(false);
        this.store.getState().setConnection(this.socketOpen() ? "open" : "reconnecting");
        this.reviveSocket();
      }
    }, 1000);
  }

  private stopOfflineTicker(): void {
    this.offlineTicker?.();
    this.offlineTicker = null;
  }

  /**
   * Tell the daemon whether this page is visible on every hide/show and on a
   * hidden socket's open. Hidden pages keep their live events/notifications,
   * but do not pin an idle child or keep its session file tailing. Showing a
   * hidden-only audience restarts the tail with a resync; defer a hidden resync
   * until restore so its history/feedback refresh cannot be lost.
   */
  private reportVisibility(socket: WebSocket | null = this.socket): void {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(
        JSON.stringify({
          type: "visibility",
          visible: document.visibilityState !== "hidden",
        }),
      );
    } catch {
      // A failed send means the socket is closing; the next open reports.
    }
  }

  private sendSocketFrame(frame: JsonObject): void {
    // A closed socket is the link indicator's to report, not a stored error.
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(JSON.stringify(frame));
    } catch (error) {
      this.store
        .getState()
        .setError(this.errorMessage(error, "Could not send command"));
    }
  }
  private scheduleReconnect(generation: number, path: string): void {
    if (this.reconnectTimer !== null || !this.isCurrent(generation, path))
      return;
    // Past the failure gate a visible chat still retries, slowly: stopping
    // outright left it in "error" until the user happened to background the
    // app, because nothing else re-armed the socket.
    const gated = this.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
    const attempt = Math.min(this.reconnectAttempt++, 10);
    const base = gated ? 30_000 : Math.min(30_000, 1_000 * 2 ** attempt);
    // Jitter so phones that lost the same laptop do not redial in lockstep.
    const delay = base * (0.8 + Math.random() * 0.4);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.isCurrent(generation, path)) return;
      this.connectSocket(generation, path, gated);
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  private closeSocket(): void {
    if (this.handshakeTimer !== null) {
      window.clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (!this.socket) {
      this.store.getState().setExtensionDialogs(clearExtensionDialogs);
      return;
    }
    const socket = this.socket;
    this.socket = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    socket.close();
    reportChatSocket("down");
    this.store.getState().setExtensionDialogs(clearExtensionDialogs);
  }

  private isCurrent(generation: number, path: string): boolean {
    return (
      !this.disposed &&
      generation === this.generation &&
      path === this.activeSession
    );
  }

  private errorMessage(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
  }
}
