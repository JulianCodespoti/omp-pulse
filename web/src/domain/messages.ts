import { isJsonObject } from "./protocol";
import type { JsonObject, OmpContentPart, OmpEntry, OmpMessage } from "./protocol";
import { rawAssistantText, withRawAssistantText } from "./message-provenance";
import { replyStart } from "./reply-identity";
export type UiRole = "user" | "assistant";

/**
 * A rendered piece of a turn.
 *
 * The wire keeps a turn's reasoning, tool calls and images as sibling parts of
 * one assistant message (`message.content[]`), while the RESULT of a tool lands
 * later as its own `role: "toolResult"` entry carrying `toolCallId`. We stitch
 * the result back onto the call so the UI can show one tool with its input
 * and output together, which is what every modern chat client does.
 */
export type UiPart =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string; redacted?: boolean }
  | { kind: "image"; src: string | null; mimeType: string }
  | { kind: "async-notify"; reports: UiBackgroundReport[] }
  | {
    kind: "tool";
    callId: string;
    name: string;
    args: unknown;
    intent?: string;
    state: "running" | "ok" | "error";
    startedAt?: number;
    /**
     * When the tool finished (epoch ms): the live `tool_execution_end`
     * moment, or the timestamp of its `toolResult` entry. With `startedAt`
     * this is the command's real duration, never a clock still counting.
     */
    endedAt?: number;
    output?: string;
    edits?: UiToolEdit[];
    /** The todo list after this call (todo tool results only). */
    todo?: UiTodoPhase[];
    /** Images returned by the tool, e.g. reading a screenshot. */
    images?: UiToolImage[];
    /** Reported shell completion, independent of the generic tool error flag. */
    shell?: UiShellOutcome;
    /** How each command of a script ended, when omp recorded it: the call itself ends like its last one. */
    commands?: UiCommandEnd[];
    /** The background job this call became. Its output so far only says that it did; gone once the job's own result is in. */
    job?: string;
    /** The result is the background job's own, which omp wrote some time after the call's. */
    late?: true;
    /** Native search coverage and provider outcome, independent of output wording. */
    search?: UiSearchResult;
    presentation?: UiToolPresentation;
    /** `true` when the daemon pruned the output from the transcript. */
    pruned?: boolean;
    /** `true` when `/api/history` shipped a preview; tap opens `ToolSheet` which hydrates full output on demand. */
    outputTruncated?: boolean;
    /** Original UTF-8 byte length of the full tool output when `outputTruncated` is set. */
    outputBytes?: number;
    /**
     * Subagent statuses this call's result reported: a `task` spawn's
     * `details.progress` or a `wait` result's task-job snapshot.
     */
    agents?: UiAgentStatus[];
  };

export interface UiMessage {
  id: string;
  role: UiRole;
  /** Concatenated visible text. Kept for previews, search and copy. */
  text: string;
  parts: UiPart[];
  createdAt?: Date;
  /**
   * Epoch ms when the assistant response began (from `message.timestamp` or
   * `completedAt - duration`), distinct from `createdAt` which records when
   * the JSONL entry was persisted on completion. On a message of the user's,
   * when it was made: one that waited in omp's queue was persisted much later.
   */
  startedAt?: number;
  /** Client only: when omp told that it had taken this message sent from here, on this device's clock. */
  takenAt?: number;
  /** Wall time when the daemon marked this turn complete, when present. */
  completedAt?: Date;
  sourceEntryId?: string;
  /** A saved bash or Python command draws on the assistant side, but is not a model reply. */
  execution?: true;
  /** Deliberately displayed extension content, not model reasoning or tool activity. */
  customType?: string;
  /** The user's request as the voice model passed it on: close to what was said, not word for word. */
  spoken?: true;
  /** Structured `details` an omp extension passed to `pi.sendMessage`; handed to a claiming transcript plugin. */
  customDetails?: unknown;
  /** Client-only composition of the admitted prompt; not a delivery or storage receipt. */
  localAttachmentCount?: number;
  /** The provider's id for this reply, or where it started when it never got one. See `reply-identity.ts`. */
  responseKey?: string;
  /** Where this reply started, or when this message of the user's was made and how it begins: the one name its live and saved copies always share. */
  startKey?: string;
  /**
   * The id this row had on screen before the message that replaced it took its place
   * (a sent prompt's optimistic echo, a streamed reply's live copy). React keys and the
   * entrance animation follow `slotOf`, so the swap is not a remount that fades in again.
   */
  slotKey?: string;
  /** Client-only live-ingested Markdown policy; never persisted or proof of paint. */
  eagerMarkdown?: boolean;
  stopReason?: string;
  /** Assistant turns carry the model that produced them. */
  model?: string;
  /** Set when the provider returned an error for this turn. */
  errorMessage?: string;
  /** Per-turn token usage forwarded from the daemon (assistant turns only). */
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    total?: number;
    cost?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      total?: number;
    };
  };
  /** Provider request duration in ms (assistant only); omp's tokens/s denominator. */
  duration?: number;
  /**
   * Live only: bytes the daemon says the model has generated so far (the
   * delta frame's `g`), covering thinking and tool args the phone never
   * receives as text. See src/server/delta.rs `generated_len`.
   */
  generated?: number;
  /** Snapshot of context pressure at the end of this turn (assistant only). */
  contextSnapshot?: {
    promptTokens?: number;
    nonMessageTokens?: number;
    compactionEpoch?: number;
  };
  /**
   * omp's auto-retry verdict on this errored attempt: `superseded` once a
   * retry replaced it, `recovered` once a retry succeeded. Absent on the
   * error a turn ended on.
   */
  retry?: { status: "superseded" | "recovered"; attempt: number };
  /** The provider refused this reply: omp kept what it said out of the file and wrote down only the refusal. */
  refused?: boolean;
}

/** The identity a message's row keeps for as long as it is on screen. */
export const slotOf = (message: UiMessage): string => message.slotKey ?? message.id;

/** `next`, taking the row `prior` had: the message that replaces another inherits its slot. */
export function inheritSlot(next: UiMessage, prior: UiMessage | null | undefined): UiMessage {
  if (!prior || next.slotKey) return next;
  const slot = slotOf(prior);
  return slot === next.id ? next : { ...next, slotKey: slot };
}

/** A `role: "toolResult"` entry that has not found its call yet. */
export interface UiToolResult {
  callId: string;
  name: string;
  output: string;
  isError: boolean;
  pruned: boolean;
  outputTruncated?: boolean;
  outputBytes?: number;
  /** Image blocks from the result; a tool_result may carry them (types.ts:941). */
  images?: UiToolImage[];
  shell?: UiShellOutcome;
  commands?: UiCommandEnd[];
  job?: string;
  late?: true;
  search?: UiSearchResult;
  presentation?: UiToolPresentation;
  /** Epoch ms the result entry was written: the moment the tool finished. */
  at?: number;
  edits?: UiToolEdit[];
  todo?: UiTodoPhase[];
  agents?: UiAgentStatus[];
}

export interface UiSearchResult {
  kind: "grep" | "web";
  matchCount?: number;
  sourceCount?: number;
  error?: string;
  truncated: boolean;
  fileLimitReached?: number;
  /** Native grep also uses this field for its configured total-match cap. */
  perFileLimitReached?: number;
  linesTruncated?: boolean;
  outputTruncated?: boolean;
}

/**
 * OMP 18.10.4: tools/grep.ts reports caps only in details; web/search/index.ts
 * returns provider failures in details.error without setting isError.
 * Never infer either outcome from words inside the returned matches/answer.
 */
export function parseToolSearch(name: string, details: unknown): UiSearchResult | undefined {
  if (!isJsonObject(details)) return undefined;
  const tool = name.toLowerCase().split(/[.:/]/).at(-1);
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (tool === "web_search") {
    const response = details.response;
    if (!isJsonObject(response) || typeof response.provider !== "string" || !Array.isArray(response.sources)) return undefined;
    return {
      kind: "web", sourceCount: response.sources.length, truncated: false,
      ...(typeof details.error === "string" && details.error.trim() ? { error: details.error } : {}),
    };
  }
  if (tool !== "grep") return undefined;
  const meta = isJsonObject(details.meta) ? details.meta : undefined;
  const limits = isJsonObject(meta?.limits) ? meta.limits : undefined;
  const fileLimitReached = count(details.fileLimitReached);
  const perFileLimitReached = count(details.perFileLimitReached);
  const linesTruncated = details.linesTruncated === true || isJsonObject(limits?.columnTruncated);
  const outputTruncated = isJsonObject(meta?.truncation) || (isJsonObject(details.truncation) && details.truncation.truncated === true);
  return {
    kind: "grep", matchCount: count(details.matchCount),
    truncated: details.truncated === true || fileLimitReached !== undefined || perFileLimitReached !== undefined || linesTruncated || outputTruncated,
    fileLimitReached, perFileLimitReached, linesTruncated, outputTruncated,
  };
}

