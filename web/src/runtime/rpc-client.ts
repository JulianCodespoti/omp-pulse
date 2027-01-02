import type { CallStatusReply } from "./voice-call";
import type { Plan } from "../domain/plan-limits";
import {
  parsePluginInfo,
  parsePluginSourceReading,
  type PluginActionResult,
  type PluginInfo,
  type PluginOptionValues,
  type PluginSourceReading,
} from "../domain/plugins";
import { ReceiptValidationError, RECEIPT_BINDING_CAPABILITY, promptPath, validatePromptResponse, validateBoundReceiptResponse, validateCommandReceipt, retainedReceiptBinding } from "./command-receipt";
import { parseAskContent, type AskContent } from "./extension-dialogs";
import { acknowledgeNativeSave, usesNativeOutbox } from "./native-outbox";
import { newChatName, type NewChatStart } from "./new-chat-name";
import { deliveryFailed } from "./receipt-outcome";
import { CATALOGUE_READ_TIMEOUT_MS, fetchWithDeadline, readJsonResponse, readRequestSignal } from "./request";
import { startVisibleInterval } from "./visible-interval";
import { parsePlanModeReply, type PlanModeState } from "./plan-state";
import type { ChangedFile, FileInfo } from "../domain/made-files";
import type { InboxAckState } from "../domain/notification-inbox";
import { isJsonObject, type OmpEntry } from "../domain/protocol";
import { isModelSpeed, readModelSpeedChoices } from "./api-types";
/**
 * Typed daemon API client — dependency-free, framework-free.
 *
 * Every route/method/body is copied from `src/server/http.rs` router and handlers.
 * See comments quoting the exact `json!` / `.route()` line.
 */

import type {
  AvailableCommand,
  BranchMessage,
  BrowseResult,
  CommandReceipt,
  FileContent,
  FileEntry,
  FileWriteRequest,
  ModelInfo,
  ModelSpeed,
  ModelSpeedChange,
  ModelSpeedState,
  PreviewServer,
  PromptRequest,
  PromptResponse,
  ReceiptResponse,
  ReceiptIntent,
  ReceiptsResponse,
  VersionResponse,
  SearchHit,
  SearchResponse,
  MessageSearch,
  SessionState,
  WorkspaceChanges,
  WorkspaceChangesSummary,
} from "./api-types";
import { readPairingToken } from "../platform/browser-storage";
import type { PromptDelivery } from "../domain/send-mode";
import type { OmpSessionSummary } from "../domain/protocol";
import {
  UndispatchedError,
  enqueue,
  flush,
  getImages,
  getQueued,
  offlineQueueNamespaceForCredential,
  applyReceipt,
  assertDispatchCurrent,
  assertNoPendingEdit,
  captureQueueScope,
  type BeforeSave,
  type QueuedPrompt,
} from "./offline-queue";

// The daemon protocol this client speaks. It comes from the repository-root
// protocol-version.json via the web/vite.config.ts define, so there is no
// literal here to drift out of step with the daemon, Gradle or the deploy
// manifest. `server-version.ts` reads the same define.
const CLIENT_PROTOCOL_VERSION: number = import.meta.env.VITE_PROTOCOL_VERSION;

const LAPTOP_OPEN_POLL_MS = 2_000;
// The daemon waits up to two hours for idle; allow time to start the terminal.
const LAPTOP_OPEN_WATCH_MS = 121 * 60_000;

export interface PromptConfig {
  magicKeywords: Array<{ id: string; word: string; hue: [number, number] }>;
}

export interface ModelMentionChoice {
  selector: string;
  name: string;
  provider: string;
}

/** omp 19.1 `get_model_picker`, with display metadata kept separate from the model identity. */
export type ModelPickerRow = {
  model: ModelInfo;
  role?: string;
  roles?: readonly { role: string; label: string; auto?: boolean }[];
  levels?: readonly string[];
  thinkingLevel?: string;
  overContext: boolean;
  current: boolean;
};

export type NativeModelPicker = {
  rows: readonly ModelPickerRow[];
  recent: number;
  total: number;
};

export type RunControls = { resume: boolean; deliverQueue: boolean };

export type CacheWarmingMode = "off" | "streaming" | "idle";
export type CostCaps = { warnCost: number | null; maxCost: number | null };
export type ConversationControls = {
  cost?: CostCaps & { spent: number };
  advisor?: { enabled: boolean; status: string };
  prewalk?: { target: string } | null;
  cacheWarming?: CacheWarmingMode;
};
/** What an attached owner's `get_state` answer says it can do; null when it is no owner's or does not say. */
export function parseRunControls(state: unknown, owner: "child" | "bridge"): RunControls | null {
  if (!isJsonObject(state) || state.source === "file") return null;
  if (owner === "bridge") {
    const controls = state.runControls;
    if (!isJsonObject(controls)) return null;
    return { resume: controls.resume === true, deliverQueue: controls.deliverQueue === true };
  }
  // Native get_state has no capability object. thinkingLevels arrived in
  // the same 19.1 wire revision as resume and abort_and_deliver_queue.
  if (!reportedThinkingLevels(state)) return null;
  return { resume: typeof state.messageCount === "number" && state.messageCount > 0, deliverQueue: true };
}

export type PrewalkChange = { enabled: false } | { enabled: true; target?: string };
export type CompactionControls = {
  desktop: boolean;
  styles: boolean;
  shake: boolean;
  imageInput: boolean | null;
  enabled: boolean | null;
  busy: boolean;
};
type CompactionCompletion =
  | { status: "done" | "unconfirmed" }
  | { status: "refused" | "failed"; detail: string };

function cacheWarmingMode(value: unknown): CacheWarmingMode | undefined {
  return value === "off" || value === "streaming" || value === "idle" ? value : undefined;
}