export interface UiToolEdit {
  path: string;
  added: number;
  removed: number;
  diff: string;
  truncated: boolean;
  firstChangedLine?: number;
  op?: string;
  sourcePath?: string;
  /** This file's own failure inside a batch; it carries no diff to count. */
  error?: string;
}

/**
 * OMP 18.10.4 records one edit directly, or a multi-file batch in
 * `perFileResults`. Its aggregate `diff` has no per-file identity; never
 * substitute that, snapshots or today's file contents for a recorded diff.
 */
export function parseToolEdits(name: string, details: unknown): UiToolEdit[] | undefined {
  const tool = name.toLowerCase().split(/[.:/]/).at(-1);
  if ((tool !== "edit" && tool !== "write") || !isJsonObject(details)) return undefined;
  const records = Array.isArray(details.perFileResults) ? details.perFileResults : [details];
  const edits = records.filter(isJsonObject).flatMap((record) => {
    const path = typeof record.path === "string" ? record.path : "";
    if (!path) return [];
    return [parseRecordedEdit(path, record)];
  });
  return edits.length ? edits : undefined;
}

/**
 * A failed call is only trusted per file: a batch that marks which files failed
 * keeps the ones that landed. Without such a marker (a single edit, or a batch
 * that merely failed) no recorded diff may claim success.
 */
export function recordedEdits(name: string, details: unknown, isError: boolean): UiToolEdit[] | undefined {
  const edits = parseToolEdits(name, details);
  return isError && !edits?.some((edit) => edit.error) ? undefined : edits;
}

/** The edits of a finished call that really landed: none while running, and none from a failed call that did not say which files failed. */
export function landedEdits(part: { state: string; edits?: readonly UiToolEdit[] }): UiToolEdit[] {
  if (part.state === "running" || !part.edits) return [];
  if (part.state === "error" && !part.edits.some((edit) => edit.error)) return [];
  return part.edits.filter((edit) => !edit.error);
}

/** Count the full recorded patch before capping its display, independently per file. */
function parseRecordedEdit(path: string, record: JsonObject): UiToolEdit {
  const text = typeof record.diff === "string" ? record.diff : "";
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("diff --git ")) { inHunk = false; continue; }
    if (line.startsWith("@@")) { inHunk = true; continue; }
    if (!inHunk && /^(?:\+\+\+|---)(?:\s|$)/.test(line)) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  const limit = 20_000;
  const boundary = text.lastIndexOf("\n", limit);
  const end = text.length > limit ? (boundary >= 0 ? boundary : limit) : text.length;
  return {
    path, added, removed, diff: text.slice(0, end), truncated: text.length > limit,
    firstChangedLine: typeof record.firstChangedLine === "number" ? record.firstChangedLine : undefined,
    op: typeof record.op === "string" ? record.op : undefined,
    sourcePath: typeof record.sourcePath === "string" ? record.sourcePath : undefined,
    error: typeof record.displayErrorText === "string" && record.displayErrorText ? record.displayErrorText
      : typeof record.errorText === "string" && record.errorText ? record.errorText
        : record.isError === true ? "This file could not be edited." : undefined
  };
}

export type UiTodoStatus = "pending" | "in_progress" | "completed" | "abandoned";

export interface UiTodoTask {
  content: string;
  status: UiTodoStatus;
  details?: string;
  notes?: string | string[];
}

export interface UiTodoPhase {
  name: string;
  tasks: UiTodoTask[];
}

/** Older cached and persisted boards may still carry `blocked` or `done`. */
export function todoStatus(status: unknown): UiTodoStatus {
  if (status === "completed" || status === "done") return "completed";
  return status === "in_progress" || status === "abandoned" ? status : "pending";
}

export function todoNotes(task: UiTodoTask): string | undefined {
  return typeof task.notes === "string" ? task.notes : task.notes?.join("\n");
}

/** An empty authoritative board is different from a runtime that did not report one. */
export function parseTodoBoard(value: unknown): UiTodoPhase[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const phases: UiTodoPhase[] = [];
  for (const raw of value) {
    // This same board is used for a full replacement. Dropping a malformed
    // row would turn editing a different task into an accidental deletion.
    if (!isJsonObject(raw) || !Array.isArray(raw.tasks)) return undefined;
    const tasks: UiTodoTask[] = [];
    for (const task of raw.tasks) {
      if (!isJsonObject(task) || typeof task.content !== "string") return undefined;
      tasks.push({
        content: task.content,
        status: todoStatus(task.status),
        ...(typeof task.details === "string" ? { details: task.details } : {}),
        ...(typeof task.notes === "string" ? { notes: [task.notes] }
          : Array.isArray(task.notes) ? { notes: task.notes.filter((note): note is string => typeof note === "string") } : {}),
      });
    }
    phases.push({ name: typeof raw.name === "string" ? raw.name : "", tasks });
  }
  return phases;
}

/** A todo tool result records a whole board, not an operation to replay. */
export function parseTodoPhases(name: string, details: unknown): UiTodoPhase[] | undefined {
  return name.toLowerCase().split(/[.:/]/).at(-1) === "todo" && isJsonObject(details) ? parseTodoBoard(details.phases) : undefined;
}

/**
 * One subagent's reported status (`pending`, `running`, `completed`,
 * `failed`, `cancelled`…), keyed by omp's agent/job id. omp runs `task`
 * asynchronously: the call returns at spawn time with every agent `pending`,
 * and each agent's end arrives later as a `wait` snapshot or an
 * `async-result` notice, never as a second result of that call.
 */
export interface UiAgentStatus {
  id: string;
  status: string;
}

/** Agent statuses a `task` (`details.progress`) or `wait` (`details.jobs`, task jobs only) result carries. */
export function parseAgentStatuses(name: string, details: unknown): UiAgentStatus[] | undefined {
  if (!isJsonObject(details)) return undefined;
  const tool = name.toLowerCase().split(/[.:/]/).at(-1);
  const rows = tool === "task" ? details.progress : tool === "wait" ? details.jobs : undefined;
  if (!Array.isArray(rows)) return undefined;
  const out: UiAgentStatus[] = [];
  for (const raw of rows) {
    if (!isJsonObject(raw) || (tool === "wait" && raw.type !== undefined && raw.type !== "task")) continue;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    const status = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : "";
    if (id && status) out.push({ id, status });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * A background job's completion notice (`custom_message`, customType
 * `async-result`): the task jobs it delivered. The outcome is read from the
 * notice's `<task-result … status="…">` tag; a delivered job without one
 * still finished.
 */
function asyncResultStatuses(entry: OmpEntry | OmpMessage): UiAgentStatus[] {
  const details = entry.details;
  if (!isJsonObject(details) || !Array.isArray(details.jobs)) return [];
  const content = typeof entry.content === "string" ? entry.content
    : Array.isArray(entry.content) ? entry.content.map((part) =>
      isJsonObject(part) && part.type === "text" && typeof part.text === "string" ? part.text : "").join("") : "";
  const out: UiAgentStatus[] = [];
  for (const job of details.jobs) {
    if (!isJsonObject(job) || job.type !== "task") continue;
    const id = typeof job.jobId === "string" ? job.jobId.trim() : "";
    if (!id) continue;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tag = new RegExp(`<task-result id="${escaped}"[^>]*\\bstatus="([A-Za-z_-]+)"`).exec(content);
    out.push({ id, status: tag?.[1]?.toLowerCase() ?? "completed" });
  }
  return out;
}

/** `{ agents }` only when there are some, so parts without agents keep their exact shape. */
export function withAgents(agents: UiAgentStatus[] | undefined): { agents?: UiAgentStatus[] } {
  return agents ? { agents } : {};
}

export interface Transcript {
  messages: UiMessage[];
  /** What each entry of the batch draws, in step with the batch; null for one that draws nothing. */
  rows: (UiMessage | null)[];
  /** Results whose call is in an older page than this batch. */
  orphanResults: UiToolResult[];
  /** Agents that custom `async-result` notices in this batch report as finished. */
  settledAgents: UiAgentStatus[];
}

export interface UiBackgroundReport {
  id: string;
  type: "job" | "service";
  state: "running" | "finished" | "unknown";
  lines: string[];
  omitted: number;
  reportingStopped: boolean;
}

function backgroundReports(details: unknown): UiBackgroundReport[] {
  if (!isJsonObject(details) || !Array.isArray(details.reports)) return [];
  const reports: UiBackgroundReport[] = [];
  for (const report of details.reports) {
    // omp names a background job by its tool ("bash"); "job" is the phone's word
    // and what cached tails hold.
    if (!isJsonObject(report)) continue;
    const type = report.type === "service" ? "service" : report.type === "bash" || report.type === "job" ? "job" : null;
    if (type === null
      || typeof report.id !== "string" || !report.id.trim() || !Array.isArray(report.lines)) continue;
    reports.push({
      id: report.id,
      type,
      state: report.running === true ? "running" : report.running === false ? "finished" : "unknown",
      lines: report.lines.filter((line): line is string => typeof line === "string"),
      omitted: typeof report.omitted === "number" && Number.isSafeInteger(report.omitted) && report.omitted > 0 ? report.omitted : 0,
      reportingStopped: report.stopped === true,
    });
  }
  return reports;
}

export interface UiAdvisorNote {
  note: string;
  severity: "nit" | "concern" | "blocker" | null;
  /** Named advisors only; omp omits the default one. */
  advisor: string;
}

/** omp's `advisor` message: a reviewer's notes, never the agent's own words. */
export function advisorNotes(details: unknown): UiAdvisorNote[] {
  if (!isJsonObject(details) || !Array.isArray(details.notes)) return [];
  return details.notes.flatMap((entry) => {
    if (!isJsonObject(entry) || typeof entry.note !== "string" || !entry.note.trim()) return [];
    const { severity } = entry;
    return [{
      note: entry.note.trim(),
      severity: severity === "nit" || severity === "concern" || severity === "blocker" ? severity : null,
      advisor: typeof entry.advisor === "string" ? entry.advisor.trim() : "",
    }];
  });
}

/**
 * Images are stored by content hash (`blob:sha256:…`) and the bytes stay on the
 * desktop, so the phone can only render inline base64. Anything else becomes a
 * placeholder rather than a broken image.
 */
function imageSrc(part: JsonObject, inlineLimit = 200_000): string | null {
  const data = typeof part.data === "string" ? part.data : "";
  if (!data) return null;
  if (data.startsWith("data:")) return data.length <= inlineLimit ? data : null;
  if (/^blob:/i.test(data)) {
    // Keep the `blob:sha256:<hash>` reference — ImagePart will fetch via `/api/blob/{hash}`.
    return data;
  }
  if (data.length > inlineLimit) return null;
  if (!/^[A-Za-z0-9+/=\s]+$/.test(data)) return null;
  const mime = typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "image/png";
  return `data:${mime};base64,${data}`;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function partsFromContent(content: OmpMessage["content"] | OmpEntry["content"], displayBoundaries?: number[]): UiPart[] {
  if (typeof content === "string") return content ? [{ kind: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];

  const parts: UiPart[] = [];
  let rawOffset = 0;
  for (const raw of content as OmpContentPart[]) {
    if (!raw || typeof raw !== "object") continue;
    const part = raw as JsonObject;
    switch (part.type) {
      case "text": {
        const text = typeof part.text === "string" ? part.text : "";
        if (!text) break;
        // Coalesce runs of text so markdown split across parts still parses
        // as one document. Bare `previous.text += text` broke fenced blocks:
        // "construction:" + "```ts\n..." => "construction:```ts" — fence not at
        // line start, renderer emitted inline garble instead of a block. Insert
        // a single newline only when the next chunk starts a fence. A blank
        // line ("\\n\\n") would also fix the fence but turns a mid-sentence
        // split ("Hello " + "world") into a paragraph break; a single "\\n"
        // keeps mid-sentence on one line (rendered as a soft break) while still
        // putting "```" at column 0. We also avoid doubling newlines already
        // present.
        const previous = parts.at(-1);
        if (previous?.kind === "text") {
          const trimmed = text.trimStart();
          const startsFence = trimmed.startsWith("```") || trimmed.startsWith("~~~");
          const needsNewline =
            startsFence && !previous.text.endsWith("\n") && !text.startsWith("\n");
          // Record the actual insertion, including adjacency exposed by omitted
          // parts. Non-text parts never add units to the wire coordinate base.
          if (needsNewline) displayBoundaries?.push(rawOffset);
          previous.text += needsNewline ? `\n${text}` : text;
        } else parts.push({ kind: "text", text });
        rawOffset += text.length;
        break;
      }
      case "thinking": {
        const text = typeof part.thinking === "string" ? part.thinking : "";
        const sig = typeof part.thinkingSignature === "string" ? part.thinkingSignature : "";
        const redacted = !text && !!sig;
        if (!text && !redacted) break;
        if (redacted) {
          parts.push({ kind: "thinking", text: "", redacted: true });
          break;
        }
        const previous = parts.at(-1);
        if (previous?.kind === "thinking" && !previous.redacted) previous.text += text;
        else parts.push({ kind: "thinking", text });
        break;
      }
      case "redactedThinking": {
        // Provider fully redacted the reasoning block.
        parts.push({ kind: "thinking", text: "", redacted: true });
        break;
      }
      case "image":
        parts.push({
          kind: "image",
          src: imageSrc(part),
          mimeType: typeof part.mimeType === "string" ? part.mimeType : "image/png",
        });
        break;
      case "toolCall":
      case "tool_use": {
        const callId =
          typeof part.id === "string"
            ? part.id
            : typeof part.tool_use_id === "string"
              ? part.tool_use_id
              : "";
        if (!callId) break;
        parts.push({
          kind: "tool",
          callId,
          name: typeof part.name === "string" ? part.name : "tool",
          args: part.arguments ?? part.input ?? null,
          intent: typeof part.intent === "string" ? part.intent : undefined,
          state: "running",
        });
        break;
      }
      // Anthropic's native server-side tools (web search, code execution)
      // arrive as their own block type, NOT as a `toolCall`
      // (packages/ai/src/types.ts:712). They fell through `default` and
      // vanished: the answer rendered with nothing above it, so a turn that
      // searched the web looked like the model simply knew.
      case "anthropicServerTool": {
        const block = isJsonObject(part.block) ? part.block : null;
        if (!block) break;
        const blockType = typeof block.type === "string" ? block.type : "";
        const id =
          typeof block.id === "string"
            ? block.id
            : typeof block.tool_use_id === "string"
              ? block.tool_use_id
              : "";
        if (!id) break;
        if (blockType.endsWith("_tool_result")) {
          // The result half: attach it to the call rather than adding a card.
          const call = parts.find((p) => p.kind === "tool" && p.callId === id);
          if (call && call.kind === "tool") {
            call.state = "ok";
            call.output = stringify(block.content);
          }
          break;
        }
        parts.push({
          kind: "tool",
          callId: id,
          name: typeof block.name === "string" ? block.name : blockType || "server tool",
          args: block.input ?? null,
          state: "running",
        });
        break;
      }
      default:
        break;
    }
  }
  return parts;
}

export function textFromParts(parts: readonly UiPart[]): string {
  let text = "";
  for (const part of parts) if (part.kind === "text") text += part.text;
  return text;
}

/**
 * Human-readable peek at a daemon `partial` frame (the unterminated tail of
 * the session file). Ports the legacy client's `cleanPartialText
 * (public/index.html): a fully-written line not yet newline-terminated
 * parses whole; a torn mid-string line surfaces the tail of the last
 * text/thinking value via incremental unescape. Returns null when no prose
 * is recoverable — callers fall back to the raw blob or nothing, never JSON
 * in the transcript. Caps mirror the legacy client (4k in, 2k out).
 */
export function provisionalTextFromPartial(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const capped = text.length > 4000 ? text.slice(-4000) : text;
  try {
    const value: unknown = JSON.parse(capped);
    if (isJsonObject(value)) {
      const message = value.message;
      if (value.type === "custom_message" || isJsonObject(message) && (message.role === "custom" || message.role === "hookMessage")) {
        return entryToUiMessage(value as OmpEntry, 0)?.text.trim() || null;
      }
      if (isJsonObject(message)) {
        const out = textFromParts(
          partsFromContent(message.content as OmpMessage["content"]),
        ).trim();
        return out || null;
      }
    }
  } catch {
    // Torn line: fall through to the tail scan below.
  }
  // A torn custom entry has not established its display policy yet. In
  // particular display:false may occur after content in the serialized row.
  if (/"(?:type|role)"\s*:\s*"(?:custom_message|custom|hookMessage)"/.test(text.slice(0, 4000))) return null;
  const keys = ['"thinking":"', '"text":"'];
  let at = -1;
  let keyLen = 0;
  for (const key of keys) {
    const idx = capped.lastIndexOf(key);
    if (idx > at) {
      at = idx;
      keyLen = key.length;
    }
  }
  if (at < 0) return null;
  const show = unescapeJsonTail(capped.slice(at + keyLen));
  return show.trim() || null;
}

/** Best-effort unescape of an in-progress JSON string value: decode escapes
 * until the unescaped closing quote, which may not exist yet. */
function unescapeJsonTail(s: string): string {
  let out = "";
  let clipped = s;
  if (clipped.length > 2000) clipped = clipped.slice(0, 1997) + "…";
  let i = 0;
  while (i < clipped.length) {
    const ch = clipped[i];
    if (ch === '"') break;
    if (ch === "\\") {
      i++;
      if (i >= clipped.length) {
        out += "\\";
        break;
      }
      const e = clipped[i];
      if (e === "n") out += "\n";
      else if (e === "t") out += "\t";
      else if (e === "r") out += "\r";
      else if (e === "b") out += "\b";
      else if (e === "f") out += "\f";
      else if (e === "u") {
        const hex = clipped.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else {
          out += "\\u";
        }
      } else out += e;
    } else {
      out += ch;
    }
    i++;
  }
  return out;
}

function dateFromValue(value: unknown): Date | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value < 1e12 ? value * 1000 : value);
  }
  if (typeof value === "string") {
    const timestamp = Date.parse(value);
    if (Number.isFinite(timestamp)) return new Date(timestamp);
  }
  return undefined;
}