function costThreshold(value: unknown): value is number | null {
  return value === null || typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseConversationControls(value: unknown): ConversationControls {
  if (!isJsonObject(value)) throw new Error("The agent did not report its chat settings.");
  const { cost, advisor, prewalk, cacheWarming } = value;
  const controls: ConversationControls = {};
  if (cost !== undefined) {
    if (!isJsonObject(cost)) throw new Error("The agent did not report spending limits.");
    const { spent, warnCost, maxCost } = cost;
    if (typeof spent !== "number" || !Number.isFinite(spent) || spent < 0 ||
      !costThreshold(warnCost) || !costThreshold(maxCost)) {
      throw new Error("The agent did not report spending limits.");
    }
    controls.cost = { spent, warnCost, maxCost };
  }
  if (advisor !== undefined) {
    if (!isJsonObject(advisor) || typeof advisor.enabled !== "boolean" || typeof advisor.status !== "string") {
      throw new Error("The agent did not report advisor status.");
    }
    controls.advisor = { enabled: advisor.enabled, status: advisor.status };
  }
  if (prewalk === null) controls.prewalk = null;
  else if (prewalk !== undefined) {
    if (!isJsonObject(prewalk) || typeof prewalk.target !== "string") {
      throw new Error("The agent did not report prewalk status.");
    }
    controls.prewalk = { target: prewalk.target };
  }
  if (cacheWarming !== undefined) {
    const mode = cacheWarmingMode(cacheWarming);
    if (!mode) throw new Error("The agent did not report a cache warming mode.");
    controls.cacheWarming = mode;
  }
  return controls;
}

function parseCompactionCompletion(value: unknown): CompactionCompletion | undefined {
  if (!isJsonObject(value)) return undefined;
  const { status, detail } = value;
  if (status === "done" || status === "unconfirmed") return { status };
  if ((status === "refused" || status === "failed") && typeof detail === "string") return { status, detail };
  return undefined;
}

export function parseCompactionControls(state: unknown): CompactionControls {
  if (!isJsonObject(state) || state.source === "file") throw new Error("Compaction isn’t available for this chat.");
  const desktop = state.isDesktop === true || state.settingsReadOnly === true;
  const model = state.model;
  const input = isJsonObject(model) ? model.input : undefined;
  return {
    desktop,
    styles: !desktop || state.compactionStyles === true,
    shake: !desktop || state.shakeSupported === true,
    imageInput: Array.isArray(input) ? input.includes("image") : null,
    enabled: typeof state.autoCompactionEnabled === "boolean" ? state.autoCompactionEnabled : null,
    busy: state.isCompacting === true || state.isStreaming === true,
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

/** The owner's selectors include Auto, unlike the Pi-compatible `get_available_thinking_levels`. */
export function reportedThinkingLevels(state: unknown): readonly string[] | undefined {
  if (!isJsonObject(state) || state.source === "file") return undefined;
  return isStringArray(state.thinkingLevels) ? state.thinkingLevels : undefined;
}

function parseModelSpeed(value: unknown): ModelSpeedState | undefined {
  if (!isJsonObject(value)) return;
  const { provider, modelId, configured, active, globalSlow } = value;
  const choices = readModelSpeedChoices(value.choices);
  if (typeof provider !== "string" || typeof modelId !== "string" ||
    !choices ||
    (configured !== null && !isModelSpeed(configured)) ||
    (active !== null && (!isModelSpeed(active) || active !== configured || !choices.includes(active))) ||
    (globalSlow !== undefined && typeof globalSlow !== "boolean")) return;
  return { provider, modelId, choices, configured, active, globalSlow };
}

export function reportedModelSpeed(state: SessionState | undefined): ModelSpeedState | undefined {
  return state?.source === "file" ? undefined : parseModelSpeed(state?.modelSpeed);
}

function parseModelPickerRow(row: unknown): ModelPickerRow {
  if (!isJsonObject(row) || typeof row.provider !== "string" ||
    typeof row.id !== "string" || typeof row.name !== "string") {
    throw new Error("The agent returned an invalid model picker row.");
  }
  const { role, thinking: levels, thinkingLevel, roles } = row;
  if ((role !== undefined && typeof role !== "string") ||
    (levels !== undefined && !isStringArray(levels)) ||
    (thinkingLevel !== undefined && typeof thinkingLevel !== "string") ||
    (roles !== undefined && !Array.isArray(roles))) {
    throw new Error("The agent returned invalid model picker controls.");
  }
  return {
    model: { provider: row.provider, id: row.id, name: row.name },
    role,
    roles: roles?.map((role: unknown) => {
      if (!isJsonObject(role) || typeof role.role !== "string" || typeof role.label !== "string") {
        throw new Error("The agent returned an invalid model role.");
      }
      return { role: role.role, label: role.label, auto: role.auto === true };
    }),
    levels,
    thinkingLevel,
    overContext: row.overContext === true,
    current: row.current === true,
  };
}

export interface TreeGotoOptions {
  summarize: boolean;
  customInstructions?: string;
}

export interface TreeGotoResult {
  cancelled: boolean;
  aborted: boolean;
  askReanswerCommitted: boolean;
  editorText?: string;
  error?: string;
}

// ─── Errors ─────────────────────────────────────────────────────────────

export class AuthError extends Error {
  override name = "AuthError";
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export class ForbiddenError extends Error {
  override name = "ForbiddenError";
  status = 403;

  constructor(
    message = "This device is not allowed to perform that operation",
  ) {
    super(message);
  }
}
export class ReceiptProtocolError extends Error {
  override name = "ReceiptProtocolError";
  readonly protocolVersion: number | null;
  readonly minClientProtocolVersion: number | null;

  constructor(
    protocolVersion: number | null,
    minClientProtocolVersion: number | null,
  ) {
    super("Daemon does not support command receipts safely");
    this.protocolVersion = protocolVersion;
    this.minClientProtocolVersion = minClientProtocolVersion;
  }
}

export class OwnershipError extends Error {
  override name = "OwnershipError";
  code = "session_owned_by_terminal" as const;

  constructor(message = "session_owned_by_terminal") {
    super(message);
  }
}

/** A refused conditional file save; callers must retain the unsaved draft. */
export class FileConflictError extends Error {
  override name = "FileConflictError";
  readonly code = "file_conflict";

  constructor() {
    super("This file changed on disk. Your draft is kept. Copy it before discarding it to load the latest version.");
  }
}

export function isOwnershipError(error: unknown): boolean {
  if (error instanceof OwnershipError) return true;
  if (error !== null && typeof error === "object" && "code" in error) {
    const code = (error as Record<string, unknown>).code;
    if (code === "session_owned_by_terminal") return true;
  }
  if (error !== null && typeof error === "object" && "message" in error) {
    const msg = (error as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.includes("session_owned_by_terminal"))
      return true;
  }
  return false;
}
function makeCommandId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

// Also exported under the exact name the contract lists.
// Re-exported types for importers that mirror the contract's flat surface.
export type {
  BrowseResult,
  FileContent,
  FileEntry,
  ModelInfo,
  SearchHit,
  MessageSearch,
  SessionState,
};

/** A one-shot read-lease snapshot; connectionId is opaque and never a path. */
export type DesktopAgentRosterPage = {
  ok: true;
  agents: unknown[];
  connectionId: string;
};

/** GET /api/agents/transcript: passive, current-host, exact-registry read. */
export type DesktopAgentTranscriptPage = {
  ok: true;
  connectionId: string;
  agentId: string;
  fromByte: number;
  nextByte: number;
  text: string;
  reset: boolean;
  /** Given with a first page that starts past the top of the file: the agent's model and thinking level from up there. */
  settings?: string;
};

export type DesktopAgentFollowUpTarget = {
  agentId: string;
  expectedCreatedAt: number;
  expectedConnectionId: string;
  daemonInstanceId: string;
  bindingEpoch: number;
};

export type DesktopAgentFollowUpAvailability = { available: boolean; reason?: string };

export type ProviderInfo = { id: string; label: string; signedIn: boolean; paused?: boolean };
/** The live `omp login`: `provider` names whose sign-in a reloaded page found. */
export type ProviderLoginState = { provider?: string; running: boolean; exitCode: number | null; output: string };

/** The `/api/changes` fields both modes share, with absent fields normalised. */
function changesEnvelope(data: Partial<WorkspaceChangesSummary>): Omit<WorkspaceChangesSummary, "files"> {
  const totals = data.totals;
  return {
    cwd: data.cwd ?? "",
    repoRoot: data.repoRoot ?? null,
    branch: data.branch ?? null,
    notRepo: Boolean(data.notRepo),
    totals: {
      files: Number(totals?.files ?? 0),
      additions: Number(totals?.additions ?? 0),
      deletions: Number(totals?.deletions ?? 0),
    },
    truncated: Boolean(data.truncated),
  };
}

// ─── DaemonApi ─────────────────────────────────────────────────────────

// Pickers and prefetchers can own different API instances. Share only an
// identical pending catalogue read, never a settled result or a mutation.
const modelReads = new Map<string, { request: Promise<ModelInfo[]>; abort: AbortController; readers: number }>();

export class DaemonApi {
  private token: string;
  private baseUrl: string;
  /** Deduplicates concurrent identical GETs (same URL) — src/server/http.rs sessions/awaiting poll. */
  private inflight = new Map<string, Promise<unknown>>();

  constructor(token: string, baseUrl?: string) {
    this.token = token;
    // Normalised without trailing slash; empty → relative to current origin.
    this.baseUrl = baseUrl ? baseUrl.replace(/\/+$/, "") : "";
  }

  // ── URL helper ─────────────────────────────────────────────────────

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private authHeaders(init: RequestInit): Headers {
    const headers = new Headers(init.headers);
    if (this.token) headers.set("Authorization", `Bearer ${this.token}`);
    if (init.body !== undefined && !headers.has("Content-Type"))
      headers.set("Content-Type", "application/json");
    return headers;
  }

  public async fetchJson<T>(path: string, init: RequestInit = {}, readTimeoutMs?: number): Promise<T> {
    const headers = this.authHeaders(init);
    const res = await fetchWithDeadline(this.url(path), { ...init, headers }, readTimeoutMs);
    return this.readDaemonJson<T>(res, path);
  }

  /**
   * Conditional GET with `If-None-Match`. Returns `{ status: "not-modified" }`
   * on HTTP 304 without parsing any body, or `{ status: "ok", data, etag }` on
   * HTTP 200. Preserves all typed daemon error handling (401, 403, ok:false).
   */
  public async fetchConditionalJson<T>(
    path: string,
    options: { etag?: string; signal?: AbortSignal | null; readTimeoutMs?: number } = {},
  ): Promise<{ status: "not-modified"; etag?: string } | { status: "ok"; data: T; etag?: string }> {
    const initHeaders = new Headers();
    if (options.etag) initHeaders.set("If-None-Match", options.etag);
    const headers = this.authHeaders({ headers: initHeaders });
    const res = await fetchWithDeadline(
      this.url(path),
      { headers, signal: options.signal ?? null },
      options.readTimeoutMs,
    );
    const responseEtag = res.headers?.get?.("ETag") ?? undefined;
    if (res.status === 304) {
      return { status: "not-modified", etag: responseEtag ?? options.etag };
    }
    const data = await this.readDaemonJson<T>(res, path);
    return { status: "ok", data, etag: responseEtag };
  }

  /** The daemon's reply as JSON, with its error conventions turned into typed throws. */
  private async readDaemonJson<T>(res: Response, path: string): Promise<T> {
    // 401 means the credential is invalid or revoked. A 403 is a valid,
    // authenticated read-role device being refused a control operation.
    if (res.status === 401) {
      throw new AuthError("Authentication failed", res.status);
    }

    // Daemon error convention: `{ ok:false, error:string, code?:string }` at
    // HTTP 200 as well as on non-OK HTTP statuses.
    const body = await readJsonResponse(res);
    const detail = () => {
      if (body !== null && typeof body === "object" && "error" in body) {
        const error = (body as Record<string, unknown>).error;
        if (typeof error === "string" && error.trim()) return error;
      }
      return `HTTP ${res.status}`;
    };

    if (!res.ok) {
      const said = body !== null && typeof body === "object" ? body as Record<string, unknown> : {};
      const { code } = said;
      const msg = detail();
      if (code === "session_owned_by_terminal") {
        const err = new OwnershipError(msg);
        (err as unknown as Record<string, unknown>).code = code;
        throw err;
      }
      if (res.status === 403) throw new ForbiddenError(msg);
      // `command`: what on the computer would settle it.
      throw Object.assign(new Error(msg), { status: res.status, code, command: said.command });
    }

    // HTTP 200 — every endpoint, including prompt, must reject an explicit
    // `{ok:false}` instead of treating the transport status as success.
    if (body !== null && typeof body === "object" && "ok" in body) {
      const rec = body as Record<string, unknown>;
      if (rec.ok === false) {
        if (path === "/api/prompt" && ("receipt" in rec || "receiptBinding" in rec))
          throw new ReceiptValidationError();
        const msg = detail();
        if (rec.code === "session_owned_by_terminal") {
          const err = new OwnershipError(msg);
          (err as unknown as Record<string, unknown>).code = rec.code;
          throw err;
        }
        throw Object.assign(new Error(msg), { code: rec.code });
      }
    }

    return body as T;
  }

  private dedupedFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method ?? "GET").toUpperCase();
    if (method !== "GET") return this.fetchJson<T>(path, init);

    const key = `${method} ${path}`;
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;

    const p = this.fetchJson<T>(path, init).finally(() => {
      // Only delete if we are still the owner — a second concurrent caller that
      // raced ahead after the first settled will have re-inserted its own.
      if (this.inflight.get(key) === p) this.inflight.delete(key);
    });
    this.inflight.set(key, p);
    return p;
  }

  // ── Awaiting ─────────────────────────────────────────────────────────
  // GET /api/awaiting  src/server/http.rs:2759 .route("/awaiting", get(awaiting))
  //                handler src/server/http.rs:2378 ok(json!({ "ok": true, "sessions": sessions }))
  async awaiting(): Promise<string[]> {
    const data = await this.dedupedFetch<{ ok: boolean; sessions?: string[] }>(
      "/api/awaiting",
    );
    return Array.isArray(data.sessions) ? data.sessions : [];
  }

  // ── Search ───────────────────────────────────────────────────────────
  // GET /api/search  src/server/http.rs .route("/search", get(search))
  //              handler ok(json!({ "ok": true, "hits": hits, "scannedFiles": n, "truncated": bool }))
  async search(q: string, limit?: number): Promise<SearchHit[]> {
    return (await this.searchMessages(q, limit)).hits;
  }

  /** `search` plus whether the daemon's scan caps left older text unsearched. */
  async searchMessages(q: string, limit?: number, project?: string | null, signal?: AbortSignal): Promise<MessageSearch> {
    const params = new URLSearchParams({ q });
    if (limit !== undefined) params.set("limit", String(limit));
    if (project) params.set("project", project);
    // An abort belongs to this drawer, not to anyone else asking the same question.
    const url = `/api/search?${params}`;
    const data = await (signal ? this.fetchJson<SearchResponse>(url, { signal }) : this.dedupedFetch<SearchResponse>(url));
    return {
      hits: Array.isArray(data.hits) ? data.hits : [],
      truncated: data.truncated === true,
      scannedFiles: typeof data.scannedFiles === "number" ? data.scannedFiles : 0,
    };
  }

  /** Server-side listing search: the best matches across the whole archive, not just loaded rows. */
  async searchSessions(q: string, limit: number, signal?: AbortSignal): Promise<OmpSessionSummary[]> {
    const params = new URLSearchParams({ q, limit: String(limit), live: "false" });
    const data = await this.fetchJson<{ sessions?: unknown }>(`/api/sessions?${params}`, { signal });
    return Array.isArray(data.sessions) ? data.sessions as OmpSessionSummary[] : [];
  }

  /**
   * The full text of the user message whose JSONL line starts at `offset`
   * (a search hit's anchor; `/api/search` cuts lines at 200 characters).
   * A forward history read from that byte returns that line first. Null when
   * the file changed underneath and the anchor no longer starts a user message.
   */
  async readUserMessageAt(sessionPath: string, offset: number, entryId?: string): Promise<string | null> {
    const params = new URLSearchParams({ session: sessionPath, after: String(offset) });
    const data = await this.fetchJson<{ entries?: unknown[] }>(`/api/history?${params}`);
    const entry: unknown = Array.isArray(data.entries) ? data.entries[0] : null;
    if (!entry || typeof entry !== "object" || !("message" in entry)) return null;
    if (entryId && (!("id" in entry) || entry.id !== entryId)) return null;
    const message: unknown = entry.message;
    if (!message || typeof message !== "object" || !("role" in message) || message.role !== "user" || !("content" in message)) return null;
    const content: unknown = message.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return null;
    const text: string[] = [];
    for (const part of content) {
      if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part && typeof part.text === "string") text.push(part.text);
    }
    return text.join("\n") || null;
  }

  // GET /api/tool-output  src/server/http.rs .route("/tool-output", get(tool_output))
  async getToolOutput(
    sessionPath: string,
    callId: string,
    signal?: AbortSignal,
  ): Promise<{ output: string; truncated: boolean; totalBytes: number } | null> {
    const params = new URLSearchParams({ session: sessionPath, callId });
    const data = await this.fetchJson<{ ok?: boolean; output?: unknown; truncated?: unknown; totalBytes?: unknown }>(
      `/api/tool-output?${params}`,
      { signal },
    );
    if (!data?.ok || typeof data.output !== "string") return null;
    return {
      output: data.output,
      truncated: data.truncated === true,
      totalBytes: typeof data.totalBytes === "number" ? data.totalBytes : data.output.length,
    };
  }

  // ── Browse (home directory picker) ─────────────────────────────────
  // GET /api/browse  src/server/http.rs:2769 .route("/browse", get(browse))
  //              handler src/server/http.rs:1057 ok(json!({ "ok": true, "path": ..., "parent": ..., "dirs": dirs }))
  async browse(path?: string): Promise<BrowseResult> {
    const qs = path ? `?path=${encodeURIComponent(path)}` : "";
    const data = await this.dedupedFetch<{
      ok: boolean;
      path?: string;
      parent?: string | null;
      dirs?: { name: string; path: string }[];
    }>(`/api/browse${qs}`);
    return {
      path: data.path ?? path ?? "",
      parent: data.parent ?? null,
      dirs: Array.isArray(data.dirs) ? data.dirs : [],
    };
  }

  // ── New session ──────────────────────────────────────────────────────
  // POST /api/new  src/server/http.rs .route("/new", post(new_session))
  /** @throws when this computer still starts an agent for a new chat before it answers (Pulse before 24 December 2026). */
  async ensureNamedChats(): Promise<void> {
    const { capabilities } = await this.dedupedFetch<VersionResponse>("/api/version");
    if (!capabilities?.includes("named-chats-v1")) throw new Error("Update Pulse on your computer to start a chat from here.");
  }

  /** A name for a new chat; its agent starts with the first message. Asked for through `NewChatName`. */
  async newSession(
    cwd: string,
    options: {
      worktree?: boolean;
      start?: NewChatStart;
      /** A name got before and not used yet: keep it. */
      sessionPath?: string;
      /** Somebody is writing the first message: have an agent ready. */
      ready?: boolean;
    } = {},
    signal?: AbortSignal,
  ): Promise<{ sessionPath: string }> {
    const data = await this.fetchJson<{ ok: boolean; sessionPath?: string }>(
      "/api/new",
      { method: "POST", body: JSON.stringify({ cwd, ...options }), signal },
    );
    if (!data.sessionPath) throw new Error("missing sessionPath");
    return { sessionPath: data.sessionPath };
  }

  // ── Live previews ────────────────────────────────────────────────────
  // src/server/http/preview.rs
  /** The dev servers that run on the computer: first those of the chat at `session`, the newest page before others. */
  async previewServers(session: string, signal?: AbortSignal): Promise<PreviewServer[]> {
    const { servers } = await this.fetchJson<{ servers: PreviewServer[] }>(
      `/api/preview/servers?session=${encodeURIComponent(session)}`,
      { signal },
    );
    return servers;
  }

  /** An address that opens `path` of a dev server, for a minute, on an origin that holds previews only. */
  async openPreview(port: number, path: string): Promise<{ url: string; origin: string }> {
    try {
      return await this.fetchJson("/api/preview/open", { method: "POST", body: JSON.stringify({ port, path }) });
    } catch (error) {
      // A second computer gets this client on a daemon of its own (scripts/deploy/pulse-mirror.py). One from
      // before live previews has no such route, and "Try again" would never have helped.
      if (error instanceof Error && Reflect.get(error, "status") === 405) throw new Error("Update Pulse on your computer to preview its pages.");
      throw error;
    }
  }

  /** The address of an HTML file that the chat at `session` names, as a page that no server has to serve. */
  openFilePreview(session: string, path: string): Promise<{ url: string; name: string }> {
    return this.fetchJson("/api/preview/file", { method: "POST", body: JSON.stringify({ session, path }) });
  }

  // ── Prewarm ──────────────────────────────────────────────────────────
  // POST /api/prewarm  src/server/http.rs:2773 .route("/prewarm", post(prewarm))
  //                handler src/server/http.rs:1366 ok(json!({ "ok": true }))
  async prewarm(sessionPath: string): Promise<void> {
    await this.fetchJson("/api/prewarm", {
      method: "POST",
      body: JSON.stringify({ sessionPath }),
    });
  }
  async ensureReceiptProtocol(): Promise<void> {
    const data = await this.dedupedFetch<VersionResponse>("/api/version");
    const protocolVersion =
      typeof data?.protocolVersion === "number" ? data.protocolVersion : null;
    const minClientProtocolVersion =
      typeof data?.minClientProtocolVersion === "number"
        ? data.minClientProtocolVersion
        : null;
    if (
      protocolVersion === null ||
      minClientProtocolVersion === null ||
      protocolVersion < CLIENT_PROTOCOL_VERSION ||
      minClientProtocolVersion > CLIENT_PROTOCOL_VERSION ||
      !Array.isArray(data.capabilities) ||
      !data.capabilities.every(capability => typeof capability === "string") ||
      !data.capabilities.includes(RECEIPT_BINDING_CAPABILITY)
    ) {
      throw new ReceiptProtocolError(protocolVersion, minClientProtocolVersion);
    }
  }

  async prompt(
    sessionPath: string,
    text: string,
    images: readonly { data: string; mimeType: string }[] = [],
    commandId = makeCommandId(),
    signal?: AbortSignal,
    beforePost?: () => Promise<void>,
    delivery?: PromptDelivery,
    protocol = this.ensureReceiptProtocol(),
    recoveryIds?: readonly string[],
  ): Promise<PromptResponse> {
    try {
      await protocol;
      await beforePost?.();
    } catch (error) {
      throw new UndispatchedError(error);
    }
    const body: PromptRequest = { commandId, sessionPath: promptPath({ commandId, sessionPath }), text };
    if (images.length > 0) body.images = images.map((image) => ({ ...image }));
    if (delivery) body.delivery = delivery;
    if (recoveryIds) body.recoveryIds = recoveryIds;
    const data = await this.fetchJson<PromptResponse>("/api/prompt", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    });
    return validatePromptResponse(data, { commandId, sessionPath });
  }

  async getReceipts(sessionPath?: string): Promise<CommandReceipt[]> {
    const qs = sessionPath ? `?session=${encodeURIComponent(sessionPath)}` : "";
    const data = await this.dedupedFetch<ReceiptsResponse>(
      `/api/receipts${qs}`,
    );
    return Array.isArray(data.receipts)
      ? data.receipts.map((receipt) => validateCommandReceipt(receipt))
      : [];
  }

  async getReceipt(intent: ReceiptIntent): Promise<ReceiptResponse | null> {
    retainedReceiptBinding(intent);
    try {
      const data = await this.dedupedFetch<ReceiptResponse>(
        `/api/receipts/${encodeURIComponent(intent.commandId)}?session=${encodeURIComponent(intent.sessionPath)}`,
      );
      return validateBoundReceiptResponse(data, intent);
    } catch (error) {
      if (error instanceof Error && "status" in error && error.status === 404)
        return null;
      throw error;
    }
  }

  // ── Generic RPC ──────────────────────────────────────────────────────
  async rpc<T>(
    sessionPath: string,
    command: string,
    params?: Record<string, unknown>,
    extra?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const body: Record<string, unknown> = { ...extra, sessionPath, command };
    body.params = params ?? {};
    const data = await this.fetchJson<{ ok: boolean; data?: T } | T>(
      "/api/rpc",
      {
        method: "POST",
        ...(command.startsWith("get_") ? {
          signal: readRequestSignal(signal, command === "get_available_models" || command === "get_model_picker" ? CATALOGUE_READ_TIMEOUT_MS : undefined),
        } : {}),
        body: JSON.stringify(body),
      },
    );
    if (
      data !== null &&
      typeof data === "object" &&
      "ok" in (data as Record<string, unknown>) &&
      "data" in (data as Record<string, unknown>)
    ) {
      return (data as { data: T }).data;
    }
    return data as T;
  }

  // ── getState ─────────────────────────────────────────────────────────
  // `peek` is for passive displays: the daemon answers from the session file
  // instead of booting a child when nothing live holds the session.
  async getState(sessionPath: string, options?: { peek?: boolean }): Promise<SessionState> {
    const data = await this.rpc<SessionState>(
      sessionPath,
      "get_state",
      {},
      options?.peek ? { peek: true } : undefined,
    );
    return (data ?? {}) as SessionState;
  }

  /** Read only the maintenance settings that the live owner reports. */
  async getCompactionControls(sessionPath: string, signal: AbortSignal): Promise<CompactionControls> {
    return parseCompactionControls(await this.rpc<unknown>(sessionPath, "get_state", {}, undefined, signal));
  }

  async getConversationControls(sessionPath: string, signal?: AbortSignal): Promise<ConversationControls> {
    return parseConversationControls(await this.rpc<unknown>(sessionPath, "get_session_controls", {}, undefined, signal));
  }

  async setCostCaps(sessionPath: string, caps: CostCaps): Promise<NonNullable<ConversationControls["cost"]>> {
    const { cost } = parseConversationControls(await this.rpc<unknown>(sessionPath, "set_cost_caps", caps));
    if (!cost) throw new Error("The agent did not confirm the spending limits.");
    return cost;
  }

  async setCacheWarming(sessionPath: string, mode: CacheWarmingMode): Promise<CacheWarmingMode> {
    const reply = await this.rpc<unknown>(sessionPath, "set_cache_warming", { mode });
    const effective = isJsonObject(reply) ? cacheWarmingMode(reply.mode) : undefined;
    if (!effective) throw new Error("The agent did not confirm the cache warming mode.");
    return effective;
  }

  async setAdvisor(sessionPath: string, enabled: boolean): Promise<void> {
    const reply = await this.runCommand(sessionPath, enabled ? "/advisor on" : "/advisor off");
    if (reply.agentInvoked || !/^Advisor (?:enabled|setting enabled|disabled)\b/.test(reply.output))
      throw new Error(reply.output || "The agent did not confirm the advisor setting.");
  }

  async setPrewalk(sessionPath: string, change: PrewalkChange): Promise<void> {
    const target = change.enabled ? change.target : "off";
    if (change.enabled && target !== undefined && !/^[^\s/]+\/[^\s]+$/.test(target))
      throw new Error("Choose a target from the model catalogue.");
    const reply = await this.runCommand(sessionPath, target ? `/prewalk ${target}` : "/prewalk");
    if (reply.agentInvoked || !/^Prewalk (?:on|off|already off)\b/.test(reply.output))
      throw new Error(reply.output || "The agent did not confirm prewalk.");
  }

  async resume(sessionPath: string): Promise<void> {
    await this.rpc(sessionPath, "resume");
  }

  async abortAndDeliverQueue(sessionPath: string): Promise<boolean> {
    const data = await this.rpc<unknown>(sessionPath, "abort_and_deliver_queue");
    if (!isJsonObject(data) || typeof data.aborted !== "boolean") {
      throw new Error("The agent did not report whether it stopped.");
    }
    return data.aborted;
  }

  async getPromptConfig(sessionPath: string): Promise<PromptConfig> {
    const data = await this.rpc<unknown>(sessionPath, "get_prompt_config", {});
    if (!data || typeof data !== "object" || !("magicKeywords" in data) || !Array.isArray(data.magicKeywords)) {
      throw new Error("Prompt configuration is unavailable");
    }
    const magicKeywords: PromptConfig["magicKeywords"] = [];
    for (const keyword of data.magicKeywords) {
      if (!keyword || typeof keyword !== "object" ||
        typeof keyword.id !== "string" || typeof keyword.word !== "string" ||
        !Array.isArray(keyword.hue) || keyword.hue.length !== 2 ||
        !keyword.hue.every((value: unknown) => typeof value === "number" && Number.isFinite(value))) {
        throw new Error("Prompt configuration is unavailable");
      }
      magicKeywords.push({ id: keyword.id, word: keyword.word, hue: [keyword.hue[0], keyword.hue[1]] });
    }
    return { magicKeywords };
  }

  async getModelMentionChoices(sessionPath: string): Promise<ModelMentionChoice[]> {
    const data = await this.rpc<unknown>(sessionPath, "get_model_mention_choices", {});
    if (!data || typeof data !== "object" || !("choices" in data) || !Array.isArray(data.choices)) {
      throw new Error("Model mention choices are unavailable");
    }
    return data.choices.map((choice: unknown) => {
      if (!choice || typeof choice !== "object" || !("selector" in choice) || typeof choice.selector !== "string" ||
        !("name" in choice) || typeof choice.name !== "string" || !("provider" in choice) || typeof choice.provider !== "string") {
        throw new Error("Model mention choices are unavailable");
      }
      return { selector: choice.selector, name: choice.name, provider: choice.provider };
    });
  }

  // ── getAvailableModels ───────────────────────────────────────────────
  // Tolerates both { models:[...] } and bare [...]
  async getAvailableModels(sessionPath: string, signal?: AbortSignal, cacheOnly = false): Promise<ModelInfo[]> {
    signal?.throwIfAborted();
    const key = JSON.stringify([this.baseUrl, this.token, sessionPath, cacheOnly]);
    let flight = modelReads.get(key);
    if (!flight) {
      const abort = new AbortController();
      const request = this.readModels(sessionPath, abort.signal, cacheOnly).finally(() => {
        if (modelReads.get(key)?.request === request) modelReads.delete(key);
      });
      flight = { request, abort, readers: 0 };
      modelReads.set(key, flight);
    }
    flight.readers++;
    let cancel: (() => void) | undefined;
    try {
      if (!signal) return await flight.request;
      const aborted = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener("abort", cancel, { once: true });
      });
      return await Promise.race([flight.request, aborted]);
    } finally {
      if (cancel) signal?.removeEventListener("abort", cancel);
      if (--flight.readers === 0 && modelReads.get(key) === flight) {
        modelReads.delete(key);
        flight.abort.abort();
      }
    }
  }

  private async readModels(sessionPath: string, signal: AbortSignal, cacheOnly: boolean): Promise<ModelInfo[]> {
    const data = await this.rpc<unknown>(
      sessionPath,
      "get_available_models",
      cacheOnly ? { cacheOnly: true } : {},
      undefined,
      signal,
    );
    if (Array.isArray(data)) return data as ModelInfo[];
    if (
      data !== null &&
      typeof data === "object" &&
      "models" in (data as Record<string, unknown>) &&
      Array.isArray((data as { models: unknown }).models)
    ) {
      return (data as { models: ModelInfo[] }).models;
    }
    return [];
  }

  /** Null means the owner has no native picker; failures must not substitute another owner's model data. */
  async getModelPicker(sessionPath: string, query: string, signal: AbortSignal): Promise<NativeModelPicker | null> {
    try {
      // Use the daemon's full limit so a broad browse does not lose providers
      // just because omp's default returns the first 100 rows.
      const data = await this.rpc<unknown>(sessionPath, "get_model_picker", { query, limit: 200 }, undefined, signal);
      if (!isJsonObject(data) || !Array.isArray(data.rows) ||
        typeof data.recent !== "number" || !Number.isSafeInteger(data.recent) || data.recent < 0 || data.recent > data.rows.length ||
        typeof data.total !== "number" || !Number.isSafeInteger(data.total) || data.total < data.rows.length) {
        throw new Error("The agent returned an invalid model picker.");
      }
      return { rows: data.rows.map(parseModelPickerRow), recent: data.recent, total: data.total };
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "unsupported_rpc") return null;
      throw error;
    }
  }
  // GET /api/model-usage  src/server/http.rs router
  // Read-only MRU history from omp's agent.db. An empty response means the
  // client should use its local fallback list.
  async getRecentModels(): Promise<string[]> {
    const data = await this.dedupedFetch<{ ok: boolean; models?: unknown[] }>(
      "/api/model-usage",
    );
    return Array.isArray(data.models)
      ? data.models.filter(
        (key): key is string => typeof key === "string" && key.length > 0,
      )
      : [];
  }

  // ── Plugins (src/server/http/plugins.rs) ────────────────────────────────
  // GET /api/plugins  src/server/http/plugins.rs `plugin_list`: the catalog, one entry per folder.
  async listPlugins(): Promise<PluginInfo[]> {
    const data = await this.dedupedFetch<{ plugins?: unknown }>("/api/plugins");
    if (!Array.isArray(data.plugins)) return [];
    return data.plugins.flatMap((raw): PluginInfo[] => {
      const info = parsePluginInfo(raw);
      return info ? [info] : [];
    });
  }

  // GET /api/plugins/{id}/client.js  src/server/http/plugins.rs `plugin_client_script`: the script text
  // of an enabled plugin. A refusal is the usual JSON error body.
  async getPluginScript(id: string): Promise<string> {
    const path = `/api/plugins/${encodeURIComponent(id)}/client.js`;
    const res = await fetchWithDeadline(this.url(path), { headers: this.authHeaders({}) });
    if (!res.ok) {
      await this.readDaemonJson(res, path);
      throw new Error(`HTTP ${res.status}`);
    }
    return res.text();
  }

  // POST /api/plugins/{id}/state  src/server/http/plugins.rs `plugin_set_state`: Control role.
  // `hash` is the reviewed hash and is required to turn a plugin on.
  async setPluginState(id: string, enabled: boolean, hash?: string): Promise<PluginInfo> {
    const body: Record<string, unknown> = { enabled };
    if (hash !== undefined) body.hash = hash;
    let data: { plugin?: unknown };
    try {
      data = await this.fetchJson<{ plugin?: unknown }>(`/api/plugins/${encodeURIComponent(id)}/state`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    } catch (error) {
      // A read-only device is refused with a 403 whose text is meant for logs.
      if (error instanceof ForbiddenError) {
        throw new Error("This device is read-only, so it cannot switch plugins on or off.");
      }
      throw error;
    }
    const info = parsePluginInfo(data.plugin);
    if (!info) throw new Error("The computer sent back a plugin entry this app cannot read.");
    return info;
  }

  // GET /api/plugins/{id}/sources/{source}  src/server/http/plugins.rs `plugin_source`: the latest
  // reading of a source the plugin declared; the daemon runs the command only when its cache expired.
  async getPluginSource(id: string, source: string): Promise<PluginSourceReading> {
    const data = await this.fetchJson<{ reading?: unknown }>(
      `/api/plugins/${encodeURIComponent(id)}/sources/${encodeURIComponent(source)}`,
    );
    const reading = parsePluginSourceReading(data.reading);
    if (!reading) throw new Error("The computer sent back a source reading this app cannot read.");
    return reading;
  }

  // POST /api/plugins/{id}/options  src/server/http/plugins.rs `plugin_set_options`: Control role.
  // Option values live on the daemon and are shared by every device.
  async setPluginOptions(id: string, values: PluginOptionValues): Promise<PluginInfo> {
    let data: { plugin?: unknown };
    try {
      data = await this.fetchJson<{ plugin?: unknown }>(`/api/plugins/${encodeURIComponent(id)}/options`, {
        method: "POST",
        body: JSON.stringify({ values }),
      });
    } catch (error) {
      if (error instanceof ForbiddenError) {
        throw new Error("This device is read-only, so it cannot change plugin options.");
      }
      throw error;
    }
    const info = parsePluginInfo(data.plugin);
    if (!info) throw new Error("The computer sent back a plugin entry this app cannot read.");
    return info;
  }

  // POST /api/plugins/{id}/actions/{action}  src/server/http/plugins.rs `plugin_run_action`: runs one
  // declared action of an enabled plugin. `hash` is the hash the caller was started with; the daemon
  // refuses when the plugin has changed since. A command that failed is still a result (`ok: false`).
  async runPluginAction(id: string, action: string, hash: string, arg?: string): Promise<PluginActionResult> {
    const body: Record<string, unknown> = { hash };
    if (arg !== undefined) body.arg = arg;
    const data = await this.fetchJson<{ result?: unknown }>(
      `/api/plugins/${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`,
      { method: "POST", body: JSON.stringify(body) },
    );
    const result = parsePluginSourceReading(data.result);
    if (!result) throw new Error("The computer sent back an action result this app cannot read.");
    return result;
  }

  // ── Model providers (Admin only; src/server/http/providers.rs) ──────────
  /** This device's own access role: only an administrator may add a provider. */
  async deviceRole(): Promise<"admin" | "control" | "read" | null> {
    const data = await this.fetchJson<{ device?: { role?: unknown } }>("/api/device");
    const role = data.device?.role;
    return role === "admin" || role === "control" || role === "read" ? role : null;
  }

  async listProviders(): Promise<ProviderInfo[]> {
    const data = await this.fetchJson<{ providers?: unknown }>("/api/providers");
    if (!Array.isArray(data.providers)) return [];
    return data.providers.flatMap((value): ProviderInfo[] => {
      const p = value as Partial<ProviderInfo> | null;
      return p && typeof p.id === "string" && p.id
        ? [{ id: p.id, label: typeof p.label === "string" && p.label ? p.label : p.id, signedIn: p.signedIn === true, paused: p.paused === true }]
        : [];
    });
  }

  async startProviderLogin(provider: string): Promise<void> {
    await this.fetchJson("/api/providers/login", { method: "POST", body: JSON.stringify({ provider }) });
  }

  async providerLoginState(): Promise<ProviderLoginState> {
    const data = await this.fetchJson<Partial<ProviderLoginState>>("/api/providers/login");
    return {
      running: data.running === true,
      exitCode: typeof data.exitCode === "number" ? data.exitCode : null,
      output: typeof data.output === "string" ? data.output : "",
      ...(typeof data.provider === "string" ? { provider: data.provider } : {}),
    };
  }

  /** A pasted code, redirect URL or API key for the running sign-in; never logged. */
  async sendProviderLoginInput(text: string): Promise<void> {
    await this.fetchJson("/api/providers/login/input", { method: "POST", body: JSON.stringify({ text }) });
  }

  async cancelProviderLogin(): Promise<void> {
    await this.fetchJson("/api/providers/login/cancel", { method: "POST", body: "{}" });
  }

  // ── setModel ─────────────────────────────────────────────────────────
  async setModel(
    sessionPath: string,
    provider: string,
    modelId: string,
    thinkingLevel?: string,
  ): Promise<void> {
    const params: Record<string, unknown> = { provider, modelId };
    if (thinkingLevel !== undefined) params.thinkingLevel = thinkingLevel;
    await this.rpc(sessionPath, "set_model", params);
  }

  /** Apply a quick role to this chat. Native RPC records the role but does not change global assignments. */
  async setModelRole(sessionPath: string, choice: Pick<ModelInfo, "provider" | "id"> & { role: string; thinkingLevel?: string }): Promise<void> {
    const { provider, id: modelId, role, thinkingLevel } = choice;
    await this.rpc(sessionPath, "set_model", { provider, modelId, role, thinkingLevel });
  }

  // ── setSessionName ───────────────────────────────────────────────────
  async setSessionName(sessionPath: string, name: string): Promise<void> {
    await this.rpc(sessionPath, "set_session_name", { name });
  }

  // ── Branch / timeline ────────────────────────────────────────────────
  async getBranchMessages(
    sessionPath: string,
  ): Promise<{ entryId: string; text: string }[]> {
    const data = await this.rpc<unknown>(
      sessionPath,
      "get_branch_messages",
      {},
    );
    // Daemon returns { messages:[{entryId|id, text}] } or bare array.
    const arr: unknown[] = Array.isArray(data)
      ? data
      : data !== null &&
        typeof data === "object" &&
        "messages" in (data as Record<string, unknown>) &&
        Array.isArray((data as { messages: unknown }).messages)
        ? (data as { messages: unknown[] }).messages
        : [];
    return arr
      .map((m) => {
        if (m === null || typeof m !== "object") return null;
        const o = m as Record<string, unknown>;
        const entryId =
          (o.entryId as string) ??
          (o.id as string) ??
          (o.entry_id as string) ??
          "";
        const text = (o.text as string) ?? "";
        if (!entryId) return null;
        return { entryId, text };
      })
      .filter((x): x is { entryId: string; text: string } => x !== null);
  }

  /**
   * Branch the conversation at a user message. The daemon builds the branch
   * from the session file (src/sessions/branch.rs) and returns the new `sessionPath`
   * plus the text of the message branched at, so the editor can restore it.
   * It works whoever owns the source, the desktop included, because the
   * source is only read.
   */
  async branch(
    sessionPath: string,
    entryId: string,
  ): Promise<{ sessionPath: string; text: string; cancelled: boolean }> {
    const data = await this.rpc<Record<string, unknown>>(
      sessionPath,
      "branch",
      {
        entryId,
      },
    );
    const text = typeof data?.text === "string" ? data.text : "";
    if (data?.cancelled === true) return { sessionPath, text, cancelled: true };
    const next = typeof data?.sessionPath === "string" ? data.sessionPath : "";
    if (!next) throw new Error("branch: the daemon did not report the new session");
    return { sessionPath: next, text, cancelled: false };
  }

  /**
   * omp's `/fork`: copy the WHOLE conversation into a new session and return
   * its `sessionPath`; nothing is rewound. A session the daemon's own agent
   * writes is forked by that agent, which then continues in the copy; any
   * other (the desktop's included) is copied from its file, never written.
   * Only an explicit stop request can interrupt the daemon's own live turn.
   */
  async fork(sessionPath: string, mode: "idle" | "stop" = "idle"): Promise<{ sessionPath: string; cancelled: boolean }> {
    const data = await this.rpc<Record<string, unknown>>(sessionPath, "fork", mode === "stop" ? { stop: true } : {});
    if (data?.cancelled === true) return { sessionPath, cancelled: true };
    const next = typeof data?.sessionPath === "string" ? data.sessionPath : "";
    if (!next) throw new Error("fork: the daemon did not report the new session");
    return { sessionPath: next, cancelled: false };
  }

  /**
   * Turn plan mode on or off (the daemon's helper; omp's `/plan` is TUI-only).
   * Refusals such as an active goal arrive as human error strings.
   */
  async setPlanMode(sessionPath: string, enabled: boolean): Promise<PlanModeState> {
    const data = await this.rpc<unknown>(sessionPath, "plan_mode", { enabled });
    const state = parsePlanModeReply(data);
    if (!state) throw new Error("plan_mode: the daemon did not report the new state");
    return state;
  }

  /**
   * Move the conversation back to `entryId` IN THIS session file; nothing
   * new is created. For a user turn the conversation then ends just before
   * it, and `editorText` is that message, to amend and resend.
   */
  async treeGoto(sessionPath: string, entryId: string, options: TreeGotoOptions): Promise<TreeGotoResult> {
    const data = await this.rpc<Record<string, unknown> | null>(sessionPath, "tree_goto", { entryId, ...options });
    if (!data || typeof data.cancelled !== "boolean") throw new Error("tree_goto: the daemon did not report the outcome");
    return {
      cancelled: data.cancelled,
      aborted: data.aborted === true,
      askReanswerCommitted: data.askReanswerCommitted === true,
      ...(typeof data.editorText === "string" && data.editorText ? { editorText: data.editorText } : {}),
      ...(typeof data.error === "string" && data.error ? { error: data.error } : {}),
    };
  }

  /** Set (or with null/empty, clear) the label on a timeline entry; resolves to the label now held. */
  async treeLabel(sessionPath: string, entryId: string, label: string | null): Promise<string | null> {
    const trimmed = label?.trim() ?? "";
    const data = await this.rpc<Record<string, unknown> | null>(sessionPath, "tree_label", { entryId, label: trimmed || null });
    return typeof data?.label === "string" && data.label ? data.label : null;
  }

  /**
   * Branch at a user turn identified by its TEXT (and position as a fallback).
   *
   * `get_branch_messages` and `branch` share the session file's entry ids.
   * They used to come from an omp child, which re-mints ids on load, so a
   * transcript or `/api/tree` id could not be passed straight in; resolving
   * against `get_branch_messages` stays the one supported way in.
   */
  async branchAt(
    sessionPath: string,
    at: { text?: string; index?: number },
  ): Promise<{ sessionPath: string; text: string; cancelled: boolean }> {
    const messages = await this.getBranchMessages(sessionPath);
    if (messages.length === 0)
      throw new Error("branch: no user message to branch from");
    let pick = -1;
    if (
      typeof at.index === "number" &&
      at.index >= 0 &&
      at.index < messages.length
    )
      pick = at.index;
    if (typeof at.text === "string" && at.text.trim()) {
      const wanted = at.text.trim();
      const exact = messages.findIndex((m) => m.text.trim() === wanted);
      // Rows elide long text, so fall back to a prefix match before giving up.
      const prefix =
        exact === -1
          ? messages.findIndex((m) => m.text.trim().startsWith(wanted))
          : exact;
      if (prefix !== -1) pick = prefix;
    }
    if (pick < 0) throw new Error("branch: could not find that turn");
    return this.branch(sessionPath, messages[pick].entryId);
  }

  // ── Thinking / fast mode ─────────────────────────────────────────────
  async setThinkingLevel(sessionPath: string, level: string): Promise<void> {
    await this.rpc(sessionPath, "set_thinking_level", { level });
  }

  /** omp's `{levels}` for the session's live model (`off` included); see thinking-choices.ts. */
  async getAvailableThinkingLevels(sessionPath: string, signal?: AbortSignal): Promise<unknown> {
    return this.rpc<unknown>(sessionPath, "get_available_thinking_levels", {}, undefined, signal);
  }

  async setFastMode(sessionPath: string, enabled: boolean): Promise<void> {
    await this.rpc(sessionPath, "set_fast_mode", { enabled });
  }

  /** Change speed on the exact model whose live owner supplied the choices. */
  async setModelSpeed(
    sessionPath: string,
    { provider, modelId }: Pick<ModelSpeedState, "provider" | "modelId">,
    change: ModelSpeedChange,
  ): Promise<ModelSpeedState> {
    const reply = await this.rpc<unknown>(sessionPath, "set_model_speed", { provider, modelId, ...change });
    const actual = isJsonObject(reply) ? parseModelSpeed(reply.modelSpeed) : undefined;
    if (!actual || actual.provider !== provider || actual.modelId !== modelId ||
      ("speed" in change ? !actual.choices.includes(change.speed) || actual.configured !== change.speed : actual.globalSlow !== change.globalSlow)) {
      throw new Error("The agent did not confirm the requested speed option.");
    }
    return actual;
  }

  // ── User shell command abort ─────────────────────────────────────────
  /**
   * Cancel the session's running USER shell command (`/api/bash`, `!cmd`).
   * omp's `abort_bash` takes no params and never touches the agent's own
   * bash tool calls; those stop only with the turn (`/api/abort`).
   */
  async abortBash(sessionPath: string): Promise<void> {
    await this.rpc(sessionPath, "abort_bash", {});
  }

  // ── Subagents ─────────────────────────────────────────────────────────────
  async getSubagents(sessionPath: string): Promise<unknown> {
    return this.rpc(sessionPath, "get_subagents", {});
  }
  async steerSubagent(sessionPath: string, id: string, message: string): Promise<void> {
    await this.rpc(sessionPath, "steer_subagent", { subagentId: id, message });
  }
  async cancelSubagent(sessionPath: string, id: string): Promise<{ cancelled: boolean }> {
    return this.rpc(sessionPath, "cancel_subagent", { subagentId: id });
  }

  /** One-shot passive discovery, including bridge-owned desktop read leases. */
  async getDesktopAgentRoster(sessionPath: string, signal?: AbortSignal): Promise<DesktopAgentRosterPage> {
    const query = new URLSearchParams({ session: sessionPath });
    return this.fetchJson(`/api/agents/roster?${query}`, { signal });
  }

  /** Passive desktop read: never RPC/attach and never accepts an arbitrary file. */
  async getDesktopAgentTranscript(
    sessionPath: string,
    agentId: string,
    fromByte = 0,
    signal?: AbortSignal,
    expectedCreatedAt?: number,
    expectedConnectionId?: string,
  ): Promise<DesktopAgentTranscriptPage> {
    const query = new URLSearchParams({ session: sessionPath, agentId, fromByte: String(fromByte) });
    if (expectedCreatedAt !== undefined) query.set("expectedCreatedAt", String(expectedCreatedAt));
    if (expectedConnectionId !== undefined) query.set("expectedConnectionId", expectedConnectionId);
    return this.fetchJson(`/api/agents/transcript?${query}`, { signal });
  }

  /**
   * The file omp writes for an agent: any the chat started, live or finished.
   * `expectedFile` is the one the agent list named, so that an id used again
   * is reported and not read on from the middle.
   */
  async getAgentFileTranscript(sessionPath: string, agentId: string, fromByte = 0, signal?: AbortSignal, expectedFile?: string): Promise<DesktopAgentTranscriptPage> {
    const query = new URLSearchParams({ session: sessionPath, agentId, fromByte: String(fromByte) });
    if (expectedFile !== undefined) query.set("expectedFile", expectedFile);
    return this.fetchJson(`/api/agents/file?${query}`, { signal });
  }

  async getDesktopAgentFollowUp(sessionPath: string, target: DesktopAgentFollowUpTarget, signal?: AbortSignal): Promise<DesktopAgentFollowUpAvailability> {
    return this.rpc(sessionPath, "get_desktop_agent_follow_up", target, undefined, signal);
  }

  /** A socket handoff is not a callback acceptance receipt. */
  async sendDesktopAgentFollowUp(sessionPath: string, target: DesktopAgentFollowUpTarget, text: string): Promise<{ delivery: "handoff" }> {
    return this.rpc(sessionPath, "desktop_agent_follow_up", { ...target, text });
  }

  // ── Available commands ───────────────────────────────────────────────
  // GET /api/commands?session=  src/server/http.rs:2758 .route("/commands", get(commands))
  //                         handler src/server/http.rs:738 ok(json!({ "ok": true, "commands": cmds }))
  // Also available via RPC get_available_commands; the GET path stays available
  // when a terminal owns the session (see large doc-comment at 709-720).
  async getAvailableCommands(
    sessionPath: string,
  ): Promise<{ name: string; description?: string }[]> {
    const qs = `?session=${encodeURIComponent(sessionPath)}`;
    const data = await this.dedupedFetch<{
      ok: boolean;
      commands?: { name: string; description?: string }[];
    }>(`/api/commands${qs}`);
    return Array.isArray(data.commands) ? data.commands : [];
  }

  /** Read project commands for a draft without creating or binding a session. */
  async getProjectCommands(cwd: string, signal: AbortSignal): Promise<unknown[]> {
    const data = await this.fetchJson<{ commands?: unknown }>(
      `/api/commands?${new URLSearchParams({ cwd })}`,
      { signal },
      CATALOGUE_READ_TIMEOUT_MS,
    );
    if (!Array.isArray(data.commands)) throw new Error("The computer didn’t return a command list.");
    return data.commands;
  }

  // ── File browser (session cwd) ───────────────────────────────────────
  // GET /api/files?session=&path=  src/server/http.rs:2768 .route("/files", get(files))
  //                            handler src/server/http.rs:1000 ok(json!({ "ok": true, "cwd": ..., "entries": entries }))
  // Contract signature is listFiles(path: string) where `path` is the sessionPath;
  // we also accept an optional second arg (relative path inside cwd) so callers
  // that already split session+rel keep working.
  async listFiles(
    path: string,
    relPath?: string,
  ): Promise<
    {
      name: string;
      path: string;
      type: "dir" | "file";
      size: number;
      mtime: number;
    }[]
  > {
    // Heuristic: if caller passed two args, first is sessionPath, second is rel.
    // If caller passed single arg containing no slash outside HOME, treat as sessionPath
    // with empty rel. We always send ?session=; optional &path= is the cwd-relative dir.
    const sessionPath = path;
    const rel = relPath ?? "";
    const qs = new URLSearchParams({ session: sessionPath });
    if (rel) qs.set("path", rel);
    const data = await this.dedupedFetch<{
      ok: boolean;
      entries?: FileEntry[];
    }>(`/api/files?${qs}`);
    return Array.isArray(data.entries) ? (data.entries as FileEntry[]) : [];
  }

  async searchFiles(
    sessionPath: string,
    query: string,
    signal?: AbortSignal,
  ): Promise<{ entries: Pick<FileEntry, "name" | "path" | "type">[]; truncated: boolean }> {
    const qs = new URLSearchParams({ session: sessionPath, search: query });
    const data = await this.fetchJson<unknown>(`/api/files?${qs}`, { signal: readRequestSignal(signal) });
    if (!data || typeof data !== "object" || !("entries" in data) || !Array.isArray(data.entries) ||
      !("truncated" in data) || typeof data.truncated !== "boolean") {
      throw new Error("File search is unavailable");
    }
    const entries = data.entries.map((entry: unknown) => {
      if (!entry || typeof entry !== "object" || !("name" in entry) || typeof entry.name !== "string" ||
        !("path" in entry) || typeof entry.path !== "string" || !("type" in entry) || entry.type !== "file") {
        throw new Error("File search is unavailable");
      }
      return { name: entry.name, path: entry.path, type: "file" as const };
    });
    return { entries, truncated: data.truncated };
  }

  // GET /api/file?session=&path=  src/server/http.rs:2770 .route("/file", get(file)...)
  //                           handler src/server/http.rs:1091 json!({ "ok": true, "name":..., "path":rel, "size":..., "mtime":..., "binary":..., "truncated":..., "content":... })
  // Must surface binary/truncated/size rather than hiding them.
  async readFile(
    path: string,
    relPath?: string,
  ): Promise<FileContent> {
    const sessionPath = path;
    // Support readFile(sessionPath, fileRel) and readFile(sessionPath+":rel") styles.
    // If relPath is undefined, treat `path` as sessionPath and read cwd-root (empty file path);
    // callers that pass a combined string should instead pass two args. Single-arg with
    // "/"-separated session path still maps to ?session=<path>&path=  (empty rel = root).
    const rel = relPath ?? "";
    const qs = new URLSearchParams({ session: sessionPath });
    if (rel) qs.set("path", rel);
    const data = await this.dedupedFetch<{
      ok: boolean;
      name?: string;
      content?: string;
      binary?: boolean;
      truncated?: boolean;
      size?: number;
      readOnly?: boolean;
    }>(`/api/file?${qs}`);
    const preview: FileContent = {
      content: data.content ?? "",
      binary: Boolean(data.binary),
      truncated: Boolean(data.truncated),
      size: Number(data.size ?? 0),
    };
    if (typeof data.name === "string") preview.name = data.name;
    if (data.readOnly === true) preview.readOnly = true;
    return preview;
  }

  // POST /api/file-info  src/server/http/files.rs file_info
  /** Size and time of the files among `paths` this chat could open; the others are left out. */
  async fileInfo(sessionPath: string, paths: readonly string[]): Promise<FileInfo[]> {
    const data = await this.fetchJson<{ files?: unknown }>("/api/file-info", {
      method: "POST",
      body: JSON.stringify({ sessionPath, paths }),
    });
    const files: unknown[] = Array.isArray(data.files) ? data.files : [];
    return files.filter((file): file is FileInfo =>
      typeof file === "object" && file !== null && "path" in file && typeof file.path === "string" &&
      "size" in file && typeof file.size === "number" && "mtime" in file && typeof file.mtime === "number");
  }

  // POST /api/changed-files  src/server/http/files.rs changed_files
  /** The result files in the chat's folder that changed while one of `calls` ran: tool calls of the turn that the entry `reply` ends. */
  async changedFiles(sessionPath: string, reply: string, calls: readonly string[]): Promise<ChangedFile[]> {
    const { files } = await this.fetchJson<{ files: ChangedFile[] }>("/api/changed-files", {
      method: "POST",
      body: JSON.stringify({ sessionPath, reply, calls }),
    });
    return files;
  }

  // GET /api/turn-work  src/server/http/history.rs turn_work
  /** The turn that the entry `reply` ends, back to the user's message, with little of each call's output. `whole` is false when it is too long to read. */
  turnWork(session: string, reply: string): Promise<{ entries: OmpEntry[]; whole: boolean }> {
    return this.fetchJson(`/api/turn-work?${new URLSearchParams({ session, reply })}`);
  }

  /** Optional early feedback only: writeFile's server precondition is authoritative. */
  async verifyFileBaseline(sessionPath: string, path: string, expectedContent: string): Promise<void> {
    const qs = new URLSearchParams({ session: sessionPath, path });
    const response = await fetchWithDeadline(this.url(`/api/file?${qs}`), {
      headers: this.authHeaders({}),
    });
    if (response.status === 401 || response.status === 403) throw new Error("Authentication failed");
    const body = await readJsonResponse(response) as {
      ok?: boolean; content?: string; binary?: boolean; truncated?: boolean; error?: string;
    } | null;
    if (!response.ok || body?.ok === false) {
      throw new Error(body?.error ?? `HTTP ${response.status}`);
    }
    if (body?.binary || body?.truncated) throw new FileConflictError();
    if (typeof body?.content !== "string") {
      throw new Error("Couldn’t verify the latest file contents. Reload and try again.");
    }
    if (body.content !== expectedContent) throw new FileConflictError();
  }

  /** Mandatory compare-content precondition; null explicitly requests create-only. */
  async writeFile(sessionPath: string, path: string, content: string, expectedContent: string | null): Promise<void> {
    const request: FileWriteRequest = { sessionPath, path, content, expectedContent };
    const response = await fetch(this.url("/api/file"), {
      method: "POST",
      headers: this.authHeaders({ body: "" }),
      body: JSON.stringify(request),
    }).catch(() => {
      // Once dispatched, transport failure cannot prove the file was not saved.
      throw new Error("Couldn’t confirm the save. The file may have been saved; check it before trying again.");
    });
    if (response.status === 401 || response.status === 403) throw new Error("Authentication failed");
    const body = await response.json().catch(() => null) as { ok?: boolean; code?: string; error?: string } | null;
    if (response.status === 409 && body?.code === "file_conflict") throw new FileConflictError();
    if (!response.ok || body?.ok === false) throw new Error(body?.error ?? `HTTP ${response.status}`);
    if (body?.ok !== true) {
      throw new Error("Couldn’t confirm the save. The file may have been saved; check it before trying again.");
    }
  }

  // ── Workspace changes (git) ──────────────────────────────────────────
  // GET /api/changes?session=[&summary=1]  src/server/http.rs .route("/changes", get(changes))
  //   handler src/server/http.rs `changes` → src/server/git_changes.rs `Changes` plus "ok": true
  // Not deduped: a caller refreshing after an edit must not join a stale
  // in-flight read. GET already carries the 20 s read deadline; the daemon
  // bounds its own git work at 15 s (10 s for a summary).
  async getChanges(sessionPath: string, signal?: AbortSignal): Promise<WorkspaceChanges> {
    const data = await this.fetchChanges<WorkspaceChanges>(sessionPath, false, signal);
    return { ...changesEnvelope(data), files: Array.isArray(data.files) ? data.files : [] };
  }

  /** Paths, status and line counts without patches: for counts such as the chat's `+a −r`. */
  async getChangesSummary(sessionPath: string, signal?: AbortSignal): Promise<WorkspaceChangesSummary> {
    const data = await this.fetchChanges<WorkspaceChangesSummary>(sessionPath, true, signal);
    return { ...changesEnvelope(data), files: Array.isArray(data.files) ? data.files : [] };
  }

  private fetchChanges<T>(sessionPath: string, summary: boolean, signal?: AbortSignal): Promise<Partial<T> & { ok: boolean }> {
    const qs = new URLSearchParams({ session: sessionPath });
    if (summary) qs.set("summary", "1");
    return this.fetchJson(`/api/changes?${qs}`, signal ? { signal } : {});
  }

  // ── Bash (ad-hoc shell) ───────────────────────────────────────────────
  // POST /api/bash  src/server/http.rs:2772 .route("/bash", post(bash))
  //             handler src/server/http.rs:1450 ok(json!({ "ok": true, "id": id, "result": result }))
  //             refusal src/server/http.rs:XXXX ok(json!({ "ok": false, "error": e, "code": "session_owned_by_terminal" }))
  async bash(
    sessionPath: string,
    command: string,
    /**
     * `excludeFromContext`: `!!cmd`, the output stays out of the
     * conversation's context. `runId`: names the run's live `bash_output`
     * frames (1-64 of `[A-Za-z0-9_-]`).
     */
    options: { excludeFromContext?: boolean; runId?: string } = {},
  ): Promise<{
    id?: string;
    result: {
      output: string;
      exitCode: number;
      truncated?: boolean;
      cancelled?: boolean;
    };
    ok?: boolean;
  }> {
    const data = await this.fetchJson<Record<string, unknown>>("/api/bash", {
      method: "POST",
      body: JSON.stringify({
        sessionPath,
        command,
        ...(options.excludeFromContext ? { excludeFromContext: true } : {}),
        ...(options.runId ? { runId: options.runId } : {}),
      }),
    });
    // Daemon shapes: { ok:true, id, result:{output,exitCode,truncated,cancelled} } or { ok:true, result } or { ok:true, data }
    const rec = data as Record<string, unknown>;
    if ("result" in rec && rec.result !== undefined) {
      return {
        id: typeof rec.id === "string" ? rec.id : undefined,
        result: rec.result as {
          output: string;
          exitCode: number;
          truncated?: boolean;
          cancelled?: boolean;
        },
        ok: rec.ok === true,
      };
    }
    if ("data" in rec && rec.data !== undefined) {
      const inner = rec.data as Record<string, unknown>;
      if ("result" in inner)
        return {
          id: typeof inner.id === "string" ? inner.id : undefined,
          result: inner.result as never,
          ok: true,
        };
      return { result: inner as never, ok: true };
    }
    return { result: rec as never, ok: true };
  }

  /** Plan limits of every signed-in account (GET /api/omp/usage). */
  async planLimits(): Promise<Plan[]> {
    return (await this.fetchJson<{ plans: Plan[] }>("/api/omp/usage")).plans;
  }

  // ── Slash command (prints text; never a chat message) ─────────────────
  // POST /api/command  src/server/http.rs `command`. Runs the builtin locally in omp
  // and returns what it printed. Nothing is queued, so no user bubble and no
  // transcript entry (POST /api/prompt would write the text into the chat).
  async runCommand(sessionPath: string, text: string): Promise<{ output: string; agentInvoked: boolean; compaction?: CompactionCompletion }> {
    const data = await this.fetchJson<{ output?: unknown; agentInvoked?: unknown; compaction?: unknown }>("/api/command", {
      method: "POST",
      body: JSON.stringify({ sessionPath, text }),
    });
    const compaction = parseCompactionCompletion(data.compaction);
    return {
      output: typeof data.output === "string" ? data.output : "",
      agentInvoked: data.agentInvoked === true,
      ...(compaction ? { compaction } : {}),
    };
  }

  // ── Export (HTML download) ────────────────────────────────────────────
  // POST /api/export  src/server/http.rs `export_session`. omp renders the export
  // into the daemon's state dir; the bytes come back as an attachment and the
  // file is deleted. A refusal is the usual JSON error body.
  async exportHtml(sessionPath: string): Promise<{ blob: Blob; fileName: string }> {
    const init: RequestInit = { method: "POST", body: JSON.stringify({ sessionPath }) };
    const res = await fetchWithDeadline(this.url("/api/export"), { ...init, headers: this.authHeaders(init) });
    // Anything but the HTML is the daemon's JSON refusal or error.
    if (!res.ok || !(res.headers.get("Content-Type") ?? "").startsWith("text/html")) {
      await this.readDaemonJson(res, "/api/export");
      throw new Error(`HTTP ${res.status}`);
    }
    const fileName = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? "conversation.html";
    return { blob: await res.blob(), fileName };
  }

  // ── Delete a conversation ─────────────────────────────────────────────
  // POST /api/session/delete  src/server/http.rs `delete_session`: omp's own
  // `/session delete`, refused while anyone else may write the session.
  async deleteSession(sessionPath: string): Promise<void> {
    await this.fetchJson("/api/session/delete", { method: "POST", body: JSON.stringify({ sessionPath }) });
  }

  // ── Open on laptop (terminal handoff) ─────────────────────────────────
  /** Submit once. A queued request belongs to the daemon; the signal stops only status reads. */
  async openOnLaptop(sessionPath: string, { signal, onQueued }: LaptopOpenWatch): Promise<LaptopOpened> {
    const reply = await this.fetchJson<LaptopOpenReply>("/api/desktop/open", {
      method: "POST",
      body: JSON.stringify({ sessionPath, waitForIdle: true }),
    });
    signal.throwIfAborted();
    if (!("queued" in reply)) return reply;
    onQueued();
    signal.throwIfAborted();

    const path = `/api/desktop/open?session=${encodeURIComponent(sessionPath)}`;
    const expiresAt = Date.now() + LAPTOP_OPEN_WATCH_MS;
    const { promise, resolve, reject } = Promise.withResolvers<LaptopOpened>();
    let reading = false;
    const finish = () => {
      stop();
      signal.removeEventListener("abort", abort);
    };
    const fail = (error: unknown) => { finish(); reject(error); };
    const abort = () => fail(signal.reason);
    const stop = startVisibleInterval(async () => {
      if (reading) return;
      reading = true;
      try {
        const status = await this.fetchJson<LaptopOpenReply>(path, { signal, cache: "no-store" });
        if (!("queued" in status)) {
          finish();
          resolve(status);
        } else if (Date.now() >= expiresAt) {
          fail(new Error("Could not confirm that this chat opened. Check your computer for the result."));
        }
      } catch (error) {
        // The computer waits up to two hours for the chat to go idle; one lost
        // read on a phone's connection says nothing about the result.
        const lost = error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError");
        if (!lost || Date.now() >= expiresAt) fail(error);
      } finally {
        reading = false;
      }
    }, LAPTOP_OPEN_POLL_MS, { tickOnShow: true });
    signal.addEventListener("abort", abort, { once: true });
    return promise;
  }
  // Close only the verified laptop omp owner; refusals stay typed for the
  // confirmation dialog, while HTTP errors are surfaced by fetchJson.
  async closeOnLaptop(sessionPath: string): Promise<{
    ok: boolean;
    closed?: boolean;
    processExited?: boolean;
    historyPreserved?: boolean;
    error?: string;
    code?: string;
  }> {
    return this.fetchJson("/api/desktop/close", {
      method: "POST",
      body: JSON.stringify({ sessionPath }),
    });
  }

  // ── Per-session settings RPCs (ownership-gated) ───────────────────────
  // Each mirrors packages/coding-agent/src/modes/rpc/rpc-types.ts parameter shapes exactly.
  // set_steering_mode { mode: "all" | "one-at-a-time" }
  async setSteeringMode(
    sessionPath: string,
    mode: "all" | "one-at-a-time",
  ): Promise<void> {
    await this.rpc(sessionPath, "set_steering_mode", { mode });
  }
  // set_follow_up_mode { mode: "all" | "one-at-a-time" }
  async setFollowUpMode(
    sessionPath: string,
    mode: "all" | "one-at-a-time",
  ): Promise<void> {
    await this.rpc(sessionPath, "set_follow_up_mode", { mode });
  }
  // set_interrupt_mode { mode: "immediate" | "wait" }
  async setInterruptMode(
    sessionPath: string,
    mode: "immediate" | "wait",
  ): Promise<void> {
    await this.rpc(sessionPath, "set_interrupt_mode", { mode });
  }
  // set_auto_compaction { enabled: boolean }
  async setAutoCompaction(
    sessionPath: string,
    enabled: boolean,
  ): Promise<void> {
    await this.rpc(sessionPath, "set_auto_compaction", { enabled });
  }
  // set_auto_retry { enabled: boolean }
  async setAutoRetry(sessionPath: string, enabled: boolean): Promise<void> {
    await this.rpc(sessionPath, "set_auto_retry", { enabled });
  }
  // compact { customInstructions?: string }
  async compact(
    sessionPath: string,
    customInstructions?: string,
  ): Promise<unknown> {
    const params: Record<string, unknown> = {};
    if (customInstructions) params.customInstructions = customInstructions;
    return this.rpc(sessionPath, "compact", params);
  }

  /**
   * Save a PDF with the conversation (POST /api/attachment) and return the
   * line that names it in a message: omp's prompts carry text and images
   * only, so the agent reads the file through `local://`.
   */
  async attachDocument(sessionPath: string, file: File, signal?: AbortSignal): Promise<{ name: string; text: string }> {
    const query = new URLSearchParams({ session: sessionPath, name: file.name });
    const { name } = await this.fetchJson<{ name: string }>(`/api/attachment?${query}`, {
      method: "POST", body: file, headers: { "Content-Type": "application/pdf" }, signal,
    });
    return { name, text: `Attached file: [${name}](local://${encodeURIComponent(name)})` };
  }

  // ── Voice calls (src/server/http/call.rs) ──────────────────────────────
  async startCall(sessionPath: string, sdpOffer: string): Promise<{ callId: string; sdpAnswer: string }> {
    return this.fetchJson("/api/call/start", { method: "POST", body: JSON.stringify({ sessionPath, sdpOffer }) });
  }

  async renewCall(sessionPath: string, callId: string): Promise<CallStatusReply> {
    return this.fetchJson("/api/call/renew", { method: "POST", body: JSON.stringify({ sessionPath, callId }) });
  }

  /** `keepalive`: hanging up is often the last thing a closing page does. */
  async endCall(sessionPath: string, callId: string): Promise<void> {
    await this.fetchJson("/api/call/end", { method: "POST", keepalive: true, body: JSON.stringify({ sessionPath, callId }) });
  }

  // ── Transcribe (voice dictation) ───────────────────────────────────────
  // POST /api/transcribe  src/server/http.rs:1715-1740 async fn transcribe(...)
  //   let Some(b64) = body.get("audio").and_then(|v| v.as_str()) else { BAD_REQUEST "audio (base64) required" };
  //   let mime = body.get("mime").and_then(|v| v.as_str()).unwrap_or("audio/webm");
  //   let audio = STANDARD.decode(b64) => 400 "bad base64 audio: {e}";
  //   match state.asr.transcribe(&audio, mime).await {
  //     Ok(t) => ok(json!({"ok":true,"text":t.text,"ms":t.decode_ms,"audioMs":t.audio_ms,"model":t.model})),
  //     Err(e) => ok(json!({"ok":false,"error":e})),
  //   }
  // Request shape is JSON { audio: base64(STANDARD), mime: string } — NOT
  // multipart nor raw body. Response is { ok:true, text, ms, audioMs, model }
  // or { ok:false, error }. See src/server/http.rs:1715-1740.
  private blobToBase64(blob: Blob): Promise<string> {
    let resolve!: (value: string) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the recording."));
    reader.onload = () => {
      const dataUrl = String(reader.result ?? "");
      const comma = dataUrl.indexOf(",");
      if (comma < 0) reject(new Error("Could not encode the recording."));
      else resolve(dataUrl.slice(comma + 1));
    };
    reader.readAsDataURL(blob);
    return promise;
  }

  /**
   * Transcribe a recorded audio blob.
   * The blob's own type is sent as `mime`; audio is base64(STANDARD) in JSON
   * field `audio` — matching src/server/http.rs:1717 `body.get("audio")` exactly.
   */
  async transcribe(blob: Blob, signal?: AbortSignal): Promise<string> {
    if (blob.size === 0) throw new Error("No audio captured — try again.");
    // Build { audio, mime } per src/server/http.rs:1717-1723 — do not guess multipart.
    // Send the blob's real mimeType (Chrome Android: audio/webm;codecs=opus), not a hardcoded string.
    const audio = await this.blobToBase64(blob);
    const mime = blob.type || "audio/webm";
    const data = await this.fetchJson<{
      ok: boolean;
      text?: string;
      error?: string;
    }>("/api/transcribe", {
      method: "POST",
      body: JSON.stringify({ audio, mime }),
      signal,
    });
    if (data.ok !== true) {
      const msg =
        typeof data.error === "string" && data.error.trim()
          ? data.error.trim()
          : "Transcription failed.";
      throw new Error(msg);
    }
    if (typeof data.text === "string") return data.text;
    return "";
  }

  // POST /api/transcribe/warm  src/server/http.rs transcribe_warm → { ok:true, ready }
  // Starts the daemon's speech model loading while the user is still speaking;
  // the daemon keeps it only briefly after dictation because it costs ~1.3 GiB.
  // Best-effort: a failure only means the transcription pays the load itself.
  async warmTranscriber(): Promise<void> {
    try {
      await this.fetchJson("/api/transcribe/warm", { method: "POST" });
    } catch {
      // ignored: /api/transcribe reports any real problem
    }
  }

  // ── Version ──────────────────────────────────────────────────────────
  // GET /api/version  src/server/http/status.rs `version`
  // Exposed for completeness; not in the minimal contract but harmless.

  // ── VAPID / Push ─────────────────────────────────────────────────────
  // GET /api/push/vapid-public-key  src/server/http.rs:2780 .route("/push/vapid-public-key", get(vapid_public_key))
  //                             handler src/server/http.rs:1743 ok(json!({ "ok": true, "publicKey": ... }))
  async vapidPublicKey(): Promise<string> {
    const data = await this.dedupedFetch<{ ok: boolean; publicKey?: string }>(
      "/api/push/vapid-public-key",
    );
    return data.publicKey ?? "";
  }

  // POST /api/push/subscribe  src/server/http.rs:2781 .route("/push/subscribe", post(push_subscribe))
  //                       handler expects { subscription:{ endpoint, keys:{p256dh,auth} } }
  //                `inboxVersion` is sent only when this device's ACTIVE service worker
  //                understands silent notification_state pushes (platform/push.ts); a
  //                daemon never sends them to a subscription that did not say so.
  async pushSubscribe(subscription: unknown, inboxVersion?: number): Promise<void> {
    await this.fetchJson("/api/push/subscribe", {
      method: "POST",
      body: JSON.stringify(inboxVersion === undefined ? { subscription } : { subscription, inboxVersion }),
    });
  }

  // GET /api/notifications: this daemon's bounded notification inbox (any role).
  async notifications(): Promise<unknown> {
    return this.fetchJson("/api/notifications");
  }

  // POST /api/notifications/ack: exact ids, idempotent; control or admin only.
  async ackNotifications(body: { daemonId: string; ids: string[]; state: InboxAckState }): Promise<void> {
    await this.fetchJson("/api/notifications/ack", { method: "POST", body: JSON.stringify(body) });
  }

  // POST /api/push/unsubscribe  src/server/http.rs:2782 .route("/push/unsubscribe", post(push_unsubscribe))
  //                         handler expects { endpoint }
  async pushUnsubscribe(endpoint: string): Promise<void> {
    await this.fetchJson("/api/push/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    });
  }

  // The position rejects a question that already moved on. A complete handoff
  // is transport evidence only, never a receipt from OMP's question callback.
  async answerPane(sessionPath: string, text: string, position?: AskPosition): Promise<{ delivery?: "handoff" | "held"; answered?: number }> {
    return this.fetchJson<{ delivery?: "handoff" | "held"; answered?: number }>("/api/panes/answer", {
      method: "POST",
      body: JSON.stringify({
        sessionPath,
        text,
        ...(position ? { askId: position.id, questionIndex: position.index, optionIndex: position.optionIndex } : {}),
      }),
    });
  }

  /** Everything a chat is asking, also when it is not the one on the screen (src/server/http/dialog.rs `open_asks`). */
  async openAsks(sessionPath: string, signal?: AbortSignal): Promise<{ session: string; requests: unknown[]; asked: AskContent | null }> {
    const data = await this.fetchJson<{ session?: unknown; requests?: unknown; asked?: unknown }>(
      `/api/ask?${new URLSearchParams({ session: sessionPath })}`, { signal: readRequestSignal(signal) });
    return {
      session: typeof data.session === "string" ? data.session : sessionPath,
      requests: Array.isArray(data.requests) ? data.requests : [],
      asked: parseAskContent(data.asked),
    };
  }

  /** A question of the transcript, from the arguments of its `ask` call. */
  async readAsk(args: { html?: unknown; questions?: unknown }, signal?: AbortSignal): Promise<AskContent | null> {
    const data = await this.fetchJson<{ ask?: unknown }>("/api/ask/read", {
      method: "POST", body: JSON.stringify(args), signal: readRequestSignal(signal),
    });
    return parseAskContent(data.ask);
  }

  /** Answer an extension UI dialog directly by requestId + structured response (e.g. one-tap Approve/Deny). */
  async answerDialog(
    sessionPath: string,
    requestId: string,
    response: Record<string, unknown>,
  ): Promise<{ ok: boolean }> {
    return this.fetchJson<{ ok: boolean }>("/api/panes/answer", {
      method: "POST",
      body: JSON.stringify({ sessionPath, requestId, response }),
    });
  }

  /** Clear context in the active session via omp's `clear_context` RPC. */
  async clearContext(sessionPath: string): Promise<void> {
    await this.rpc(sessionPath, "clear_context", {});
  }

  /** Query omp's ghost-text predictive word completion (returns null when cold/unavailable). */
  async predictWord(
    sessionPath: string,
    text: string,
    cursor: number,
    signal?: AbortSignal,
  ): Promise<{ suggestion: string | null; requestId?: string }> {
    const res = await this.fetchJson<{ ok?: boolean; data?: Record<string, unknown> }>(
      "/api/rpc",
      {
        method: "POST",
        signal,
        body: JSON.stringify({
          sessionPath,
          command: "predict_word",
          params: { text, cursor },
        }),
      },
    );
    const data = res.data;
    const raw = typeof data?.suffix === "string" ? data.suffix :
      typeof data?.suggestion === "string"
        ? data.suggestion
        : typeof data?.word === "string"
          ? data.word
          : typeof data?.completion === "string"
            ? data.completion
            : null;
    const suggestion = raw && raw.length > 0 ? raw : null;
    const requestId = typeof data?.requestId === "string" ? data.requestId : undefined;
    return { suggestion, requestId };
  }

  async predictWordFeedback(
    sessionPath: string,
    text: string,
    cursor: number,
    accepted: boolean,
    suggestion: string,
  ): Promise<void> {
    await this.fetchJson("/api/rpc", {
      method: "POST",
      body: JSON.stringify({
        sessionPath,
        command: "predict_word_feedback",
        params: { text, cursor, accepted, suggestion },
      }),
    }).catch(() => undefined);
  }

  /** Fast zero-LLM-cost breakdown of what is occupying this session's context window. */
  async contextBreakdown(sessionPath: string, signal?: AbortSignal): Promise<{
    messageCount: number;
    totalChars: number;
    estimatedTokens: number;
    categories: {
      user: { chars: number; estimatedTokens: number };
      assistant: { chars: number; estimatedTokens: number };
      thinking: { chars: number; estimatedTokens: number };
      toolCalls: { chars: number; estimatedTokens: number };
      toolResults: { chars: number; estimatedTokens: number };
      images: { count: number; bytes: number; estimatedTokens: number };
    };
    topTools: Array<{
      tool: string;
      label: string;
      chars: number;
      estimatedTokens: number;
      entryId: string;
    }>;
  }> {
    const data = await this.fetchJson<{
      ok: boolean;
      breakdown: {
        messageCount: number;
        totalChars: number;
        estimatedTokens: number;
        categories: {
          user: { chars: number; estimatedTokens: number };
          assistant: { chars: number; estimatedTokens: number };
          thinking: { chars: number; estimatedTokens: number };
          toolCalls: { chars: number; estimatedTokens: number };
          toolResults: { chars: number; estimatedTokens: number };
          images: { count: number; bytes: number; estimatedTokens: number };
        };
        topTools: Array<{
          tool: string;
          label: string;
          chars: number;
          estimatedTokens: number;
          entryId: string;
        }>;
      };
    }>(`/api/context/breakdown?${new URLSearchParams({ session: sessionPath })}`, { signal });
    return data.breakdown;
  }
}
export class CommandDeliveryError extends Error {
  override name = "CommandDeliveryError";
  readonly receipt: CommandReceipt;

  constructor(receipt: CommandReceipt) {
    super(receipt.error ?? "The command was rejected");
    this.receipt = receipt;
  }
}

function transientDeliveryError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  return (
    message.includes("network") ||
    message.includes("failed to fetch") ||
    message.includes("load failed") ||
    message.includes("timeout") ||
    message.includes("timed out")
  );
}

/**
 * Durable convenience path for secondary send surfaces (edit/resend,
 * message-actions and model commands). The command is persisted before the
 * first HTTP attempt and retries retain its original commandId.
 */
export async function sendPromptDurably(
  sessionPath: string,
  text: string,
  images: readonly { data: string; mimeType: string }[] = [],
  options: { token?: string; baseUrl?: string; commandId?: string; beforeSave?: BeforeSave; onSaved?: () => void } = {},
): Promise<CommandReceipt> {
  const token = options.token ?? readPairingToken() ?? "";
  const namespace = offlineQueueNamespaceForCredential(token);
  const api = new DaemonApi(token, options.baseUrl);
  let dispatchSessionPath = sessionPath;
  if (options.commandId) {
    const existing = await getQueued(options.commandId, namespace);
    if (!existing)
      throw new Error("This saved command is no longer available.");
    dispatchSessionPath = existing.sessionPath;
    if (!usesNativeOutbox() && existing.state !== "saved") {
      // A missing receipt after handoff is not permission to dispatch again.
      // Status checks never turn an uncertain command back into new work.
      const isCurrent = captureQueueScope(namespace);
      const response = await api.getReceipt(existing);
      if (!response) throw new Error("The server has no receipt. Delivery remains uncertain; nothing was resent.");
      const applied = await applyReceipt(existing, response, namespace, isCurrent);
      if (!applied?.receipt) throw new Error("This saved command is no longer available.");
      const receipt = applied.receipt;
      if (deliveryFailed(receipt)) throw new CommandDeliveryError(receipt);
      return receipt;
    }
  }
  await assertNoPendingEdit(dispatchSessionPath, namespace);
  const retainedImages = options.commandId
    ? await getImages(options.commandId, namespace)
    : [];
  const entry = await enqueue({
    sessionPath,
    text,
    images: options.commandId ? retainedImages : images,
    commandId: options.commandId,
    namespace,
  }, options.beforeSave);
  options.onSaved?.();
  if (usesNativeOutbox()) {
    // Native enqueue has already scheduled delivery. Do not make a saved
    // secondary-surface send look unsaved if a later status request times out.
    const receipt = entry.receipt ?? {
      commandId: entry.commandId, sessionPath, state: entry.state,
      createdAt: entry.createdAt, updatedAt: entry.updatedAt, error: entry.error,
    };
    // A retry of an existing command is not a draft send, so it has no
    // standing to release the composer's save-attempt identity: the composer
    // may still hold this very payload, and a fresh UUID for it would run
    // the message twice. Only the composer, once its drafts are verified
    // cleared, acknowledges the save.
    if (!options.commandId) acknowledgeNativeSave(entry, namespace);
    if (deliveryFailed(receipt)) throw new CommandDeliveryError(receipt);
    return receipt;
  }
  const isCurrent = captureQueueScope(namespace);
  // Pass the very check that authorised the claim. A second GET would
  // open up the same gap between claiming the message and sending it.
  let protocol: Promise<void> | undefined;
  await flush(
    async (queued: QueuedPrompt, signal: AbortSignal) => {
      const queuedImages = await getImages(queued.commandId, namespace);
      return api.prompt(
        queued.sessionPath,
        queued.text,
        queuedImages,
        queued.commandId,
        signal,
        () => assertDispatchCurrent(queued, namespace, isCurrent),
        queued.delivery,
        protocol,
        queued.recoveryIds,
      );
    },
    { isTransient: transientDeliveryError, namespace, isCurrent,
      checkProtocol: () => protocol = api.ensureReceiptProtocol() },
  );
  const updated = await getQueued(entry.commandId, namespace);
  if (updated?.receipt) {
    if (deliveryFailed(updated))
      throw new CommandDeliveryError(updated.receipt);
    return updated.receipt;
  }
  return {
    commandId: entry.commandId,
    sessionPath,
    state: updated?.state === "saved" ? "saved" : "uncertain",
    createdAt: entry.createdAt,
    updatedAt: Date.now(),
    error:
      updated?.state === "saved"
        ? undefined
        : "Delivery could not be confirmed.",
  };
}