export interface UiContextBoundary {
  entryId: string;
  /** Epoch ms on the native clock, matching history message.createdAt. */
  at: number;
  /** Native reduced context estimate; absence means unknown, never tokensBefore. */
  tokens?: number;
}

/** Newer compaction receipts invalidate old context measurements, not session spend. */
export function newestCompactionBoundary(entries: readonly OmpEntry[], after: number): UiContextBoundary | null {
  let newest: UiContextBoundary | null = null;
  for (const entry of entries) {
    if (entry.type !== "compaction" || typeof entry.id !== "string") continue;
    const at = dateFromValue(entry.timestamp)?.getTime();
    if (at === undefined || !Number.isFinite(at) || at <= after || (newest && at < newest.at)) continue;
    const tokens = typeof entry.tokensAfter === "number" && Number.isSafeInteger(entry.tokensAfter) && entry.tokensAfter >= 0
      ? entry.tokensAfter : undefined;
    newest = { entryId: entry.id, at, ...(tokens !== undefined ? { tokens } : {}) };
  }
  return newest;
}

function messageId(entry: OmpEntry, message: OmpMessage, index: number): string {
  return message.id ?? entry.id ?? `entry:${index}`;
}

export interface UiToolImage {
  src: string | null;
  mimeType: string;
  /** What the picture is, from the note just before it ("cb1.png", "lab screenshot"). */
  caption?: string;
}

/**
 * Notes a harness puts just before an image in a result for the model: Freehand's
 * "[image /tmp/a.png: attached for this turn only; …]" and "[looked at: <caption>]". They are
 * not the command's output; the phone shows the picture, and the note becomes its caption.
 */
const IMAGE_NOTE = /^\s*\[(?:image (\S[^\]]*?): (?:attached|not attached)[^\]]*|looked at: ([^\]]*))\]\s*$/;

export function imageNoteCaption(text: string): string | null {
  const m = IMAGE_NOTE.exec(text);
  if (!m) return null;
  if (m[2] !== undefined) return m[2].trim();
  return m[1]!.split("/").pop()!.trim();
}

export type UiShellOutcome =
  | { kind: "exit"; code: number }
  | { kind: "timeout" }
  | { kind: "cancelled" }
  | { kind: "unknown" };

export interface UiCommandEnd {
  text: string;
  /** Its exit status; null when `&&` or `||` passed over it. */
  status: number | null;
}

/** `details.commands` as the daemon keeps it from omp's trace (`kept_from_trace` in src/sessions/jsonl/slim.rs). */
export function parseCommandEnds(details: unknown): UiCommandEnd[] | undefined {
  if (!isJsonObject(details) || !Array.isArray(details.commands)) return undefined;
  return details.commands.flatMap((row) => {
    if (!Array.isArray(row)) return [];
    const [text, status] = row as unknown[];
    return typeof text === "string" && (status === null || typeof status === "number") ? [{ text, status }] : [];
  });
}

/** The background job a result says its command has become. */
export function parseJob(details: unknown): string | undefined {
  const job = isJsonObject(details) && isJsonObject(details.async) ? details.async : null;
  return job?.state === "running" && typeof job.jobId === "string" ? job.jobId : undefined;
}

interface UiWorkflowProgress {
  name: string;
  status?: string;
  conclusion?: string;
  durationSeconds?: number;
}

export interface UiWorkflowStep extends UiWorkflowProgress {
  number: number;
}

export interface UiWorkflowJob extends UiWorkflowProgress {
  id: number;
  steps: UiWorkflowStep[];
}

interface UiWorkflowRun extends UiWorkflowProgress {
  id: number;
  jobs: UiWorkflowJob[];
}

export interface UiWorkflowWatch {
  repo?: string;
  note?: string;
  runs: UiWorkflowRun[];
}

export interface UiToolCommand {
  name: string;
  mode: "help" | "execute";
  /** Progress updates use a provisional exit code, not a completion receipt. */
  exitCode?: number;
  args?: JsonObject;
  workflow?: UiWorkflowWatch;
}

export type UiToolPresentation =
  | { kind: "tool-commands"; commands: UiToolCommand[] }
  | { kind: "workflow"; watch: UiWorkflowWatch }
  | { kind: "ask"; answers: UiAskAnswer[] }
  | { kind: "ask-timeout"; outcome: "submitted" | "unanswered"; answers?: UiAskAnswer[] };

/** What omp recorded for one question of an `ask`; an empty answer was left blank. */
export interface UiAskAnswer { question: string; answer: string }

/** In the order the form asks them. */
function askAnswers(details: JsonObject): UiAskAnswer[] {
  const records = [details.answers, details.results].find(Array.isArray) ?? [details];
  return records.flatMap((entry) => {
    if (!isJsonObject(entry) || typeof entry.question !== "string") return [];
    if (typeof entry.answer === "string") return [{ question: entry.question, answer: entry.answer }];
    // Older asks record the picks and the typed text apart.
    const picked = Array.isArray(entry.selectedOptions) ? entry.selectedOptions.filter((label) => typeof label === "string") : [];
    if (typeof entry.customInput === "string" && entry.customInput.trim()) picked.push(entry.customInput.trim());
    return [{ question: entry.question, answer: picked.join(", ") }];
  });
}

function workflowProgress(name: string, record: JsonObject): UiWorkflowProgress {
  const { status, conclusion, durationSeconds } = record;
  return {
    name,
    ...(typeof status === "string" && status ? { status } : {}),
    ...(typeof conclusion === "string" && conclusion ? { conclusion } : {}),
    ...(typeof durationSeconds === "number" && Number.isFinite(durationSeconds) && durationSeconds >= 0 ? { durationSeconds } : {}),
  };
}

function workflowJobs(value: unknown): UiWorkflowJob[] {
  if (!Array.isArray(value)) return [];
  const jobs: UiWorkflowJob[] = [];
  for (const job of value) {
    if (!isJsonObject(job) || typeof job.id !== "number" || !Number.isSafeInteger(job.id) || typeof job.name !== "string") continue;
    const steps: UiWorkflowStep[] = [];
    if (Array.isArray(job.steps)) {
      for (const step of job.steps) {
        if (!isJsonObject(step) || typeof step.number !== "number" || !Number.isSafeInteger(step.number) || typeof step.name !== "string") continue;
        steps.push({ ...workflowProgress(step.name, step), number: step.number });
      }
    }
    jobs.push({ ...workflowProgress(job.name, job), id: job.id, steps });
  }
  return jobs;
}

/** `github run_watch` wraps a single run or a commit's runs in `details.watch`. */
function workflowWatch(details: unknown): UiWorkflowWatch | undefined {
  if (!isJsonObject(details)) return undefined;
  const watch = isJsonObject(details.watch) ? details.watch : details;
  const records = Array.isArray(watch.runs) ? watch.runs : isJsonObject(watch.run) ? [watch.run] : [];
  const runs: UiWorkflowRun[] = [];
  for (const run of records) {
    if (!isJsonObject(run) || typeof run.id !== "number" || !Number.isSafeInteger(run.id) || !Array.isArray(run.jobs)) continue;
    const name = typeof run.workflowName === "string" && run.workflowName ? run.workflowName
      : typeof run.displayTitle === "string" && run.displayTitle ? run.displayTitle : `Run #${run.id}`;
    runs.push({ ...workflowProgress(name, run), id: run.id, jobs: workflowJobs(run.jobs) });
  }
  // Older watch results had job summaries but no steps; keep their output as text.
  if (!runs.some((run) => run.jobs.some((job) => job.steps.length > 0))) return undefined;
  return {
    runs,
    ...(typeof watch.repo === "string" ? { repo: watch.repo } : {}),
    ...(typeof watch.note === "string" ? { note: watch.note } : {}),
  };
}

/** Structured receipts shared by tool execution frames and saved tool results. */
export function parseToolPresentation(name: string, details: unknown, phase: "update" | "result"): UiToolPresentation | undefined {
  if (!isJsonObject(details)) return undefined;
  const tool = name.toLowerCase().split(/[.:/]/).at(-1);
  if (tool === "ask" && phase === "result" && details.timedOut === true) {
    const answered = Array.isArray(details.answers) && details.answers.some((answer) => isJsonObject(answer)
      && (typeof answer.answer === "string" || Array.isArray(answer.selectedOptions) || typeof answer.customInput === "string"));
    const answers = askAnswers(details);
    return { kind: "ask-timeout", outcome: answered ? "submitted" : "unanswered", ...(answers.length ? { answers } : {}) };
  }
  if (tool === "ask" && phase === "result") {
    const answers = askAnswers(details);
    return answers.length ? { kind: "ask", answers } : undefined;
  }
  if (tool === "github") {
    const watch = workflowWatch(details);
    return watch ? { kind: "workflow", watch } : undefined;
  }
  if (tool !== "bash" || !Array.isArray(details.toolCommands)) return undefined;
  const commands: UiToolCommand[] = [];
  for (const dispatch of details.toolCommands) {
    if (!isJsonObject(dispatch) || typeof dispatch.tool !== "string" || !dispatch.tool.trim()
      || (dispatch.mode !== "help" && dispatch.mode !== "execute")) continue;
    const workflow = dispatch.tool === "github" ? workflowWatch(dispatch.inner) : undefined;
    commands.push({
      name: dispatch.tool,
      mode: dispatch.mode,
      ...(phase === "result" && typeof dispatch.exitCode === "number" && Number.isSafeInteger(dispatch.exitCode) ? { exitCode: dispatch.exitCode } : {}),
      ...(isJsonObject(dispatch.args) ? { args: dispatch.args } : {}),
      ...(workflow ? { workflow } : {}),
    });
  }
  return commands.length ? { kind: "tool-commands", commands } : undefined;
}

/** Native generation results put images in details, not content. Keep failed slots. */
export function parseToolImages(name: string, content: unknown, details: unknown): UiToolImage[] | undefined {
  const generated = name.toLowerCase().split(/[.:/]/).at(-1) === "generate_image";
  const records = generated && isJsonObject(details) && Array.isArray(details.images)
    ? details.images : Array.isArray(content) ? content.filter((raw) => isJsonObject(raw) && raw.type === "image") : [];
  // Live results may still be inline; persisted OMP results use cheap blob refs.
  // Bound retained inline data per call, without silently dropping unavailable slots.
  let remaining = 16 * 1024 * 1024;
  const captions = new Map<unknown, string>();
  if (!generated && Array.isArray(content)) {
    for (let i = 1; i < content.length; i++) {
      const before = content[i - 1];
      const caption = isJsonObject(before) && before.type === "text" && typeof before.text === "string" ? imageNoteCaption(before.text) : null;
      if (caption) captions.set(content[i], caption);
    }
  }
  const images = records.map((raw): UiToolImage => {
    const block = isJsonObject(raw) ? raw : {};
    const src = imageSrc(block, Math.min(8 * 1024 * 1024, remaining));
    if (src && !src.startsWith("blob:")) remaining -= src.length;
    const caption = captions.get(raw);
    return { src, mimeType: typeof block.mimeType === "string" ? block.mimeType : "image/png", ...(caption ? { caption } : {}) };
  });
  // A generated image whose record was dropped still has its path; keep its slot visible.
  if (generated && isJsonObject(details) && Array.isArray(details.imagePaths)) {
    while (images.length < details.imagePaths.length) images.push({ src: null, mimeType: "image/png" });
  }
  return images.length || (generated && isJsonObject(details) && Array.isArray(details.images)) ? images : undefined;
}

/** OMP's structured result wins over legacy output notices. A failure is not exit 1. */
export function parseShellOutcome(name: string, details: unknown, output: string, isError: boolean): UiShellOutcome | undefined {
  if (!/(?:^|[.:/])(?:bash|shell|run)$/.test(name.toLowerCase())) return undefined;
  if (isJsonObject(details)) {
    if (details.timedOut === true) return { kind: "timeout" };
    if (details.cancelled === true || (isJsonObject(details.async) && details.async.state === "cancelled")) return { kind: "cancelled" };
    if (typeof details.exitCode === "number" && Number.isSafeInteger(details.exitCode)) return { kind: "exit", code: details.exitCode };
  }
  // Thrown ToolError cancellations have no details. Match only native notices,
  // never a random mention in stdout, and never inspect an unbounded output.
  const tail = output.slice(-4096).trimEnd();
  if (isError && (/^\[(?:Command )?cancelled\]/.test(output) || /(?:^|\n)(?:\[(?:Command )?(?:cancelled|aborted)\]|Command aborted)\s*$/.test(tail))) return { kind: "cancelled" };
  if (isError && /(?:^|\n)\[?Command timed out(?: after [\d.]+ seconds)?\]?\s*$/.test(tail)) return { kind: "timeout" };
  const notice = /(?:^|\n)(?:\[)?Command exited with (?:code|status) (-?\d+)(?:\])?\s*$/.exec(tail);
  if (notice) return { kind: "exit", code: Number(notice[1]) };
  return { kind: "unknown" };
}

export function toolResultFromEntry(message: OmpMessage, at?: number): UiToolResult | null {
  const callId = typeof message.toolCallId === "string" ? message.toolCallId : "";
  if (!callId) return null;
  const name = typeof message.toolName === "string" ? message.toolName : "tool";
  let output: string;
  if (Array.isArray(message.content)) {
    const textual: unknown[] = [];
    for (const raw of message.content as OmpContentPart[]) {
      const block = raw as JsonObject | null;
      if (block && typeof block === "object" && block.type === "image") {
        // Image slots are normalized together with native generated images below.
        continue;
      }
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
        // Freehand mode appends its meter ("[harness] turn 12 | context …") to every result for the
        // model; it is not the command's output, and on a phone it buried the last lines of it.
        if (HARNESS_NOTE.test(block.text) || imageNoteCaption(block.text) !== null) continue;
        textual.push(block.text);
        continue;
      }
      textual.push(raw);
    }
    output = textual.every((t) => typeof t === "string")
      ? (textual as string[]).join("")
      : stringify(textual);
  } else {
    output = stringify(message.content);
  }
  const search = parseToolSearch(name, message.details);
  const presentation = parseToolPresentation(name, message.details, "result");
  return {
    callId,
    name,
    output,
    isError: message.isError === true || !!search?.error,
    pruned: message.prunedAt !== undefined && message.prunedAt !== null,
    ...(message.outputTruncated === true ? { outputTruncated: true } : {}),
    ...(typeof message.outputBytes === "number" && Number.isFinite(message.outputBytes) ? { outputBytes: message.outputBytes } : {}),
    images: parseToolImages(name, message.content, message.details),
    shell: parseShellOutcome(name, message.details, output, message.isError === true),
    ...endings(message.details),
    ...(search ? { search } : {}),
    ...(presentation ? { presentation } : {}),
    at,
    edits: recordedEdits(typeof message.toolName === "string" ? message.toolName : "", message.details, message.isError === true),
    todo: parseTodoPhases(typeof message.toolName === "string" ? message.toolName : "", message.details),
    ...withAgents(parseAgentStatuses(typeof message.toolName === "string" ? message.toolName : "", message.details)),
  };
}