export interface StartSessionOptions {
  /** Absolute directory on the computer; must exist (`/api/new` answers 400 "invalid cwd"). */
  cwd: string;
  /** When true, create an isolated sibling Git worktree on a new `pulse/<slug>` branch first. */
  worktree?: boolean;
  /** Resume a failed first-message attempt without creating another session. */
  sessionPath?: string;
  /** What to set instead of omp's defaults. The computer does it before the first turn, and says so in the chat if it cannot. */
  start?: NewChatStart;
  beforeSave?: BeforeSave;
  /** First message; omit to only create (and configure) the session. */
  prompt?: string;
  attachments?: readonly { data: string; mimeType: string }[];
  /** PDFs: saved with the new conversation, then named in its first message. */
  documents?: readonly File[];
  token?: string;
  baseUrl?: string;
}

/**
 * The chat has a name, but its first message is not kept yet: it still belongs
 * to the input surface, which keeps its text and images and tries the same chat
 * again. Once the message is kept, the outbox owns it, and the chat shows what
 * becomes of it.
 */
export class StartSessionError extends Error {
  override name = "StartSessionError";
  readonly sessionPath: string;

  constructor(sessionPath: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.sessionPath = sessionPath;
  }
}

/**
 * New chat from the composer. Resolves to its path as soon as the first message
 * is in the durable outbox, which delivers it like any other: the chat is on
 * screen while the computer starts an agent.
 */