/** Only the fields there are, so a result without them keeps its exact shape. */
export function endings(details: unknown): { commands?: UiCommandEnd[]; job?: string } {
  const commands = parseCommandEnds(details), job = parseJob(details);
  return { ...(commands ? { commands } : {}), ...(job ? { job } : {}) };
}

/**
 * omp's `job_result` entry: how a command ended that went on in the background,
 * with its output. The call's first result only says that it went there.
 */
function lateResult(entry: OmpEntry): UiToolResult | null {
  const { toolCallId, toolName, result } = isJsonObject(entry.data) ? entry.data : {};
  if (!isJsonObject(result)) return null;
  const details = isJsonObject(result.details) ? result.details : {};
  const failed = isJsonObject(details.async) ? details.async.state !== "completed" : typeof details.exitCode === "number" && details.exitCode !== 0;
  const parsed = toolResultFromEntry({ ...result, role: "toolResult", toolCallId, toolName, isError: failed } as OmpMessage, dateFromValue(entry.timestamp)?.getTime());
  return parsed && { ...parsed, late: true };
}

const HARNESS_NOTE = /^\s*\[harness\] (?:turn \d+ \||transcript\.json )/;

/**
 * `bashExecution` / `pythonExecution` rows (a `!cmd` or `$code` run from the
 * desktop prompt) carry `command`/`code`, `output`, `exitCode`, `cancelled` and
 * `truncated`, and NO `content` (session/messages.ts BashExecutionMessage), so
 * reading `content` made every one render blank. Shown as one preformatted
 * block, the way the terminal prints it.
 */
function executionParts(message: JsonObject, role: string): UiPart[] {
  const python = role === "pythonExecution";
  const raw = python ? message.code : message.command;
  const source = typeof raw === "string" ? raw : "";
  const output = typeof message.output === "string" ? message.output.replace(/\s+$/, "") : "";
  const lines: string[] = [];
  if (source) lines.push(python ? source : `$ ${source}`);
  if (output) lines.push(output);
  const notes: string[] = [];
  if (message.excludeFromContext === true) notes.push("deliberately excluded from model context");
  if (message.cancelled === true) notes.push("cancelled");
  else if (typeof message.exitCode === "number" && message.exitCode !== 0) notes.push(`exit ${message.exitCode}`);
  if (message.truncated === true) notes.push("output truncated");
  if (notes.length) lines.push(`[${notes.join(", ")}]`);
  if (lines.length === 0) return [];
  const body = lines.join("\n");
  // A fence longer than any backtick run inside, so output cannot close it early.
  const longest = Math.max(0, ...Array.from(body.matchAll(/`+/g), (run) => run[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [{ kind: "text", text: `${fence}${python ? "python" : "sh"}\n${body}\n${fence}` }];
}

/**
 * A `fileMention` row records what `@file` did with each mention. A skipped file
 * (too large, binary) was never sent to the model, which the user cannot tell
 * from the prompt alone.
 */
function fileMentionParts(message: JsonObject): UiPart[] {
  if (!Array.isArray(message.files)) return [];
  const lines = message.files.filter(isJsonObject).filter((file) => typeof file.path === "string").map((file) => {
    const path = JSON.stringify(file.path);
    const size = typeof file.byteSize === "number" ? ` (${file.byteSize.toLocaleString("en-US")} bytes)` : "";
    if (typeof file.skippedReason === "string" && file.skippedReason) {
      const reason = file.skippedReason === "tooLarge" ? "file too large" : file.skippedReason === "binary" ? "binary file" : file.skippedReason;
      return `Skipped ${path}: ${reason}${size}. Contents were not automatically included.`;
    }
    return `Read ${path}${file.image === true ? " (image)" : typeof file.lineCount === "number" ? ` (${file.lineCount} lines)` : ""}.`;
  });
  // Escape markdown: a file name such as `a_b_c` must not turn into emphasis.
  return lines.length ? [{ kind: "text", text: lines.join("\n\n").replace(/([\\`*_<>])/g, "\\$1") }] : [];
}

/**
 * What a job of Director's found, put into its conversation by the daemon. It
 * belongs to no turn: it comes hours after the one above it, which was then said
 * to have worked for as long.
 */
export const JOB_REPORT = "pulse-job-report";

/**
 * These OMP messages request activity markers, never conversation bodies.
 * `local-image-labels` is the desktop TUI's display:true list of pasted
 * images as file:// links into the laptop's blob store; the phone cannot open
 * them, so it rendered a bubble of "[Image #1] [blocked]" after image turns.
 */
export function isActivityOnlyCustomMessageType(customType: unknown): boolean {
  return customType === "irc:incoming" || customType === "async-result" || customType === "launch-completion"
    || customType === "local-image-labels";
}

/**
 * Extension conversation messages contain text/image content, not model
 * reasoning or executable tool calls. Their display flag is opt-in; custom
 * session bookkeeping without it must never become a transcript row.
 */
function customEntryMessage(entry: OmpEntry, message: OmpMessage | undefined): UiMessage | null {
  const persisted = entry.type === "custom_message";
  const source = persisted ? entry : message;
  if (!source) return null;
  // OMP sets display:true on internal deliveries to request activity markers.
  // Treating that flag as chat prose leaked coordination and job instructions.
  if (isActivityOnlyCustomMessageType(source.customType)) return null;
  if (source.display !== true) return null;
  const content = source.content;
  // `async-notify`'s body is an instruction to the model. OMP supplies the
  // human activity separately, so a missing report must not fall back to prose.
  const reports = source.customType === "async-notify" ? backgroundReports(source.details) : undefined;
  const parts: UiPart[] = reports
    ? reports.length ? [{ kind: "async-notify", reports }] : []
    : partsFromContent(Array.isArray(content)
      ? content.filter((part) => isJsonObject(part) && (part.type === "text" || part.type === "image"))
      : content);
  if (parts.length === 0) return null;
  const timestamp = dateFromValue(source.timestamp);
  // A request made in a voice call is the user's turn, like a typed one.
  const spoken = source.customType === "live-delegation";
  return {
    // Unanchored live rows are transient: controllers request authoritative
    // history rather than merging them by text or an approximate timestamp.
    // Equal content is not proof that two deliberate messages are the same.
    id: message?.id ?? entry.id ?? `live:custom:${JSON.stringify([source.customType, timestamp?.getTime()])}`,
    role: spoken ? "user" : "assistant",
    customType: !spoken && typeof source.customType === "string" ? source.customType : undefined,
    ...(spoken ? { spoken } : {}),
    ...(!spoken && source.details !== undefined ? { customDetails: source.details } : {}),
    text: textFromParts(parts),
    parts,
    createdAt: timestamp,
    sourceEntryId: entry.id,
  };
}

/** What the user typed for this row; null for one that is not the user's. A skill's row holds the skill, and notes how it was asked for. */
export function typedText({ role, text, customType, customDetails }: UiMessage): string | null {
  if (customType !== "skill-prompt") return role === "user" ? text : null;
  const { prompt, name, args } = isJsonObject(customDetails) ? customDetails : {};
  return typeof prompt === "string" ? prompt : [`/skill:${String(name)}`, args].filter(Boolean).join(" ");
}

/** Normalize a live custom/hook end without touching the assistant stream. */
export function customMessageToTranscript(message: OmpMessage): Transcript | null {
  if (message.role !== "custom" && message.role !== "hookMessage") return null;
  return entriesToTranscript([{ type: "message", id: message.id, message }]);
}

/**
 * omp keeps a reply its provider refused out of the conversation, and records
 * that it was refused. The record stands where the reply did, as how it went:
 * without it the reply stayed on screen below everything newer.
 */
function refusedReply({ type, customType, data }: OmpEntry): OmpMessage | undefined {
  if (type !== "custom" || customType !== "provider_refusal" || !isJsonObject(data)) return undefined;
  const { content: _partial, usage: _usage, ...reply } = data;
  return { ...reply, role: "assistant", content: [], stopReason: "error", errorMessage: typeof data.errorMessage === "string" && data.errorMessage || "Refusal" };
}

export function entryToUiMessage(entry: OmpEntry, index: number): UiMessage | null {
  const message = entry.message ?? refusedReply(entry);
  if (entry.type === "custom_message" || message?.role === "custom" || message?.role === "hookMessage") {
    return customEntryMessage(entry, message);
  }
  if (!message) return null;

  const role = message.role;
  // `bashExecution` and `pythonExecution` are real turns omp persists
  // (session/messages.ts:923,940) — background job output and broker-injected
  // async results land with these roles. They were dropped wholesale, so the
  // transcript on the phone simply skipped them. Render them as assistant
  // turns, which is how the terminal shows them.
  const isExecution = role === "bashExecution" || role === "pythonExecution";
  const isFileMention = role === "fileMention";
  if (role !== "user" && role !== "assistant" && !isExecution && !isFileMention) return null;

  const rawText = message ? rawAssistantText(message) : null;
  const displayBoundaries: number[] = [];
  const parts = isFileMention ? fileMentionParts(message) : isExecution ? executionParts(message, role) : partsFromContent(message.content, displayBoundaries);
  // Preserve per-turn usage / cost and contextSnapshot when present on the wire.
  // The daemon forwards these verbatim from the transcript (see delta.rs envelope).
  let usage: UiMessage["usage"];
  const rawUsage = (message as JsonObject | undefined)?.usage;
  if (isJsonObject(rawUsage)) {
    const costRaw = (rawUsage as JsonObject).cost;
    const cost = isJsonObject(costRaw)
      ? {
        input: typeof costRaw.input === "number" && Number.isFinite(costRaw.input) ? costRaw.input : undefined,
        output: typeof costRaw.output === "number" && Number.isFinite(costRaw.output) ? costRaw.output : undefined,
        cacheRead: typeof costRaw.cacheRead === "number" && Number.isFinite(costRaw.cacheRead) ? costRaw.cacheRead : undefined,
        cacheWrite: typeof costRaw.cacheWrite === "number" && Number.isFinite(costRaw.cacheWrite) ? costRaw.cacheWrite : undefined,
        total: typeof costRaw.total === "number" && Number.isFinite(costRaw.total) ? costRaw.total : undefined,
      }
      : undefined;
    const hasCost = cost && Object.values(cost).some((v) => typeof v === "number");
    const u: NonNullable<UiMessage["usage"]> = {};
    if (typeof rawUsage.input === "number" && Number.isFinite(rawUsage.input)) u.input = rawUsage.input;
    if (typeof rawUsage.output === "number" && Number.isFinite(rawUsage.output)) u.output = rawUsage.output;
    if (typeof rawUsage.cacheRead === "number" && Number.isFinite(rawUsage.cacheRead)) u.cacheRead = rawUsage.cacheRead;
    if (typeof rawUsage.cacheWrite === "number" && Number.isFinite(rawUsage.cacheWrite)) u.cacheWrite = rawUsage.cacheWrite;
    if (typeof rawUsage.totalTokens === "number" && Number.isFinite(rawUsage.totalTokens)) u.totalTokens = rawUsage.totalTokens;
    if (typeof rawUsage.total === "number" && Number.isFinite(rawUsage.total)) u.total = rawUsage.total;
    if (hasCost) u.cost = cost;
    if (Object.keys(u).length) usage = u;
  }
  let contextSnapshot: UiMessage["contextSnapshot"];
  const rawCtx = (message as JsonObject | undefined)?.contextSnapshot;
  if (isJsonObject(rawCtx)) {
    const c: NonNullable<UiMessage["contextSnapshot"]> = {};
    if (typeof rawCtx.promptTokens === "number" && Number.isFinite(rawCtx.promptTokens)) c.promptTokens = rawCtx.promptTokens;
    if (typeof rawCtx.nonMessageTokens === "number" && Number.isFinite(rawCtx.nonMessageTokens)) c.nonMessageTokens = rawCtx.nonMessageTokens;
    if (typeof rawCtx.compactionEpoch === "number" && Number.isFinite(rawCtx.compactionEpoch)) c.compactionEpoch = rawCtx.compactionEpoch;
    if (Object.keys(c).length) contextSnapshot = c;
  }
  const rawRetry = (message as JsonObject | undefined)?.retryRecovery;
  const retryStatus = isJsonObject(rawRetry) ? rawRetry.status : undefined;
  const retryAttempt = isJsonObject(rawRetry) ? rawRetry.attempt : undefined;
  const retry = retryStatus === "superseded" || retryStatus === "recovered"
    ? { status: retryStatus as "superseded" | "recovered", attempt: typeof retryAttempt === "number" && Number.isFinite(retryAttempt) ? retryAttempt : 1 }
    : undefined;
  const rawDuration = (message as JsonObject | undefined)?.duration;
  // Entry timestamps record persistence, not response start.
  const startedAt = dateFromValue(message?.timestamp);
  const text = textFromParts(parts);
  // Several messages can reach omp at once.
  const startKey = role === "assistant" ? replyStart(message as JsonObject)
    : role === "user" && typeof message.timestamp === "number" ? `said:${message.timestamp}:${text.length}:${text.slice(0, 40)}` : undefined;
  const responseKey = role !== "assistant" ? undefined
    : typeof message?.responseId === "string" && message.responseId ? `response:${message.responseId}` : startKey;
  const createdAt = dateFromValue(entry.timestamp ?? message?.timestamp);
  const completedAt = dateFromValue(entry.completedAt ?? message?.completedAt);
  const durationMs = role === "assistant" && typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
    ? rawDuration
    : undefined;
  const startedAtMs = role === "user" ? startedAt?.getTime() : role !== "assistant" ? undefined
    : startedAt ? startedAt.getTime()
      : durationMs !== undefined && (completedAt ?? createdAt)
        ? Math.round((completedAt ?? createdAt)!.getTime() - durationMs)
        : undefined;
  const rawError =
    typeof message?.errorMessage === "string" && message.errorMessage.trim()
      ? message.errorMessage
      : typeof message?.error === "string" && message.error.trim()
        ? message.error
        : isJsonObject(message?.error) && typeof message.error.message === "string" && message.error.message.trim()
          ? message.error.message
          : typeof message?.errorMessage === "string"
            ? message.errorMessage
            : undefined;
  const uiMessage: UiMessage = {
    id: messageId(entry, message ?? {}, index),
    // Execution turns render on the assistant side; UiRole has no separate kind
    // and inventing one would touch every renderer for no visible gain.
    role: isExecution || isFileMention ? "assistant" : role,
    ...(isExecution ? { execution: true as const } : {}),
    text,
    parts,
    createdAt,
    ...(startedAtMs !== undefined ? { startedAt: startedAtMs } : {}),
    completedAt,
    sourceEntryId: entry.id,
    model: typeof message?.model === "string" ? message.model : undefined,
    errorMessage: rawError,
    stopReason: typeof message?.stopReason === "string" ? message.stopReason : undefined,
    responseKey,
    ...(startKey ? { startKey } : {}),
    ...(usage ? { usage } : {}),
    ...(durationMs !== undefined ? { duration: durationMs } : {}),
    ...(contextSnapshot ? { contextSnapshot } : {}),
    ...(retry && role === "assistant" ? { retry } : {}),
    ...(entry.message ? {} : { refused: true }),
  };
  return rawText === null ? uiMessage : withRawAssistantText(uiMessage, rawText, displayBoundaries);
}

/**
 * One assistant message with the freshest state of each of its calls. A saved
 * copy (no output, no start time) inherits what the live stream saw; a live
 * update keeps its own new output. Taking the older side unconditionally
 * discarded every `tool_execution_update` for a call already in the transcript,
 * so a tool that started before the phone connected showed "Running · 0:00" and
 * no output for its whole run.
 *
 * `incoming` names the calls. One only `previous` has was not made by this
 * reply: adding it is how a call of one reply came to be shown under the next.
 */