export async function startSession(options: StartSessionOptions): Promise<string> {
  const token = options.token ?? readPairingToken() ?? "";
  const api = new DaemonApi(token, options.baseUrl);
  const { cwd, sessionPath: earlier, worktree } = options;
  const sessionPath = await newChatName(offlineQueueNamespaceForCredential(token)).take(api, cwd, options.start ?? {}, { sessionPath: earlier, worktree });
  let text = options.prompt ?? "";
  try {
    const saved = await Promise.all((options.documents ?? []).map((file) => api.attachDocument(sessionPath, file)));
    text = [text, ...saved.map((document) => document.text)].filter(Boolean).join("\n\n");
  } catch (error) {
    throw new StartSessionError(sessionPath, error);
  }
  const attachments = options.attachments ?? [];
  if (!text && attachments.length === 0) return sessionPath;
  return new Promise((resolve, reject) => {
    sendPromptDurably(sessionPath, text, attachments, {
      token,
      baseUrl: options.baseUrl,
      beforeSave: options.beforeSave,
      onSaved: () => resolve(sessionPath),
      // What fails after that is in the outbox, and shown in the chat.
    }).catch((error: unknown) => reject(new StartSessionError(sessionPath, error)));
  });
}

/** Where `POST /api/desktop/open` put a conversation (src/terminal/handoff.rs `Opened::to_json`). */
export interface LaptopOpened {
  ok: true;
  workspace: { id: string; label: string; created: boolean };
  tab: { id: string; label: string; number?: number | null };
  pane: string;
  /** omp reached its prompt; false while it boots or waits on a dialog there. */
  ready: boolean;
  /** The laptop's extension connected back, so sends go through the laptop. */
  bridged: boolean;
  /** An existing Tern tab was shown instead of starting omp. */
  reused?: true;
}

type LaptopOpenReply = LaptopOpened | { ok: true; queued: true };
type LaptopOpenWatch = { signal: AbortSignal; onQueued: () => void };

/** Which question of a multi-question `ask` an answer is for. */
export interface AskPosition {
  id: string;
  index: number;
  optionIndex?: number;
}

export async function answerPane(
  sessionPath: string,
  text: string,
  position?: AskPosition,
): Promise<{ delivery?: "handoff" | "held"; answered?: number }> {
  const token = readPairingToken() ?? "";
  const api = new DaemonApi(token);
  return api.answerPane(sessionPath, text, position);
}