export function mergeToolParts(incoming: UiMessage, previous: UiMessage | null): UiMessage {
  if (!previous) return incoming;
  const live = previous.parts.filter((part): part is Extract<UiPart, { kind: "tool" }> => part.kind === "tool");
  if (!live.length) return incoming;
  const parts = incoming.parts.map((part) => {
    if (part.kind !== "tool") return part;
    const older = live.find((item) => item.callId === part.callId);
    // A page read again can end before the line that says how a background command ended.
    if (older && part.job && !older.job && older.state !== "running") return older;
    if (!older || part.state !== "running") return part;
    const state = older.state;
    const output = part.output ?? older.output;
    const endedAt = part.endedAt ?? older.endedAt;
    const edits = part.edits ?? older.edits;
    const agents = part.agents ?? older.agents;
    const images = part.images ?? older.images;
    const todo = part.todo ?? older.todo;
    const shell = part.shell ?? older.shell;
    const search = part.search ?? older.search;
    const presentation = part.presentation ?? older.presentation;
    const commands = part.commands ?? older.commands;
    // Either side may have first seen the call late; the earlier sighting
    // is the closer one to the real start.
    const startedAt = part.startedAt !== undefined && older.startedAt !== undefined
      ? Math.min(part.startedAt, older.startedAt)
      : part.startedAt ?? older.startedAt;
    if (state === part.state && output === part.output && startedAt === part.startedAt && endedAt === part.endedAt && edits === part.edits && agents === part.agents && images === part.images && todo === part.todo && shell === part.shell && search === part.search && presentation === part.presentation && commands === part.commands) return part;
    return { ...part, state, output, startedAt, endedAt, edits, images, todo, shell, ...(commands ? { commands } : {}), ...(older.job ? { job: older.job } : {}), ...(search ? { search } : {}), ...(presentation ? { presentation } : {}), ...withAgents(agents) };
  });
  return parts.every((part, index) => part === incoming.parts[index]) ? incoming : { ...incoming, parts };
}

/**
 * Epoch ms when an assistant message's work actually started (`startedAt`, or
 * `completedAt/createdAt - duration` when recorded). Undefined when only a
 * persistence timestamp exists, so callers can keep synthetic/legacy fallbacks.
 */
export function messageStartMs(message: UiMessage): number | undefined {
  if (message.startedAt !== undefined && Number.isFinite(message.startedAt)) return message.startedAt;
  if (message.duration !== undefined && Number.isFinite(message.duration) && message.duration > 0) {
    const end = (message.completedAt ?? message.createdAt)?.getTime();
    if (end !== undefined && Number.isFinite(end)) return Math.round(end - message.duration);
  }
  return undefined;
}

/**
 * Apply tool results (and optional `tool_execution_start` stamps from JSONL)
 * to already-rendered messages. Identity is preserved for every message that
 * does not change, so memoised rows do not re-render.
 */
export function applyToolResults(
  messages: readonly UiMessage[],
  results: readonly UiToolResult[],
  starts?: ReadonlyMap<string, number>,
): { messages: UiMessage[]; unmatched: UiToolResult[] } {
  const hasStarts = !!starts && starts.size > 0;
  if (results.length === 0 && !hasStarts) return { messages: messages as UiMessage[], unmatched: [] };

  const byCallId = new Map<string, UiToolResult>();
  for (const result of results) byCallId.set(result.callId, result);

  let next: UiMessage[] | undefined;
  const matched = new Set<string>();
  messages.forEach((message, index) => {
    let parts: UiPart[] | undefined;
    for (let i = 0; i < message.parts.length; i++) {
      const part = message.parts[i];
      if (part.kind !== "tool") continue;
      const result = byCallId.get(part.callId);
      const startAt = part.startedAt === undefined && hasStarts ? starts!.get(part.callId) : undefined;
      if (!result && startAt === undefined) continue;
      parts ??= message.parts.slice();
      if (result) {
        const { job: _job, late: _late, commands: _commands, outputTruncated: _truncated, outputBytes: _bytes, ...call } = part;
        parts[i] = {
          ...call,
          state: result.isError ? "error" : "ok",
          output: result.output,
          pruned: result.pruned,
          ...(result.outputTruncated ? { outputTruncated: true } : {}),
          ...(result.outputBytes !== undefined ? { outputBytes: result.outputBytes } : {}),
          images: result.images,
          shell: result.shell,
          ...(result.commands ? { commands: result.commands } : {}),
          ...(result.job ? { job: result.job } : {}),
          ...(result.late ? { late: result.late } : {}),
          ...(result.search ? { search: result.search } : {}),
          ...(result.presentation ? { presentation: result.presentation } : {}),
          ...(startAt !== undefined ? { startedAt: startAt } : {}),
          endedAt: result.late ? result.at : part.endedAt ?? result.at,
          edits: result.edits ?? part.edits,
          todo: result.todo ?? part.todo,
          ...withAgents(result.agents ?? part.agents),
        };
        matched.add(result.callId);
      } else if (startAt !== undefined) {
        parts[i] = { ...part, startedAt: startAt };
      }
    }
    if (!parts) return;
    next ??= messages.slice();
    next[index] = { ...message, parts };
  });

  return {
    messages: next ?? (messages as UiMessage[]),
    unmatched: results.filter((result) => !matched.has(result.callId)),
  };
}

/** The result a finished call shows, as `applyToolResults` takes it. Null while the call runs. */
export function resultOf(part: Extract<UiPart, { kind: "tool" }>): UiToolResult | null {
  const { callId, name, state, output = "", pruned = false, outputTruncated, outputBytes, images, shell, commands, job, late, search, presentation, endedAt: at, edits, todo, agents } = part;
  return state === "running" ? null
    : { callId, name, output, isError: state === "error", pruned, outputTruncated, outputBytes, images, shell, commands, job, late, search, presentation, at, edits, todo, agents };
}

/**
 * Fold a page of entries into renderable turns. Tool results and
 * `tool_execution_start` timestamps are stitched onto their calls inside the
 * batch; anything whose call lives in another page is returned so the store
 * can apply it to what it already holds.
 */
export function entriesToTranscript(entries: readonly OmpEntry[]): Transcript {
  const known = new Set<string>();
  const messages: UiMessage[] = [];
  const drawn: number[] = [];
  const results: UiToolResult[] = [];
  const toolStarts = new Map<string, number>();
  const settledAgents: UiAgentStatus[] = [];

  entries.forEach((entry, index) => {
    if (entry.type === "custom" && entry.customType === "tool_execution_start") {
      const data = isJsonObject(entry.data) ? entry.data : undefined;
      const callId = typeof data?.toolCallId === "string" ? data.toolCallId : undefined;
      const at = dateFromValue(data?.startedAt ?? entry.timestamp)?.getTime();
      if (callId && at !== undefined) {
        const prev = toolStarts.get(callId);
        if (prev === undefined || at < prev) toolStarts.set(callId, at);
      }
      return;
    }
    if (entry.type === "custom" && entry.customType === "job_result") {
      const result = lateResult(entry);
      if (result) results.push(result);
      return;
    }
    const message = entry.message;
    const custom = entry.type === "custom_message" ? entry
      : message?.role === "custom" || message?.role === "hookMessage" ? message : null;
    if (custom?.customType === "async-result") {
      settledAgents.push(...asyncResultStatuses(custom));
    }
    if (message?.role === "toolResult") {
      const result = toolResultFromEntry(message, dateFromValue(entry.timestamp ?? message.timestamp)?.getTime());
      if (result) results.push(result);
      return;
    }
    const ui = entryToUiMessage(entry, index);
    if (!ui || known.has(ui.id)) return;
    known.add(ui.id);
    drawn[index] = messages.length;
    messages.push(ui);
  });

  const applied = applyToolResults(messages, results, toolStarts);
  return {
    messages: applied.messages,
    rows: entries.map((_, index) => drawn[index] === undefined ? null : applied.messages[drawn[index]]!),
    orphanResults: applied.unmatched,
    settledAgents,
  };
}

export function entriesToUiMessages(entries: readonly OmpEntry[]): UiMessage[] {
  return entriesToTranscript(entries).messages;
}


export function createUserMessage(text: string, commandId: string, createdAt: number, imageCount = 0): UiMessage {
  return {
    id: `local:${commandId}`,
    ...(Number.isSafeInteger(imageCount) && imageCount > 0 ? { localAttachmentCount: imageCount } : {}),
    role: "user",
    text,
    parts: [{ kind: "text", text }],
    createdAt: new Date(createdAt),
  };
}
