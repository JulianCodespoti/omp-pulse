// omp-pulse child helper extension
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import type { AnySetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import { OwnerQueueAccess, type QueueOwner } from "./pulse-queue.ts";
import { applyModelSpeed, loadModelSpeedApi, modelSpeedState, modelTierCapabilities, type ModelSpeedOwner } from "./pulse-model-speed.ts";
import { refreshModels, refreshProviderModels, type ModelRegistryRefresh } from "./pulse-models.ts";
import { registerLibrary } from "./pulse-library.ts";
import { watchQuietRun, type RunOwner } from "./pulse-quiet-run.ts";

/**
 * Phone-only TUI parity for omp children the omp-pulse daemon drives.
 *
 * omp's RPC protocol covers part of each job below, but not what the phone
 * needs from it (checked against omp 19.8.9):
 * - tree moves (`navigate_tree`, 18.13.2) refuse a question that would be asked
 *   again, and leave nothing in the file for a respawned child to continue from
 *   (see GOTO_MARKER);
 * - labels (`set_label`, 18.13.2) are complete: that command is a drop-in for
 *   `/pulse-label`;
 * - `bash` keeps output out of the model's context (`excludeFromContext`,
 *   18.18.1), but does not stream it or run the user's own shell;
 * - plan mode (19.8.3) offers only approve or refine, keeps the session's model
 *   and does not survive a respawn.
 *
 * This file is passed with `-e` ONLY to the daemon's own `--mode rpc-ui`
 * children (src/omp/child.rs), never to the user's terminal omp, and exposes
 * each capability as a slash command the daemon sends as an RPC `prompt`:
 *
 *   /pulse-plan  <reqId> {"enabled":bool}
 *   /pulse-goto  <reqId> {"entryId":string}
 *   /pulse-label <reqId> {"entryId":string,"label":string|null}
 *   /pulse-bash  <reqId> {"command":string,"excludeFromContext"?:bool,"stream"?:string}
 *   /pulse-session-controls <reqId> {}
 *   /pulse-cost-caps <reqId> {"warnCost":number|null,"maxCost":number|null}
 *
 * Extension commands produce no RPC output of their own, so every reply goes
 * back as a fire-and-forget `setStatus` UI frame keyed `omp-pulse:<reqId>`;
 * the daemon intercepts those frames and never forwards them to the phone.
 * A running `/pulse-bash` with a `stream` also sends its output, throttled,
 * as `setStatus` frames keyed `omp-pulse-out:<stream>` (RPC `bash` has no
 * output stream); the daemon re-sends those as `bash_output` events.
 *
 * What is official and what is not:
 * - official: `ctx.navigateTree`, `ctx.sessionManager` (the live
 *   SessionManager: appendLabelChange/appendModeChange/appendCustomEntry),
 *   `ctx.ui.select`, session lifecycle events.
 * - UNOFFICIAL: plan mode and `!!` need the live AgentSession, which no
 *   extension API exposes. It is reached through the host's own module
 *   namespace (`pi.pi.AgentRegistry.global().get(agentId).session`), the
 *   same singleton omp registers every session in. Every access is
 *   feature-detected; a missing method fails that one command with a
 *   sentence the phone shows, never a crash of the agent.
 *   extensions/README.md lists every such surface and what checks it.
 */

const REPLY_KEY_PREFIX = "omp-pulse:";
const OUTPUT_KEY_PREFIX = "omp-pulse-out:";
/** One live-output frame per interval at most. */
const OUTPUT_INTERVAL_MS = 100;
/** Unsent output kept between frames; older text is dropped first. */
const OUTPUT_MAX_PENDING = 64 * 1024;
const DEFAULT_PLAN_FILE = "local://PLAN.md";
/** Custom entry appended after an in-place move; see `goto` below. */
const GOTO_MARKER = "omp-pulse-goto";
const APPROVE = "Approve and run";
const APPROVE_COMPACT = "Approve and compact context";
const APPROVE_FRESH = "Approve with fresh context";
const KEEP_PLANNING = "Keep planning";
const DISCARD = "Discard";
const PLAN_PREVIEW_LINES = 8;

/**
 * omp's plan-mode compaction guidance (prompts/system/plan-mode-compact-instructions.md,
 * 18.8.6), which the TUI's "Approve and compact context" hands the summarizer.
 */
export function planCompactGuidance(planFilePath: string): string {
  return [
    "Prepare to execute approved plan.",
    "",
    "MUST distill plan-mode discussion.",
    "Preserve:",
    "- Plan rationale; explicitly rejected alternatives.",
    "- Key decisions; driving constraints.",
    "- Discovered files, symbols, code paths executor needs.",
    "- User preferences expressed during planning.",
    "",
    "Drop:",
    "- Tool-call noise (file reads, searches) if result captured in plan or plan-mode discussion.",
    "- Superseded plan drafts.",
    "- Context restated in plan file.",
    "",
    `Approved plan file: \`${planFilePath}\`; authoritative source of truth. MUST preserve this durable path; the plan body is re-inlined for the executor after compaction, so NEVER restate it in the summary.`,
  ].join("\n");
}

/** A running command's live-output batcher (see `liveOutput`). */
export type LiveOutput = { push: (chunk: string) => void; stop: () => void };

/**
 * Batches a running command's output chunks into at most one `emit` per
 * `intervalMs`, keeping only the newest `maxPending` characters a slow
 * interval collects. `stop()` drops what is unsent and emits nothing more:
 * the command's reply carries the whole output.
 */
export function liveOutput(
  emit: (text: string) => void,
  intervalMs = OUTPUT_INTERVAL_MS,
  maxPending = OUTPUT_MAX_PENDING,
): LiveOutput {
  let pending = "";
  let scheduled = false;
  let stopped = false;
  const flush = () => {
    scheduled = false;
    if (stopped || !pending) return;
    const text = pending;
    pending = "";
    emit(text);
  };
  return {
    push(chunk) {
      if (stopped || !chunk) return;
      pending += chunk;
      if (pending.length > maxPending) pending = pending.slice(pending.length - maxPending);
      if (scheduled) return;
      scheduled = true;
      setTimeout(flush, intervalMs);
    },
    stop() {
      stopped = true;
      pending = "";
    },
  };
}

type Reply = Record<string, unknown>;
type Ui = ExtensionContext["ui"];

type PlanState = { enabled: boolean; planFilePath: string; workflow?: string; reentry?: boolean };
type ToolSelection = { enabled: string[]; mounted: string[] };
type ToolPresentation = ToolSelection & { registered: readonly string[] };

type AskInput = { html: string } | { questions: unknown[] };
type AskResult = { content: unknown[]; details?: Record<string, unknown>; isError?: boolean };
type TreeOptions = {
  summarize: boolean;
  customInstructions?: string;
  allowAskReopen?: boolean;
  reanswerAskResult?: AskResult;
  requireIdle?: boolean;
};
type TreeResult = {
  cancelled: boolean;
  aborted?: boolean;
  editorText?: string;
  /** `html` since omp 18.18.3 (one form); `questions` before it. */
  reopenAsk?: { toolCallId: string; questions?: unknown[]; html?: string };
  askReanswerCommitted?: boolean;
};
/** The AgentSession surface this file uses. All of it is internal. */
type LiveSession = QueueOwner & ModelSpeedOwner & RunOwner & {
  runEphemeralTurn?: (options: {
    purpose: "composer-prediction"; promptText: string; signal: AbortSignal; minimizeEffort: true;
  }) => Promise<unknown>;
  waitForSessionTransition?: () => Promise<void>;
  queuedMessageCount?: number;
  subscribe?: (listener: (event: { type: string }) => void) => () => void;
  newSession?: (options?: { parentSession?: string; sessionDir?: string }) => Promise<boolean>;
  switchSession?: (path: string) => Promise<boolean>;
  prompt?: (text: string, options: { synthetic: true }) => Promise<void>;
  markPlanReferenceSent?: () => void;
  markPlanInternalAbortPending?: () => void;
  clearPlanInternalAbortPending?: () => void;
  model?: PlanModel;
  configuredThinkingLevel?: () => string | undefined;
  isFastModeEnabled?: () => boolean;
  isUltrafastModeEnabled?: () => boolean;
  resolveRoleModelWithThinking?: (role: string) => { model?: PlanModel; thinkingLevel?: string; explicitThinkingLevel?: boolean };
  setModelTemporary?: (model: PlanModel, thinkingLevel?: string) => Promise<void>;
  setThinkingLevel?: (level: string | undefined) => unknown;
  getRoleModelCycle?: (roles: string[]) => { models: PlanRoleModel[]; currentIndex: number } | undefined;
  applyRoleModel?: (choice: PlanRoleModel) => Promise<void>;
  costGate?: { readonly spent: number; readonly blocked?: boolean };
  isAdvisorEnabled?: () => boolean;
  formatAdvisorStatus?: () => string;
  getPrewalkState?: () => { target: PlanModel } | undefined;
  setActiveToolPresentation?: (enabled: string[], mounted: string[]) => Promise<void>;
  settings?: {
    rawValue?: (setting: { segments: string[]; definition: object }) => unknown;
    setProjectModelRole?: (role: string, modelId: string) => void;
    clearProjectModelRole?: (role: string) => void;
    flush?: () => Promise<void>;
  };
  scopedModels?: ReadonlyArray<{ model: PlanModel }>;
  getAvailableModels?: () => PlanModel[];
  modelRegistry?: ModelRegistryRefresh & { getAvailable?: () => PlanModel[] };
  resolveModelMention?: (selector: string) => { selector: string; name: string } | undefined;
  findMentionableModel?: (selector: string) => unknown;
  navigateTree?: (entryId: string, options: TreeOptions) => Promise<TreeResult>;
  abortBranchSummary?: () => void;
  buildAskReanswerContext?: (ui: Ui) => unknown;
  resumeAfterAskReanswer?: () => void;
  getPlanModeState?: () => PlanState | undefined;
  setPlanModeState?: (state: PlanState | undefined) => void;
  setPlanProposalHandler?: (handler: ((title: string) => Promise<unknown>) | null) => void;
  preparePlanForReview?: (title: string) => Promise<{ details?: { planFilePath?: string; title?: string } }>;
  getPlanReferencePath?: () => string;
  setPlanReferencePath?: (path: string) => void;
  getEnabledToolNames?: () => string[];
  getAllToolNames?: () => string[];
  getMountedToolCommandNames?: () => string[];
  getMountedXdevToolNames?: () => string[];
  hasBuiltInTool?: (name: string) => boolean;
  setActiveToolsByName?: (names: string[]) => Promise<void>;
  restoreNonMCPToolPresentation?: (enabled: string[], mounted: string[], registered: readonly string[]) => Promise<void>;
  sendPlanModeContext?: (options: { deliverAs: "steer" }) => Promise<void>;
  runModeExitTeardown?: (teardown: () => Promise<void>) => Promise<void>;
  withQueueDrainPaused?: (teardown: () => Promise<void>) => Promise<void>;
  abort?: (options?: { reason?: string }) => Promise<void>;
  getGoalModeState?: () => { enabled?: boolean } | undefined;
  getVibeModeState?: () => { enabled?: boolean } | undefined;
  promptTemplates?: ReadonlyArray<{ name: string; description?: string }>;
  executeBash?: (
    command: string,
    onChunk?: (chunk: string) => void,
    options?: { excludeFromContext?: boolean; useUserShell?: boolean },
  ) => Promise<unknown>;
};

/** The journal fields used to identify a historical ask. */
type Entry = {
  parentId?: string | null;
  type?: string;
  message?: { role?: string; content?: unknown; toolName?: string; toolCallId?: string };
};

/** The SessionManager surface this file uses (typed read-only upstream). */
type Manager = {
  getEntry?: (id: string) => Entry | undefined;
  appendLabelChange?: (targetId: string, label: string | undefined) => string;
  appendModeChange?: (mode: string, data?: Record<string, unknown>) => string;
  appendCustomEntry?: (customType: string, data?: unknown) => string;
  buildSessionContext?: () => { mode?: string; modeData?: Record<string, unknown>; models?: Record<string, unknown> };
  getArtifactsDir?: () => string | null | undefined;
  getCwd?: () => string;
  getSessionFile?: () => string | undefined;
  flush?: () => Promise<void>;
};

class PhoneError extends Error { }

type PlanModel = NonNullable<ExtensionContext["model"]>;
type PlanModelState = { model: PlanModel; thinkingLevel: string | undefined };
type PlanRoleModel = { role: string; model: PlanModel; thinkingLevel?: string; explicitThinkingLevel?: boolean };
/** An own thinkingLevel restores even undefined; an absent property does not override reasoning. */
type PendingPlanModel = { model: PlanModel; thinkingLevel?: string | undefined; role?: PlanRoleModel; restoreBeforeRole?: PlanModelState };
/** Retain the journal entry even when this owner cannot resolve its original model. */
type PrePlanRecord = { identity: string; thinkingLevel?: string };

/** Per-session plan bookkeeping the session itself does not keep. */
type PlanMemory = {
  saved?: ToolPresentation;
  original?: PlanModelState;
  prePlan?: PrePlanRecord;
  pending?: PendingPlanModel;
  entered: boolean;
};

/** The members of the host's module namespace (`pi.pi`) this file reads. */
type HostNamespace = {
  AgentRegistry?: { global?: () => { get?: (id: string) => { session?: unknown } | undefined } };
  USER_INTERRUPT_LABEL?: string;
  VERSION?: string;
  /** omp < 18.18.3; replaced by `recoverAskHtml` when `ask` became one HTML form. */
  recoverAskQuestions?: (args: unknown) => unknown[] | undefined;
  recoverAskHtml?: (args: unknown) => string | undefined;
  AskTool?: new (session: {
    cwd: string;
    hasUI: true;
    settings: NonNullable<LiveSession["settings"]>;
    getSessionFile: () => string | null;
    getSessionSpawns: () => null;
    getPlanModeState: () => PlanState | undefined;
    getActiveModel: () => PlanModel | undefined;
    modelRegistry: LiveSession["modelRegistry"];
  }) => {
    execute: (id: string, args: AskInput, signal: AbortSignal | undefined, update: undefined, context: unknown) => Promise<AskResult>;
  };
};

type AskRecovery = { kind: "native" } | { kind: "converted"; html: string };

function originalAskArguments(sm: Manager, entry: Entry): unknown {
  const callId = entry.message?.toolCallId;
  if (!callId) return undefined;
  const seen = new Set<string>();
  for (let parent = entry.parentId; parent && !seen.has(parent);) {
    seen.add(parent);
    const ancestor = sm.getEntry?.(parent);
    if (!ancestor) break;
    if (ancestor.type === "message" && ancestor.message?.role === "user") break;
    if (ancestor.type === "message" && ancestor.message?.role === "assistant") {
      const content = ancestor.message.content;
      if (!Array.isArray(content)) break;
      return content.find((part: unknown): part is { arguments: unknown } =>
        !!part && typeof part === "object" && "type" in part && part.type === "toolCall" &&
        "id" in part && part.id === callId && "name" in part && part.name === "ask" && "arguments" in part)?.arguments;
    }
    parent = ancestor.parentId;
  }
  return undefined;
}

const htmlEntities: Readonly<Record<string, string>> = {
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
};
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (character) => htmlEntities[character] ?? character);

/** Match v19.1's legacyQuestionsHtml for hosts whose ask accepts only HTML. */
function legacyQuestionsHtml(questions: unknown[]): string | undefined {
  if (!questions.length) return undefined;
  const fields: string[] = [];
  for (const [index, question] of questions.entries()) {
    if (!question || typeof question !== "object" || !("question" in question) || typeof question.question !== "string") return undefined;
    const id = "id" in question ? question.id : undefined;
    const name = escapeHtml(typeof id === "string" && id ? id : `q${index + 1}`);
    const type = "multi" in question && question.multi === true ? "checkbox" : "radio";
    const options = "options" in question && Array.isArray(question.options) ? question.options : [];
    const recommended = "recommended" in question ? question.recommended : undefined;
    const controls: string[] = [];
    for (const [optionIndex, option] of options.entries()) {
      const label = option && typeof option === "object" && "label" in option ? option.label : option;
      if (typeof label !== "string") return undefined;
      const text = escapeHtml(label);
      const description = option && typeof option === "object" && "description" in option && typeof option.description === "string"
        ? ` — ${escapeHtml(option.description)}` : "";
      const checked = recommended === optionIndex ? " checked" : "";
      controls.push(`<label><input type="${type}" name="${name}" value="${text}"${checked}> ${text}${description}</label>`);
    }
    const control = controls.length ? controls.join("") : `<textarea name="${name}"></textarea>`;
    fields.push(`<fieldset><legend>${escapeHtml(question.question)}</legend>${control}</fieldset>`);
  }
  return `<form>${fields.join("")}</form>`;
}

function recoverHistoricalAsk(host: HostNamespace, input: unknown): AskRecovery | undefined {
  if (host.recoverAskHtml) {
    if (host.recoverAskHtml(input)) return { kind: "native" };
    if (!input || typeof input !== "object" || !("questions" in input) || !Array.isArray(input.questions)) return undefined;
    const html = legacyQuestionsHtml(input.questions);
    return html ? { kind: "converted", html } : undefined;
  }
  if (host.recoverAskQuestions?.(input)?.length) return { kind: "native" };
  return undefined;
}

const ROUTED_HOSTS = [
  { provider: "vercel-ai-gateway", endpoint: "ai-gateway.vercel.sh", routing: "vercelGatewayRouting" },
  { provider: "openrouter", endpoint: "openrouter.ai", routing: "openRouterRouting" },
] as const;

const matchesHost = (model: PlanModel, host: typeof ROUTED_HOSTS[number]): boolean =>
  model.provider === host.provider || model.baseUrl?.toLowerCase().includes(host.endpoint) === true;

function upstreamPin(model: PlanModel): string | undefined {
  const compat = model.compat;
  if (!compat || typeof compat !== "object") return undefined;
  for (const host of ROUTED_HOSTS) {
    if (!matchesHost(model, host) || !(host.routing in compat)) continue;
    const only: unknown = Reflect.get(compat, host.routing)?.only;
    return Array.isArray(only) && only.length === 1 && typeof only[0] === "string" && only[0] !== "" ? only[0] : undefined;
  }
  return undefined;
}

/** The `provider/id[@upstream]` identity written by omp to the plan journal. */
function planModelIdentity(model: PlanModel): string {
  const upstream = upstreamPin(model);
  return `${model.provider}/${model.id}${upstream ? `@${upstream}` : ""}`;
}

const UPSTREAM_SLUG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;
const THINKING_LEVELS = ["inherit", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

function planThinkingLevel(value: string | undefined): string | undefined {
  if (value === undefined || value === "auto" || THINKING_LEVELS.includes(value)) return value;
  if (value.length < 2) return undefined;
  const matches = THINKING_LEVELS.filter((level) => level.startsWith(value));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Rebuild a native journal identity, not a fuzzy model selector or a reasoning override. */
function resolvePlanModel(session: LiveSession, identity: string): PlanModel | undefined {
  let available: PlanModel[] | undefined;
  const find = (matches: (model: PlanModel) => boolean): PlanModel | undefined =>
    session.scopedModels?.find(({ model }) => matches(model))?.model ??
    (available ??= session.modelRegistry?.getAvailable?.() ?? []).find(matches);
  const literal = find((model) => planModelIdentity(model) === identity);
  if (literal) return literal;
  // Routing follows any OpenRouter `:route`. Match literal catalog IDs first:
  // ordinary model IDs can contain `@` or `:`.
  const at = identity.lastIndexOf("@");
  const suffix = at > 0 ? identity.slice(at + 1) : "";
  const upstream = UPSTREAM_SLUG.test(suffix) ? suffix : undefined;
  const selector = upstream ? identity.slice(0, at) : identity;
  let model = upstream ? find((row) => `${row.provider}/${row.id}` === selector) : undefined;
  if (!model && selector.startsWith("openrouter/")) {
    const id = selector.slice("openrouter/".length);
    const colon = id.lastIndexOf(":");
    const route = colon === -1 ? "" : id.slice(colon + 1).trim();
    if (route && !planThinkingLevel(route)) {
      const baseId = id.slice(0, colon);
      const base = find((row) => row.provider === "openrouter" && row.id === baseId);
      if (base) model = { ...base, id, ...(base.name === base.id ? { name: id } : {}) };
    }
  }
  if (upstream && model) {
    const base = model;
    const host = ROUTED_HOSTS.find((candidate) => matchesHost(base, candidate));
    if (!host) return undefined;
    const routing = { only: [upstream] };
    model = {
      ...base,
      compat: { ...base.compat, [host.routing]: routing },
      compatConfig: { ...base.compatConfig, [host.routing]: routing },
    };
  }
  return model && planModelIdentity(model) === identity ? model : undefined;
}

function planJournalData(planFilePath: string, prePlan: PrePlanRecord | undefined): Record<string, unknown> {
  if (!prePlan) return { planFilePath };
  return {
    planFilePath,
    prePlanModelIdentity: prePlan.identity,
    ...(prePlan.thinkingLevel !== undefined ? { prePlanThinkingLevel: prePlan.thinkingLevel } : {}),
  };
}

const planModeAllowed = (session: LiveSession): boolean =>
  session.settings?.rawValue?.({ segments: ["plan", "enabled"], definition: {} }) !== false;

/**
 * Native AgentSession expands the first template with a matching name.
 * Keep discovery metadata only; template bodies remain with OMP.
 */
export function commandTemplates(session: Pick<LiveSession, "promptTemplates">): Reply[] {
  if (!Array.isArray(session.promptTemplates)) {
    throw new PhoneError("This omp version can't list prompt templates from the phone.");
  }
  const seen = new Set<string>();
  return session.promptTemplates.filter(template => {
    if (!template.name || seen.has(template.name)) return false;
    seen.add(template.name);
    return true;
  }).map(template => ({
    name: template.name,
    description: template.description,
    input: { hint: "arguments" },
    source: "prompt",
  }));
}

/** Removal is already committed: fit its receipt without losing recovered text. */
export function fitQueueRemovalReply(reply: Reply, reqId: string, maxBytes = 64 * 1024 * 1024): Reply {
  if (!Array.isArray(reply.images) || reply.images.length === 0) return reply;
  // setStatus JSON-encodes the reply string again. Account for that outer
  // envelope and conservatively reserve a 64-character native event id.
  const envelope = JSON.stringify({
    type: "extension_ui_request", id: "9".repeat(64), method: "setStatus",
    statusKey: `${REPLY_KEY_PREFIX}${reqId}`, statusText: JSON.stringify(reply),
  });
  if (Buffer.byteLength(envelope, "utf8") <= maxBytes) return reply;
  const { images: _images, ...textReply } = reply;
  return { ...textReply, imagesDropped: true };
}

const READ_ONLY_CONTROLS: Record<string, true> = {
  "pulse-prompt-config": true,
  "pulse-session-controls": true,
  "pulse-model-mention-choices": true,
  "pulse-model-speed-catalogue": true,
  "pulse-refresh-models": true,
  "pulse-command-templates": true,
  "pulse-queue-state": true,
};

type LoadSettingHandles = () => Promise<{ lookup: (id: string) => AnySetting | undefined }>;
// Resolve inside the injected omp host. Standalone Node extension tests supply a fixture registry.
const loadSettingHandles: LoadSettingHandles = () => import("@oh-my-pi/pi-coding-agent/config/registry");

function validUsd(value: unknown): value is number | null {
  return value === null || typeof value === "number" && Number.isFinite(value) && value > 0;
}

function capState(session: LiveSession, settings: Settings, warn: AnySetting | undefined, max: AnySetting | undefined) {
  const spent = session.costGate?.spent;
  if (!warn || !max || typeof spent !== "number" || !Number.isFinite(spent) || spent < 0) return undefined;
  return { spent, warnCost: warn.get(settings) ?? null, maxCost: max.get(settings) ?? null };
}

const RICH_REPLIES = `# Reply formatting
The user reads this conversation on a phone that draws rich blocks: \`:::name Title\` on its own line, Markdown inside, \`:::\` on its own line to close. Start both at the margin, never inside a list. To nest, give the outer block more colons.
- \`note\`, \`tip\`, \`important\`, \`warning\`, \`caution\`, \`insight\`: a callout for what the reader must not miss. At most one or two in a reply.
- \`stats\`: a list, each item \`value · label\` or \`before → after · label\`. For a few headline measurements.
- \`steps\`: a list, each item starting \`✓\`, \`✗\` or \`○\`. For what was done or checked.
- \`details\`: folded evidence that would bury the answer.
- \`tabs\` holding \`tab Label\`, \`cards\` holding \`card Title\`: alternatives, options.
Tables of numbers draw as charts: one figure per cell with its unit, no remarks in the cell.
Use blocks only where they make the answer quicker to read. Most replies need none.`;

export default function ompPulseChild(pi: ExtensionAPI, loadHandles = loadSettingHandles, loadSpeed = loadModelSpeedApi): void {
  registerLibrary(pi, process.env.OMP_PULSE_LIBRARY_DIR ?? "");
  // Hidden jobs have no composer. Predicting a reply after each draft sent
  // the full evidence to the provider twice and doubled replay requests.
  const jobRun = /[\\/]\.pulse-jobs[\\/]/.test(process.env.OMP_PULSE_DIRECTOR_SESSION ?? "");
  pi.on("retry_fallback_applied", (event, ctx) => {
    // Native OMP records the model switch but not the recovery explanation.
    // Keep a non-prompt journal entry so returning readers can explain it.
    pi.appendEntry("omp-pulse-model-fallback", event);
    publishModelState(ctx, liveSession(ctx));
  });

  const planMemory = new WeakMap<object, PlanMemory>();
  const queueAccess = new OwnerQueueAccess();
  let unsubscribeQueue: (() => void) | undefined;
  // The proposal handler runs inside a tool call, long after the command
  // that armed plan mode returned; it asks the phone through the newest UI
  // context any handler has seen (rpc-mode hands every context the same one).
  let ui: Ui | undefined;
  let nextDialogScope = 0;
  const scopedDialog = async <T>(ask: Ui, open: () => Promise<T>): Promise<T> => {
    const scope = String(++nextDialogScope);
    // RPC emits the select request synchronously before its promise yields.
    // These private markers therefore bind its exact native ID, not a later
    // command/turn heuristic, and completion is actual callback settlement.
    ask.setStatus("omp-pulse-dialog-scope", JSON.stringify({ phase: "begin", scope }));
    try { return await open(); }
    finally { ask.setStatus("omp-pulse-dialog-scope", JSON.stringify({ phase: "end", scope })); }
  };
  // "Approve and compact context" approved inside the propose tool call; the
  // compaction must wait until that turn ends (compacting mid-turn would abort
  // the very tool call delivering the approval).
  let compactAfterTurn: { session: LiveSession; path: string; execution?: PlanRoleModel; stopped?: Promise<boolean> } | undefined;
  let runAfterTurn: {
    session: LiveSession; ctx: ExtensionContext; path: string;
    execution?: PlanRoleModel; original?: PlanModelState; stopped?: Promise<boolean>;
  } | undefined;
  let freshAfterTurn: {
    session: LiveSession; ctx: ExtensionContext; path: string; source: string;
    content: string; execution?: PlanRoleModel; original: PlanModelState;
    tools: ToolPresentation; state: PlanState;
    stopped?: Promise<boolean>;
  } | undefined;
  let freshTransition = false;
  let lifecycle = 0;
  let activePlanSession: LiveSession | undefined;
  let treeMoveAbort: AbortController | undefined;
  let capOverrides: {
    sessionId: string; settings: Settings; warn: unknown; max: unknown; restore: () => void;
  } | undefined;

  const restoreCapsOnRebind = (context: ExtensionContext): void => {
    const previous = capOverrides;
    if (!previous || previous.sessionId === context.sessionManager.getSessionId()) return;
    // Overrides live on the owner’s Settings instance, which may survive
    // /new or /resume. Restore only what Pulse replaced before serving B.
    capOverrides = undefined;
    previous.restore();
  };

  // `pi.pi` is typed as the whole package namespace; only these members are
  // used, and each is feature-detected before use.
  const api = pi as unknown as { pi?: HostNamespace };
  const host = api.pi;

  const liveSession = (ctx: ExtensionContext): LiveSession => {
    const id = ctx.agent?.id ?? "Main";
    let session: unknown;
    try {
      session = host?.AgentRegistry?.global?.()?.get?.(id)?.session;
    } catch {
      session = undefined;
    }
    if (!session || typeof session !== "object") {
      throw new PhoneError("This omp version can't do that from the phone yet.");
    }
    return session as LiveSession;
  };

  const publishModelState = (ctx: ExtensionContext, session: LiveSession): void => {
    if (!session.configuredThinkingLevel) return;
    const branch = ctx.sessionManager.getBranch?.();
    let modelFallback: Record<string, unknown> | null | undefined;
    if (branch) {
      modelFallback = null;
      for (let i = branch.length - 1; i >= 0; i--) {
        const entry = branch[i];
        if (entry.type === "reset_boundary") break;
        if (entry.type !== "custom" || entry.customType !== "omp-pulse-model-fallback"
          || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
        const at = Date.parse(entry.timestamp);
        modelFallback = { ...entry.data, entryId: entry.id, ...(Number.isFinite(at) ? { at } : {}) };
        break;
      }
    }
    // A restored Auto selector may not emit a thinking change. The owner's
    // branch view also recovers reasons older than a bounded daemon index.
    ctx.ui.setStatus("omp-pulse-thinking", JSON.stringify({
      configuredThinkingLevel: session.configuredThinkingLevel() ?? "",
      ...(modelFallback !== undefined ? { modelFallback } : {}),
    }));
  };

  const watchOwnerState = (ctx: ExtensionContext, session: LiveSession, generation: number): void => {
    // Session-switch hooks run before omp restores the destination thinking
    // selector. Wait outside the hook so the transition can finish.
    if (session.waitForSessionTransition) {
      void session.waitForSessionTransition().then(() => {
        if (generation === lifecycle) publishModelState(ctx, session);
      }).catch((error: unknown) => {
        if (generation === lifecycle) ctx.ui.notify(`Could not read restored thinking level: ${String(error)}`, "warning");
      });
    } else {
      publishModelState(ctx, session);
    }
    const publishQueue = (snapshot = queueAccess.snapshot(session)): void => {
      if (snapshot) ctx.ui.setStatus("omp-pulse-queue", JSON.stringify(snapshot));
    };
    const active = () => generation === lifecycle;
    unsubscribeQueue?.();
    queueAccess.forgetWithdrawals();
    unsubscribeQueue = queueAccess.observeDeliveries(session, publishQueue, active) ?? session.subscribe?.(event => {
      if (event.type === "queue_update") queueAccess.afterMutation(() => {
        if (active()) publishQueue();
      });
    });
    publishQueue();
  };

  const requireMethods = <K extends keyof LiveSession>(session: LiveSession, ...names: K[]): void => {
    for (const name of names) {
      if (typeof session[name] !== "function") {
        throw new PhoneError("This omp version can't do that from the phone yet.");
      }
    }
  };

  const selectedTools = (session: LiveSession): ToolSelection => {
    const getMounted = session.getMountedToolCommandNames ?? session.getMountedXdevToolNames;
    if (typeof getMounted !== "function") {
      throw new PhoneError("This omp version can't do that from the phone yet.");
    }
    return { enabled: session.getEnabledToolNames!(), mounted: getMounted.call(session) };
  };

  const snapshotTools = (session: LiveSession, tools: ToolSelection): ToolPresentation => ({
    enabled: tools.enabled.filter((name) => !name.startsWith("mcp__")),
    mounted: tools.mounted.filter((name) => !name.startsWith("mcp__")),
    // The full registry distinguishes late extension tools, which should stay
    // active, from existing tools that were enabled only during planning.
    registered: session.getAllToolNames!(),
  });

  const restoreTools = (session: LiveSession, tools: ToolPresentation, purpose: "exit" | "approval"): Promise<void> => {
    // Even when `read` was disabled, an execution turn must be able to open
    // the approved artifact after the inline plan falls out of context.
    const enabled = purpose === "approval" && !tools.enabled.includes("read") ? [...tools.enabled, "read"] : tools.enabled;
    return session.restoreNonMCPToolPresentation!(enabled, tools.mounted, tools.registered);
  };

  // abort() stops the native loop synchronously, before its first await.
  // Do not await it inside the proposal tool (it waits for that tool to
  // settle), but do await its cleanup before changing models or prompting.
  const stopForApproval = (session: LiveSession, ask: Ui, cancel: () => void): Promise<boolean> => {
    session.markPlanInternalAbortPending!();
    return session.abort!().then(
      () => true,
      (error: unknown) => {
        cancel();
        ask.notify(`Could not stop planning for approval: ${String(error)}`, "warning");
        return false;
      },
    ).finally(() => session.clearPlanInternalAbortPending!());
  };

  const manager = (ctx: ExtensionContext): Manager => ctx.sessionManager as unknown as Manager;

  const memoryFor = (session: LiveSession): PlanMemory => {
    let memory = planMemory.get(session);
    if (!memory) {
      memory = { entered: false };
      planMemory.set(session, memory);
    }
    return memory;
  };

  const planEnabled = (session: LiveSession): boolean => session.getPlanModeState?.()?.enabled === true;

  /** Read a plan file for the approval preview; best effort, never throws. */
  const readPlan = async (ctx: ExtensionContext, planFilePath: string): Promise<string | null> => {
    const sm = manager(ctx);
    let file: string | undefined;
    if (planFilePath.startsWith("local://")) {
      // omp's local:// root is `<artifacts>/local` (internal-urls
      // resolveLocalRoot); without an artifacts dir the preview is skipped.
      const artifacts = sm.getArtifactsDir?.();
      if (artifacts) file = join(artifacts, "local", planFilePath.slice("local://".length));
    } else if (!planFilePath.includes("://")) {
      file = isAbsolute(planFilePath) ? planFilePath : join(sm.getCwd?.() ?? ctx.cwd, planFilePath);
    }
    if (!file) return null;
    try {
      return await readFile(file, "utf8");
    } catch {
      return null;
    }
  };

  const planPreview = (content: string | null): string => {
    if (!content) return "";
    const lines = content.split("\n").filter((line) => line.trim() !== "");
    const head = lines.slice(0, PLAN_PREVIEW_LINES).join("\n");
    return lines.length > PLAN_PREVIEW_LINES ? `${head}\n…` : head;
  };

  const sameModel = (a: PlanModel | undefined, b: PlanModel): boolean =>
    a === b || (a !== undefined && a.provider === b.provider && a.id === b.id && upstreamPin(a) === upstreamPin(b));

  const modelState = (session: LiveSession): PlanModelState | undefined =>
    session.model ? { model: session.model, thinkingLevel: session.configuredThinkingLevel!() } : undefined;

  const applyModel = async (session: LiveSession, target: PendingPlanModel): Promise<void> => {
    const memory = memoryFor(session);
    if (target.role) {
      if (session.isStreaming) {
        memory.pending = target;
        return;
      }
      if (target.restoreBeforeRole) await applyModel(session, target.restoreBeforeRole);
      await session.applyRoleModel!(target.role);
    } else if (sameModel(session.model, target.model)) {
      if ("thinkingLevel" in target) session.setThinkingLevel!(target.thinkingLevel);
    } else if (session.isStreaming) {
      memory.pending = target;
      return;
    } else {
      await session.setModelTemporary!(target.model, target.thinkingLevel);
      // Native setModelTemporary(undefined) preserves/re-resolves reasoning; only
      // setThinkingLevel(undefined) actually restores the saved unset setting.
      if ("thinkingLevel" in target && target.thinkingLevel === undefined) session.setThinkingLevel!(undefined);
    }
    memory.pending = undefined;
  };

  /** Native exit is transactional: failed tool/model restoration keeps planning usable. */
  const tearDown = async (
    ctx: ExtensionContext,
    session: LiveSession,
    persist: boolean,
    options: { deferModelRestore?: boolean; preserveRestoredModel?: boolean; approvedPlanFilePath?: string } = {},
  ): Promise<void> => {
    const memory = memoryFor(session);
    const state = session.getPlanModeState?.();
    const currentModel = modelState(session);
    const tools = selectedTools(session);
    const pending = memory.pending;
    session.setPlanModeState!(undefined);
    try {
      if (memory.saved) {
        await restoreTools(session, memory.saved, options.approvedPlanFilePath ? "approval" : "exit");
      }
      memory.pending = undefined;
      if (memory.original && !options.deferModelRestore && !options.preserveRestoredModel) {
        await applyModel(session, memory.original);
      }
    } catch (error) {
      session.setPlanModeState!(state);
      memory.pending = pending;
      if (currentModel && (!sameModel(session.model, currentModel.model) ||
        session.configuredThinkingLevel!() !== currentModel.thinkingLevel)) {
        try { await applyModel(session, currentModel); } catch (rollbackError) {
          (ui ?? ctx.ui).notify(`Could not restore planning model: ${String(rollbackError)}`, "warning");
        }
      }
      try { await session.setActiveToolPresentation!(tools.enabled, tools.mounted); } catch (rollbackError) {
        (ui ?? ctx.ui).notify(`Could not restore planning tools: ${String(rollbackError)}`, "warning");
      }
      throw error;
    }
    session.setPlanProposalHandler!(null);
    memory.saved = undefined;
    memory.prePlan = undefined;
    if (!options.deferModelRestore) memory.original = undefined;
    if (persist) {
      const path = options.approvedPlanFilePath;
      if (path) session.setPlanReferencePath!(path);
      manager(ctx).appendModeChange?.("none", path ? { approvedPlanFilePath: path } : undefined);
      await manager(ctx).flush?.().catch(() => undefined);
    }
  };

  const executionChoices = (session: LiveSession): PlanRoleModel[] => {
    requireMethods(session, "getRoleModelCycle", "applyRoleModel");
    if (typeof session.settings?.rawValue !== "function") {
      throw new PhoneError("Planning model configuration is unavailable in this omp version.");
    }
    // cfgCycleOrder is not exported by the 18.8.6 SDK. Read its actual setting;
    // only the registered role-order default is mirrored, never model choices.
    const configured = session.settings.rawValue({ segments: ["cycleOrder"], definition: {} });
    const roles = configured === undefined ? ["smol", "default", "slow"] : configured;
    if (!Array.isArray(roles) || !roles.every((role): role is string => typeof role === "string")) {
      throw new PhoneError("The configured model cycle order is invalid.");
    }
    const cycle = session.getRoleModelCycle!(roles);
    if (!cycle || cycle.models.length <= 1) return [];
    const preferred = cycle.models.findIndex((choice) => choice.role === "default");
    const index = preferred >= 0 ? preferred : cycle.currentIndex;
    return [...cycle.models.slice(index), ...cycle.models.slice(0, index)];
  };

  const chooseExecution = async (session: LiveSession, ask: Ui): Promise<PlanRoleModel | null | undefined> => {
    const choices = executionChoices(session);
    if (!choices.length) return undefined;
    const labels = choices.map((choice) =>
      `${choice.role}: ${choice.model.name || choice.model.id}${choice.explicitThinkingLevel && choice.thinkingLevel !== undefined ? ` (${choice.thinkingLevel})` : ""}`);
    const selected = await scopedDialog(ask, () => ask.select("Continue with execution model", labels));
    const index = labels.indexOf(selected ?? "");
    if (index < 0) return null;
    const choice = choices[index];
    const original = memoryFor(session).original;
    // The native default-role preference doesn't override the saved reasoning
    // unless that role explicitly configures a different thinking level.
    if (original && sameModel(original.model, choice.model) &&
      (!choice.explicitThinkingLevel || choice.thinkingLevel === original.thinkingLevel)) return undefined;
    return choice;
  };

  const applyExecution = async (session: LiveSession, execution: PlanRoleModel | undefined, ask: Ui): Promise<void> => {
    if (!execution) return;
    try {
      const pending = memoryFor(session).pending;
      await applyModel(session, {
        model: execution.model,
        role: execution,
        restoreBeforeRole: pending && !pending.role && "thinkingLevel" in pending
          ? { model: pending.model, thinkingLevel: pending.thinkingLevel } : undefined,
      });
    } catch (error) {
      ask.notify(`Could not switch to the ${execution.role} model: ${String(error)}`, "warning");
    }
  };

  const exitPlan = async (ctx: ExtensionContext, session: LiveSession, persist: boolean): Promise<void> => {
    if (!planEnabled(session)) return;
    // A mid-turn exit interrupts the turn, as the TUI does: the plan-mode
    // prompt tells the model to keep planning, so a live turn would resume
    // on the stale instructions with write access.
    if (session.isStreaming) {
      const hold = session.withQueueDrainPaused ?? session.runModeExitTeardown;
      if (typeof hold !== "function") throw new PhoneError("This omp version can't do that from the phone yet.");
      requireMethods(session, "abort");
      await hold.call(session, async () => {
        await session.abort!({ reason: host?.USER_INTERRUPT_LABEL });
        await tearDown(ctx, session, persist);
      });
      return;
    }
    await tearDown(ctx, session, persist);
  };

  const handleProposal = async (ctx: ExtensionContext, session: LiveSession, title: string): Promise<unknown> => {
    const proposalGeneration = lifecycle;
    const sm = manager(ctx);
    const reviewedSource = sm.getSessionFile?.();
    const requireCurrentProposal = () => {
      if (proposalGeneration !== lifecycle || sm.getSessionFile?.() !== reviewedSource) {
        throw new PhoneError("The planning session changed while approval was open. Review the plan again.");
      }
    };
    requireMethods(session, "preparePlanForReview");
    // Validates that the plan file exists and resolves the title; throws the
    // agent-facing ToolError itself when it does not.
    const review = await session.preparePlanForReview!(title);
    requireCurrentProposal();
    const details = review?.details ?? {};
    let state = session.getPlanModeState?.();
    const planFilePath = details.planFilePath || state?.planFilePath || DEFAULT_PLAN_FILE;
    const planTitle = details.title || title;
    if (state?.enabled && state.planFilePath !== planFilePath) {
      // The next planning turn must target the plan just reviewed.
      state = { ...state, planFilePath };
      session.setPlanModeState?.(state);
      sm.appendModeChange?.("plan", planJournalData(planFilePath, memoryFor(session).prePlan));
    }
    const preview = planPreview(await readPlan(ctx, planFilePath));
    requireCurrentProposal();
    const ask = ui ?? ctx.ui;
    const choice = await scopedDialog(ask, () => ask.select(`Plan ready: ${planTitle}${preview ? `\n\n${preview}` : ""}`, [
      { label: APPROVE, description: "Leave plan mode and start the work" },
      { label: APPROVE_COMPACT, description: "Summarize the planning talk first, then start the work" },
      { label: APPROVE_FRESH, description: "Start a new conversation with only the approved plan; retain this planning conversation" },
      { label: KEEP_PLANNING, description: "Stay in plan mode; reply with changes" },
      { label: DISCARD, description: "Leave plan mode without running it" },
    ]));
    requireCurrentProposal();
    let execution: PlanRoleModel | undefined;
    if (choice === APPROVE || choice === APPROVE_COMPACT || choice === APPROVE_FRESH) {
      const selected = await chooseExecution(session, ask);
      requireCurrentProposal();
      if (selected === null) {
        return {
          content: [{ type: "text", text: "Execution model selection cancelled. Stay in plan mode and wait for the user's next message." }],
          details: { planFilePath, title: planTitle, planExists: true },
        };
      }
      execution = selected;
    }
    if (choice === APPROVE_FRESH) {
      requireMethods(session, "newSession", "switchSession", "prompt", "markPlanReferenceSent",
        "markPlanInternalAbortPending", "clearPlanInternalAbortPending", "abort", "setPlanReferencePath");
      const source = reviewedSource;
      const original = memoryFor(session).original ?? modelState(session);
      const content = await readPlan(ctx, planFilePath);
      requireCurrentProposal();
      if (!source || !sm.getArtifactsDir?.() || !original || !state || !content || typeof ask.confirm !== "function") {
        throw new PhoneError("Fresh-context approval is unavailable: the original session and durable plan must be accessible.");
      }
      if (typeof session.queuedMessageCount !== "number" || session.queuedMessageCount > 0) {
        throw new PhoneError("Finish or remove queued messages before approving a plan with fresh context.");
      }
      if (freshAfterTurn) throw new PhoneError("Fresh-context approval is already in progress.");
      if (!await ask.confirm("omp-pulse-plan-transition",
        `omp-pulse:${JSON.stringify({ phase: "probe", from: source, to: source })}`, { timeout: 10000 })) {
        throw new PhoneError("This daemon cannot safely follow a fresh planning session. No work was started.");
      }
      requireCurrentProposal();
      freshAfterTurn = {
        session, ctx, path: planFilePath, source, content, execution, original,
        state: { ...state },
        tools: memoryFor(session).saved ?? snapshotTools(session, selectedTools(session)),
      };
      const pending = freshAfterTurn;
      pending.stopped = stopForApproval(session, ask, () => {
        if (freshAfterTurn === pending) freshAfterTurn = undefined;
      });
      return {
        content: [{ type: "text", text: "Plan approved for a fresh conversation. Stop now; implementation will start there with the approved plan only." }],
        details: { planFilePath, title: planTitle, planExists: true },
      };
    }
    if (choice === APPROVE) {
      requireMethods(session, "prompt", "abort", "markPlanInternalAbortPending", "clearPlanInternalAbortPending", "setPlanReferencePath");
      runAfterTurn = {
        session, ctx, path: planFilePath, execution,
        original: memoryFor(session).original ?? modelState(session),
      };
      const pending = runAfterTurn;
      pending.stopped = stopForApproval(session, ask, () => {
        if (runAfterTurn === pending) runAfterTurn = undefined;
      });
      return {
        content: [{ type: "text", text: `Plan approved at ${planFilePath}. Stop the planning turn now. Implementation starts in a new turn after the selected execution model and reasoning have been applied.` }],
        details: { planFilePath, title: planTitle, planExists: true },
      };
    }
    if (choice === APPROVE_COMPACT) {
      requireMethods(session, "abort", "markPlanInternalAbortPending", "clearPlanInternalAbortPending", "setPlanReferencePath");
      // Pin before compaction, so the approved plan remains available after
      // compaction or a respawn even if the original plan prompt is gone.
      await tearDown(ctx, session, true, { deferModelRestore: true, approvedPlanFilePath: planFilePath });
      compactAfterTurn = { session, path: planFilePath, execution };
      const pending = compactAfterTurn;
      pending.stopped = stopForApproval(session, ask, () => {
        if (compactAfterTurn === pending) compactAfterTurn = undefined;
      });
      return {
        content: [
          {
            type: "text",
            text: `Plan approved at ${planFilePath}. Plan mode exited. The context is compacted next and execution starts in a new turn: stop now without further tool calls.`,
          },
        ],
        details: { planFilePath, title: planTitle, planExists: true },
      };
    }
    if (choice === DISCARD) {
      await tearDown(ctx, session, true);
      return {
        content: [
          {
            type: "text",
            text: "The user discarded this plan and left plan mode. Do not implement it. Stop here and wait for their next message.",
          },
        ],
        details: { planFilePath, title: planTitle, planExists: true },
      };
    }
    // Keep planning, or the dialog was dismissed: plan mode stays on. The
    // TUI waits for feedback here too; telling the model to stop keeps it
    // from re-proposing the same plan in a loop while the phone is away.
    return {
      content: [
        {
          type: "text",
          text: `The user wants to keep refining the plan. Stop now and wait for their feedback; then update ${planFilePath} and propose again.`,
        },
      ],
      details: { planFilePath, title: planTitle, planExists: true },
    };
  };

  /** Enter with native role resolution and a single saved pre-plan model. */
  const enterPlan = async (
    ctx: ExtensionContext,
    session: LiveSession,
    options: { persist: true } | { persist: false; modeData?: Record<string, unknown> },
  ): Promise<void> => {
    if (planEnabled(session)) return;
    requireMethods(session, "getPlanModeState", "setPlanModeState", "setPlanProposalHandler", "preparePlanForReview",
      "getEnabledToolNames", "getAllToolNames", "hasBuiltInTool", "setActiveToolsByName", "setActiveToolPresentation",
      "restoreNonMCPToolPresentation", "configuredThinkingLevel", "resolveRoleModelWithThinking",
      "setModelTemporary", "setThinkingLevel", "getRoleModelCycle", "applyRoleModel");
    if (session.isStreaming) requireMethods(session, "sendPlanModeContext");
    if (session.getGoalModeState?.()?.enabled || manager(ctx).buildSessionContext?.()?.mode === "goal_paused") {
      throw new PhoneError("Exit goal mode first.");
    }
    if (session.getVibeModeState?.()?.enabled) throw new PhoneError("Exit vibe mode first.");
    if (options.persist && !planModeAllowed(session)) {
      throw new PhoneError("Plan mode is turned off in omp's settings (plan.enabled).");
    }
    const memory = memoryFor(session);
    const resolved = options.persist ? session.resolveRoleModelWithThinking!("plan") : undefined;
    const restored = options.persist ? undefined : options.modeData;
    let original = resolved?.model ? modelState(session) : undefined;
    let prePlan: PrePlanRecord | undefined;
    if (original) {
      prePlan = { identity: planModelIdentity(original.model), thinkingLevel: original.thinkingLevel };
    } else if (typeof restored?.prePlanModelIdentity === "string" && restored.prePlanModelIdentity) {
      const identity = restored.prePlanModelIdentity;
      const thinkingLevel = typeof restored.prePlanThinkingLevel === "string" ? restored.prePlanThinkingLevel : undefined;
      prePlan = { identity, thinkingLevel };
      const model = resolvePlanModel(session, identity);
      if (model) original = { model, thinkingLevel: planThinkingLevel(thinkingLevel) };
    }
    const path = restored?.planFilePath;
    const planFilePath = (typeof path === "string" ? path : "") || session.getPlanReferencePath?.() || DEFAULT_PLAN_FILE;
    const previousTools = selectedTools(session);
    const saved = snapshotTools(session, previousTools);
    const planTools = previousTools.enabled.filter((name) => name !== "write");
    // A shadowing extension tool bypasses omp's built-in write guard (#14030).
    if (session.hasBuiltInTool!("write")) planTools.push("write");
    else if (previousTools.enabled.includes("write")) {
      (ui ?? ctx.ui).notify("Plan mode: the extension's `write` tool is disabled while planning.", "warning");
    }
    const previousState = session.getPlanModeState?.();
    // Apply mode before selection. omp 19.1 presents `propose` automatically:
    // a command in the existing built-in Bash or a top-level tool without it.
    // omp 18.22 uses the active built-in `write` to submit via xd://propose.
    session.setPlanModeState!({
      enabled: true,
      planFilePath,
      workflow: "parallel",
      reentry: memory.entered,
    });
    try {
      await session.setActiveToolsByName!(planTools);
    } catch (error) {
      session.setPlanModeState!(previousState);
      throw error;
    }
    memory.saved = saved;
    session.setPlanProposalHandler!((title) => handleProposal(ctx, session, title));
    activePlanSession = session;
    memory.pending = undefined;
    memory.original = original;
    memory.prePlan = prePlan;
    try {
      if (session.isStreaming) await session.sendPlanModeContext!({ deliverAs: "steer" });
    } catch (error) {
      await tearDown(ctx, session, false);
      throw error;
    }
    if (resolved?.model) {
      try {
        const target: PendingPlanModel = { model: resolved.model };
        if (resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined) {
          target.thinkingLevel = resolved.thinkingLevel;
        }
        await applyModel(session, target);
      } catch (error) {
        (ui ?? ctx.ui).notify(`Failed to switch to plan model for plan mode: ${String(error)}`, "warning");
      }
    }
    memory.entered = true;
    if (options.persist) {
      manager(ctx).appendModeChange?.("plan", planJournalData(planFilePath, prePlan));
      await manager(ctx).flush?.().catch(() => undefined);
    }
  };

  /**
   * RPC never restores plan mode from the journal (the TUI does on resume).
   * The phone derives plan state from the newest mode_change on the current
   * branch, so the live session is made to agree with it whenever the
   * branch or the session changes: a respawned child, a switch, a tree move.
   */
  /**
   * omp 19.8.3's own RPC plan controller ends plan mode on every transcript
   * change: once these hooks have run it appends `mode_change: none`, while the
   * plan mode restored above stays on. The phone then showed it off, and the
   * next respawn really lost it. Record the restored mode again after omp's
   * step, which is part of the transition being waited on.
   */
  const keepPlanJournal = (ctx: ExtensionContext, session: LiveSession, generation: number): void => {
    if (!session.waitForSessionTransition) return;
    const file = manager(ctx).getSessionFile?.();
    void session.waitForSessionTransition()
      // The phone orders mode changes by a millisecond stamp and ignores an
      // equal one, so never share omp's.
      .then(() => new Promise<void>((resolve) => { setTimeout(resolve, 2); }))
      .then(async () => {
        const state = session.getPlanModeState?.();
        const sm = manager(ctx);
        // A fresh-context approval changes the file without a new generation.
        if (generation !== lifecycle || sm.getSessionFile?.() !== file || !state?.enabled || sm.buildSessionContext?.()?.mode === "plan") return;
        sm.appendModeChange?.("plan", planJournalData(state.planFilePath, memoryFor(session).prePlan));
        await sm.flush?.();
      })
      .catch((error: unknown) => {
        if (generation === lifecycle) ctx.ui.notify(`Could not record restored plan mode: ${String(error)}`, "warning");
      });
  };

  const reconcile = async (event: { type: string }, ctx: ExtensionContext): Promise<void> => {
    ui = ctx.ui;
    const cleared = event.type === "session_clear";
    const agent = ctx.agent;
    if (agent && agent.kind !== "main") return;
    cancelPrediction();
    try {
      // Even a fresh-context plan transition rebinds the spending limits,
      // although it handles plan and model state itself.
      restoreCapsOnRebind(ctx);
      if (freshTransition && !cleared) return;
      lifecycle++;
      compactAfterTurn = undefined;
      runAfterTurn = undefined;
      freshAfterTurn = undefined;
      if (cleared) treeMoveAbort?.abort();
      const session = liveSession(ctx);
      if (cleared) {
        // A context clear keeps the current model and plan mode, unlike a
        // switch. Only work waiting on the discarded turns is invalidated.
        if (treeMoveAbort) session.abortBranchSummary?.();
        const memory = planMemory.get(session);
        if (memory && planEnabled(session)) memory.pending = undefined;
        else planMemory.delete(session);
        watchOwnerState(ctx, session, lifecycle);
        return;
      }
      watchOwnerState(ctx, session, lifecycle);
      const sm = manager(ctx);
      const context = sm.buildSessionContext?.();
      if (!context) return;
      // Native lifecycle restoration already selected the destination journal's
      // model. Never replace it with the branch we just left's temporary model.
      const previous = activePlanSession;
      if (previous) {
        memoryFor(previous).pending = undefined;
        if (planEnabled(previous)) {
          await tearDown(ctx, previous, false, {
            preserveRestoredModel: previous !== session || Object.keys(context.models ?? {}).length > 0,
          });
        } else {
          const memory = memoryFor(previous);
          memory.original = undefined;
          memory.prePlan = undefined;
        }
      }
      activePlanSession = session;
      if (context.mode === "plan" || context.mode === "plan_paused") {
        if (!planModeAllowed(session)) {
          sm.appendModeChange?.("none");
          await sm.flush?.().catch(() => undefined);
        } else if (context.mode === "plan") {
          await enterPlan(ctx, session, { persist: false, modeData: context.modeData });
          keepPlanJournal(ctx, session, lifecycle);
        }
      }
    } catch (error) {
      ctx.ui.notify(`Could not restore plan mode: ${String(error)}`, "warning");
    }
  };

  /** Native fresh approval copies local artifacts, not the planning transcript. */
  const copyLocalFiles = async (source: string, destination: string): Promise<void> => {
    await mkdir(destination, { recursive: true });
    let entries;
    try {
      entries = await readdir(source, { withFileTypes: true });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const from = join(source, entry.name);
      const to = join(destination, entry.name);
      if (entry.isDirectory()) await copyLocalFiles(from, to);
      else if (entry.isFile()) await copyFile(from, to);
    }
  };

  const startFreshPlan = async (fresh: NonNullable<typeof freshAfterTurn>): Promise<void> => {
    const { session, ctx, source } = fresh;
    const sm = manager(ctx);
    const ask = ui ?? ctx.ui;
    const sourceArtifacts = sm.getArtifactsDir?.();
    if (!sourceArtifacts || sm.getSessionFile?.() !== source || session.isStreaming) return;
    const generation = lifecycle;
    // The daemon must exclusively fence this child BEFORE newSession changes
    // its file. An older daemon cannot acknowledge this private channel.
    const transition = (phase: "begin" | "finish", to = source, follow = false) =>
      ask.confirm("omp-pulse-plan-transition", `omp-pulse:${JSON.stringify({ phase, from: source, to, follow })}`);
    if (!await transition("begin")) {
      ask.notify("Fresh-context approval could not reserve this session. No implementation was started.", "warning");
      return;
    }
    let reserved = true;
    let dispatched = false;
    const planningModel = modelState(session);
    const planningTools = selectedTools(session);
    try {
      if (generation !== lifecycle || sm.getSessionFile?.() !== source || session.isStreaming) return;
      if (session.queuedMessageCount !== 0) {
        ask.notify("Fresh-context approval was cancelled because another message is queued. The planning conversation is retained.", "warning");
        return;
      }
      freshTransition = true;
      // A resumed file can live outside SessionManager's default encoded-cwd
      // directory. Native newSession forwards sessionDir to its manager; pin
      // it to this daemon-owned source directory rather than widening routing.
      if (!await session.newSession!({ sessionDir: dirname(source) })) return;
      const destination = sm.getSessionFile?.();
      const artifacts = sm.getArtifactsDir?.();
      if (!destination || destination === source || !artifacts || artifacts === sourceArtifacts) {
        throw new PhoneError("omp did not create a distinct session and artifact directory.");
      }
      await copyLocalFiles(join(sourceArtifacts, "local"), join(artifacts, "local"));
      // Pin the exact approved body after copying, like the native TUI.
      // An external plan gets a local copy so implementation cannot rewrite
      // the original planning artifact through the carried reference.
      const planPath = fresh.path.startsWith("local://") ? fresh.path : DEFAULT_PLAN_FILE;
      const planFile = join(artifacts, "local", planPath.slice("local://".length));
      await mkdir(dirname(planFile), { recursive: true });
      await writeFile(planFile, fresh.content, "utf8");
      session.setPlanModeState!(undefined);
      session.setPlanProposalHandler!(null);
      await restoreTools(session, fresh.tools, "approval");
      await applyModel(session, fresh.original);
      // Unlike the keep-context path, a failed executor change MUST NOT
      // dispatch work with a different model.
      if (fresh.execution) await session.applyRoleModel!(fresh.execution);
      session.setPlanReferencePath!(planPath);
      sm.appendModeChange?.("none", { approvedPlanFilePath: planPath });
      sm.appendCustomEntry?.("omp-pulse-approved-plan", {
        sourceSession: source, sourcePlanPath: fresh.path, planFilePath: planPath,
      });
      await sm.flush?.();
      if (!await transition("finish", destination, true)) {
        throw new PhoneError("The daemon could not follow the new execution session.");
      }
      reserved = false;
      planMemory.delete(session);
      activePlanSession = session;
      lifecycle++;
      freshTransition = false;
      watchOwnerState(ctx, session, lifecycle);
      session.markPlanReferenceSent!();
      dispatched = true;
      await session.prompt!([
        `Execute the approved plan at ${planPath}.`,
        "The planning conversation was intentionally not carried over. The approved plan below is authoritative.",
        "",
        fresh.content,
      ].join("\n"), { synthetic: true });
    } catch (error) {
      if (!dispatched) {
        try {
          if (!await session.switchSession!(source)) throw new PhoneError("Returning to the planning conversation was cancelled.");
          session.setPlanModeState!({ ...fresh.state });
          await session.setActiveToolPresentation!(planningTools.enabled, planningTools.mounted);
          if (planningModel) await applyModel(session, planningModel);
          session.setPlanProposalHandler!((title) => handleProposal(ctx, session, title));
        } catch (rollbackError) {
          ask.notify(`Could not return to planning: ${String(rollbackError)}`, "warning");
        }
      }
      ask.notify(`Could not start the approved plan with fresh context: ${String(error)}`, "warning");
    } finally {
      freshTransition = false;
      if (reserved) {
        const current = sm.getSessionFile?.();
        if (current && !await transition("finish", current, false)) {
          ask.notify("The session transition could not be acknowledged. Reopen the conversation before sending more work.", "warning");
        }
      }
    }
  };
  // The desktop composer owns predictions for interactive omp. rpc-ui has
  // no composer. Use the same session's metered side turn: omp appends the
  // model_usage entry, preserving the original parent even across a rebind.
  // Neither a viewer opening the chat nor another phone can start a request.
  let prediction: AbortController | undefined;
  let predictedLeaf: string | undefined;
  const cancelPrediction = () => {
    prediction?.abort();
    prediction = undefined;
  };
  let unwatchRun: (() => void) | undefined;
  pi.on("agent_start", (_event, ctx) => {
    if (ctx.agent && ctx.agent.kind !== "main") return;
    cancelPrediction();
    unwatchRun?.();
  });
  const predictReply = async (ctx: ExtensionContext, session: LiveSession, sessionId: string, generation: number) => {
    const sm = ctx.sessionManager;
    if (!session.runEphemeralTurn || !session.settings || !session.model || !sessionId) return;
    const leaf = sm.getLeafId?.();
    if (!leaf || generation !== lifecycle || sm.getSessionId() !== sessionId) return;
    const key = JSON.stringify([sessionId, leaf]);
    if (predictedLeaf === key) return;
    const entry = sm.getEntry(leaf);
    if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "stop") return;
    const content = entry.message.content;
    if (!Array.isArray(content) || content.some(part => part.type === "toolCall")
      || !content.some(part => part.type === "text" && part.text.trim())) return;
    const { lookup } = await loadHandles();
    const settings = session.settings as unknown as Settings;
    if (lookup("composer.predictions")?.get(settings) !== true || generation !== lifecycle
      || sm.getSessionId() !== sessionId || sm.getLeafId() !== leaf || predictedLeaf === key
      || session.isStreaming || session.isCompacting || session.queuedMessageCount !== 0
      || session.costGate?.blocked || !ctx.isIdle()) return;
    const limit = lookup("session.maxCost")?.get(settings);
    if (typeof limit === "number" && limit > 0 && (session.costGate?.spent ?? 0) >= limit) return;
    const multiple = lookup("composer.predictionAlternatives")?.get(settings) === true;
    // Bound the background request even if the provider never replies.
    const deadline = 15000;
    const promptText = [
      "Predict what the user is most likely to type next in this conversation. Write in their voice, not as the assistant.",
      "If there is no clear next step, reply only NO_PREDICTION. Do not invent work, secrets, commands or permission for risky actions.",
      multiple ? "Return up to four short, distinct replies, most likely first, one per line." : "Return just one short reply on one line.",
      "No introductions, quotes or numbering. Do not call tools.",
    ].join(" ");
    cancelPrediction();
    predictedLeaf = key;
    const request = new AbortController();
    prediction = request;
    try {
      await session.runEphemeralTurn({
        purpose: "composer-prediction", promptText, minimizeEffort: true,
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(deadline)]),
      });
    } finally {
      if (prediction === request) prediction = undefined;
    }
  };

  pi.on("agent_end", (event, ctx) => {
    const agent = ctx.agent;
    if (agent && agent.kind !== "main") return;
    const session = liveSession(ctx);
    const generation = lifecycle;
    unwatchRun?.();
    if (event.willContinue === true) {
      // Before omp 18.21 the RPC stream already carries the wait that the
      // desktop extension hook omits. Only watch owners with the run API.
      if (session.isRunActive !== undefined && (event as { awaitingAsyncWork?: boolean }).awaitingAsyncWork !== true) {
        // The daemon takes this for the `agent_end` that omp leaves out.
        unwatchRun = watchQuietRun(() => (generation === lifecycle ? session : undefined),
          () => ctx.ui.setStatus("omp-pulse-waiting", "true"));
      }
      return;
    }
    const predictionSession = jobRun ? undefined : ctx.sessionManager.getSessionId?.();
    // Dispatch happens before AgentSession fully settles; also fence deferred
    // work against a session/branch change while a dialog or compaction awaits.
    setTimeout(() => {
      void (async () => {
        const stopping = [freshAfterTurn, runAfterTurn, compactAfterTurn]
          .find((approval) => approval?.session === session)?.stopped;
        if (stopping && !await stopping) return;
        if (generation !== lifecycle || session.isStreaming) return;
        const fresh = freshAfterTurn;
        if (fresh?.session === session) {
          freshAfterTurn = undefined;
          await startFreshPlan(fresh);
          return;
        }
        const run = runAfterTurn;
        if (run?.session === session) {
          runAfterTurn = undefined;
          const memory = memoryFor(session);
          await tearDown(run.ctx, session, true, { deferModelRestore: true, approvedPlanFilePath: run.path });
          if (generation !== lifecycle) return;
          if (run.original) await applyModel(session, run.original);
          if (generation !== lifecycle) return;
          if (run.execution) await session.applyRoleModel!(run.execution);
          if (generation !== lifecycle || session.isStreaming) return;
          memory.original = undefined;
          await session.prompt!(`Plan approved at ${run.path}. Execute it now. The planning discussion has been preserved.`, { synthetic: true });
          return;
        }
        const memory = memoryFor(session);
        const pending = memory.pending;
        if (pending) {
          memory.pending = undefined;
          try {
            await applyModel(session, pending);
          } catch (error) {
            (ui ?? ctx.ui).notify(`Failed to switch model after streaming: ${String(error)}`, "warning");
          }
        }
        const compact = compactAfterTurn;
        if (!compact || compact.session !== session) {
          if (!pending && predictionSession && !session.getPlanModeState?.()?.enabled) {
            // Suggestions are optional. An unsupported host, timeout or
            // provider failure must not surface as a plan or turn failure.
            void predictReply(ctx, session, predictionSession, generation).catch(() => {});
          }
          return;
        }
        compactAfterTurn = undefined;
        let cancelled = false;
        let failed = false;
        try {
          // A provider-native summary must be readable by the execution model.
          const readerModel = compact.execution?.model ?? memory.original?.model ?? session.model;
          await ctx.compact({
            internalGuidance: planCompactGuidance(compact.path),
            suppressContinuation: true,
            ...(readerModel ? { readerModel } : {}),
          });
        } catch (error) {
          cancelled = error instanceof Error && /cancel|abort/i.test(error.message);
          failed = !cancelled;
        }
        if (generation !== lifecycle) return;
        // Native leaves the planning model on compaction failure; successful
        // and cancelled compaction restore the selected/original executor.
        if (!failed) {
          const original = memory.original;
          if (compact.execution) {
            await applyExecution(session, compact.execution, ui ?? ctx.ui);
          } else if (original) {
            try { await applyModel(session, original); } catch (error) {
              (ui ?? ctx.ui).notify(`Could not restore pre-plan model: ${String(error)}`, "warning");
              return;
            }
          }
          memory.original = undefined;
        }
        if (cancelled) {
          (ui ?? ctx.ui).notify("Plan approved, but compaction was cancelled. Send a message to start the work.", "warning");
          return;
        }
        pi.sendUserMessage(`Plan approved at ${compact.path}. Execute it now.`);
      })().catch((error: unknown) => ctx.ui.notify(`Could not finalize plan approval: ${String(error)}`, "warning"));
    }, 0);
  });
  // omp offers its rich blocks only to its own terminal; Pulse draws them too
  // (web/src/domain/rich-blocks.ts). Constant text, so the prompt cache holds.
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.agent && ctx.agent.kind !== "main") return;
    const base = event.systemPrompt;
    return { systemPrompt: (Array.isArray(base) ? [...base, RICH_REPLIES] : `${base}\n\n${RICH_REPLIES}`) as typeof base };
  });
  pi.on("session_start", reconcile);
  pi.on("session_switch", reconcile);
  pi.on("session_branch", reconcile);
  pi.on("session_tree", reconcile);
  pi.on("session_clear", reconcile);
  pi.on("session_shutdown", () => {
    cancelPrediction();
    capOverrides?.restore();
    capOverrides = undefined;
    ++lifecycle;
    unsubscribeQueue?.();
    unsubscribeQueue = undefined;
  });

  const askReopen = (ctx: ExtensionContext, session: LiveSession, sm: Manager, entry: Entry) => {
    requireMethods(session, "buildAskReanswerContext", "resumeAfterAskReanswer");
    if (!host?.AskTool || (!host.recoverAskHtml && !host.recoverAskQuestions) || !session.settings ||
      typeof sm.getCwd !== "function" || typeof sm.getSessionFile !== "function") {
      throw new PhoneError("Re-answering questions is unavailable in this omp version.");
    }
    // Native navigateTree falls through to an ordinary move if recovery fails.
    // Prove the matching call before probing, and don't probe converted input.
    const recovery = recoverHistoricalAsk(host, originalAskArguments(sm, entry));
    if (!recovery) throw new PhoneError("The original question is unavailable; no branch was changed.");
    const tool = new host.AskTool({
      cwd: sm.getCwd(), hasUI: true, settings: session.settings,
      getSessionFile: () => sm.getSessionFile?.() ?? null,
      getSessionSpawns: () => null,
      getPlanModeState: () => session.getPlanModeState?.(),
      getActiveModel: () => session.model,
      modelRegistry: session.modelRegistry,
    });
    return { recovery, tool, context: session.buildAskReanswerContext!(ctx.ui) };
  };

  const handlers: Record<string, (args: Record<string, unknown>, ctx: ExtensionCommandContext) => Promise<Reply>> = {
    "pulse-queue-state": async (_args, ctx) => {
      const snapshot = queueAccess.snapshot(liveSession(ctx));
      if (!snapshot) throw new PhoneError("Exact queue actions are unavailable in this OMP version.");
      return snapshot;
    },
    "pulse-queue-remove": async (args, ctx) => {
      if ((args.queue !== "steering" && args.queue !== "followUp") || typeof args.itemId !== "string" || !args.itemId) {
        throw new PhoneError("Choose the queued message again.");
      }
      const commandId = typeof args.commandId === "string" ? args.commandId : undefined;
      const restored = queueAccess.take(liveSession(ctx), args.queue, args.itemId, commandId);
      return restored ? { removed: true, ...restored } : { removed: false };
    },
    "pulse-queue-promote": async (args, ctx) => {
      if (typeof args.itemId !== "string" || !args.itemId) throw new PhoneError("Choose the queued message again.");
      return { promoted: queueAccess.promote(liveSession(ctx), args.itemId) };
    },
    "pulse-session-controls": async (_args, ctx) => {
      const { lookup } = await loadHandles();
      const session = liveSession(ctx);
      const settings = session.settings as unknown as Settings | undefined;
      const target = session.getPrewalkState?.()?.target;
      const prewalk = session.getPrewalkState
        ? target ? { target: `${target.provider}/${target.id}` } : null
        : undefined;
      return {
        cost: settings && capState(session, settings, lookup("session.warnCost"), lookup("session.maxCost")),
        cacheWarming: settings && lookup("providers.cacheWarming")?.get(settings),
        advisor: session.isAdvisorEnabled && session.formatAdvisorStatus
          ? { enabled: session.isAdvisorEnabled(), status: session.formatAdvisorStatus() }
          : undefined,
        prewalk,
      };
    },
    "pulse-cost-caps": async ({ warnCost, maxCost }, ctx) => {
      if (!validUsd(warnCost) || !validUsd(maxCost) || warnCost !== null && maxCost !== null && warnCost > maxCost)
        throw new PhoneError("Enter positive USD amounts, with Warn at no higher than Stop at, or leave a field blank.");
      const sessionId = ctx.sessionManager.getSessionId();
      const { lookup } = await loadHandles();
      if (sessionId !== ctx.sessionManager.getSessionId()) throw new PhoneError("The conversation changed before the limits could be applied.");
      const session = liveSession(ctx);
      const settings = session.settings as unknown as Settings | undefined;
      const warn = lookup("session.warnCost");
      const max = lookup("session.maxCost");
      if (!settings || !warn || !max || !capState(session, settings, warn, max))
        throw new PhoneError("Spending limits aren’t available in this omp version.");
      if (capOverrides && (capOverrides.sessionId !== sessionId || capOverrides.settings !== settings)) {
        capOverrides.restore();
        capOverrides = undefined;
      }
      const originalWarn = capOverrides ? capOverrides.warn : warn.provenance(settings) === "runtime" ? warn.get(settings) : undefined;
      const originalMax = capOverrides ? capOverrides.max : max.provenance(settings) === "runtime" ? max.get(settings) : undefined;
      const baseline = capOverrides ?? {
        sessionId, settings, warn: originalWarn, max: originalMax,
        restore: () => {
          warn.override(settings, originalWarn);
          max.override(settings, originalMax);
        },
      };
      warn.override(settings, warnCost ?? baseline.warn);
      max.override(settings, maxCost ?? baseline.max);
      capOverrides = warnCost !== null || maxCost !== null ? baseline : undefined;
      return { cost: capState(session, settings, warn, max) };
    },
    "pulse-model-speed-catalogue": async (_args, ctx) => {
      const api = await loadSpeed();
      const session = liveSession(ctx);
      const models = session.getAvailableModels?.() ?? [];
      return {
        models: models.map((model) => ({
          provider: model.provider,
          id: model.id,
          speedChoices: modelTierCapabilities(session, model, api)?.choices ?? [],
        })),
      };
    },
    "pulse-refresh-models": async (args, ctx) => {
      const registry = liveSession(ctx).modelRegistry;
      // Named: the phone chose a model omp's own set_model could not find.
      if (typeof args.provider === "string") await refreshProviderModels(registry, args.provider);
      else await refreshModels(registry);
      return {};
    },
    "pulse-set-model-speed": async (params, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId();
      const api = await loadSpeed();
      if (sessionId !== ctx.sessionManager.getSessionId()) {
        throw new PhoneError("The conversation changed before the speed could be applied.");
      }
      if (!ctx.isIdle()) throw new PhoneError("Stop the agent before changing its speed.");
      try {
        return { modelSpeed: applyModelSpeed(liveSession(ctx), ctx.model, api, params) };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new PhoneError(error.message);
      }
    },
    "pulse-prompt-config": async (_args, ctx) => {
      const session = liveSession(ctx);
      requireMethods(session, "getEnabledToolNames");
      if (typeof session.settings?.rawValue !== "function") {
        throw new PhoneError("Prompt configuration is unavailable in this omp version.");
      }
      // OMP 18.8.6 modes/settings.ts: these registered booleans default
      // to true. rawValue includes this session's runtime/project overlays.
      const enabled = (id: string) => {
        const value = session.settings!.rawValue!({ segments: ["magicKeywords", id], definition: {} });
        return typeof value === "boolean" ? value : true;
      };
      // Native get_state has only a boolean; both accessors are needed to tell
      // ultrafast from fast, and one alone is not guessed at.
      const fastModeTier = typeof session.isFastModeEnabled === "function" && typeof session.isUltrafastModeEnabled === "function"
        ? session.isUltrafastModeEnabled() ? "ultrafast" : session.isFastModeEnabled() ? "fast" : "off"
        : undefined;
      const modelSpeed = modelSpeedState(session, ctx.model, await loadSpeed());
      if (!enabled("enabled")) return { magicKeywords: [], fastModeTier, modelSpeed };
      const tools = session.getEnabledToolNames!();
      const [, major, minor] = /^(\d+)\.(\d+)/.exec(host?.VERSION ?? "") ?? [];
      const chillax = Number(major) > 18 || (Number(major) === 18 && Number(minor) >= 17);
      const definitions = [
        { id: "ultrathink", word: "ultrathink", hue: [0, 330], requires: [] },
        ...(chillax ? [{ id: "chillax", word: "chillax", hue: [180, 235], requires: [] }] : []),
        { id: "orchestrate", word: "orchestrate", hue: [150, 280], requires: ["task"] },
        { id: "workflow", word: "workflowz", hue: [30, 150], requires: ["task", "eval"] },
        { id: "jevify", word: "jevify", hue: [300, 420], requires: ["eval"] },
      ];
      return {
        fastModeTier, modelSpeed, magicKeywords: definitions
          .filter((keyword) => enabled(keyword.id) && keyword.requires.every((tool) => tools.includes(tool)))
          .map(({ id, word, hue }) => ({ id, word, hue }))
      };
    },
    "pulse-model-mention-choices": async (_args, ctx) => {
      const session = liveSession(ctx);
      const resolveMention = session.resolveModelMention ?? session.findMentionableModel;
      if (!Array.isArray(session.scopedModels) || typeof session.modelRegistry?.getAvailable !== "function" ||
        typeof resolveMention !== "function") {
        throw new PhoneError("Model mention choices are unavailable in this omp version.");
      }
      const models = session.scopedModels.length
        ? session.scopedModels.map(({ model }) => model) : session.modelRegistry.getAvailable();
      return {
        choices: models.flatMap((model) => {
          const selector = `${model.provider}/${model.id}`;
          return resolveMention.call(session, selector)
            ? [{ selector, name: model.name || model.id, provider: model.provider }] : [];
        })
      };
    },
    "pulse-plan": async (args, ctx) => {
      const session = liveSession(ctx);
      if (args.enabled === true) await enterPlan(ctx, session, { persist: true });
      else if (args.enabled === false) await exitPlan(ctx, session, true);
      const state = session.getPlanModeState?.();
      return state?.enabled ? { enabled: true, planFilePath: state.planFilePath } : { enabled: false };
    },
    "pulse-goto": async (args, ctx) => {
      const entryId = typeof args.entryId === "string" ? args.entryId : "";
      if (args.summarize !== undefined && typeof args.summarize !== "boolean") {
        throw new PhoneError("summarize must be true or false.");
      }
      if (args.customInstructions !== undefined && typeof args.customInstructions !== "string") {
        throw new PhoneError("customInstructions must be a string.");
      }
      const sm = manager(ctx);
      const entry = entryId ? sm.getEntry?.(entryId) : undefined;
      if (!entry) throw new PhoneError("That message is no longer in this conversation.");
      if (!ctx.isIdle()) throw new PhoneError("Stop the agent first.");
      const session = liveSession(ctx);
      requireMethods(session, "navigateTree");
      if (args.summarize === true) requireMethods(session, "abortBranchSummary");
      if (typeof ctx.ui.confirm !== "function") throw new PhoneError("This omp version can't cancel a phone tree move safely.");
      if (typeof sm.appendCustomEntry !== "function" || typeof sm.flush !== "function") {
        throw new PhoneError("This omp version can't persist a tree move from the phone.");
      }
      const ask = entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolName === "ask"
        ? askReopen(ctx, session, sm, entry) : undefined;
      const options: TreeOptions = {
        summarize: args.summarize === true,
        ...(typeof args.customInstructions === "string" ? { customInstructions: args.customInstructions } : {}),
        ...(ask ? { allowAskReopen: true } : {}),
        // The owner checks again after a potentially slow branch summary.
        requireIdle: true,
      };
      const abort = new AbortController();
      treeMoveAbort = abort;
      const closeCancelChannel = new AbortController();
      let cancelWait: Promise<void> | undefined;
      try {
        // OMP serializes command prompts, so another slash command cannot
        // interrupt this one. Native UI responses bypass that queue. The
        // daemon consumes this private request instead of showing a dialog.
        cancelWait = ctx.ui.confirm("omp-pulse-tree-cancel", "", { signal: closeCancelChannel.signal })
          .then(() => {
            if (!closeCancelChannel.signal.aborted) {
              abort.abort();
              session.abortBranchSummary?.();
            }
          });
        // The public ctx wrapper forwards only summarize in OMP 18.8.6.
        // Use the feature-detected native API for full native tree semantics.
        let result: TreeResult;
        if (ask) {
          let input: AskInput;
          if (ask.recovery.kind === "converted") {
            input = { html: ask.recovery.html };
          } else {
            const probe = await session.navigateTree!(entryId, options);
            if (probe.cancelled || probe.aborted) return { cancelled: true, ...(probe.aborted ? { aborted: true } : {}) };
            const reopen = probe.reopenAsk;
            if (reopen?.html) input = { html: reopen.html };
            else if (reopen?.questions?.length) input = { questions: reopen.questions };
            else throw new PhoneError("Could not re-open the original question.");
          }
          if (abort.signal.aborted) return { cancelled: true };
          let answer: AskResult;
          try {
            // omp 19.1 sends a single form; earlier RPC hosts can use several
            // field dialogs. Retire them all when the standalone tool settles.
            answer = await scopedDialog(ctx.ui, () => ask.tool.execute("tree-reanswer", input, abort.signal, undefined, ask.context));
          } catch (error) {
            if (error instanceof Error && (error.name === "ToolAbortError" || error.name === "AbortError")) {
              return { cancelled: true };
            }
            throw error;
          }
          if (answer.details?.chatRedirect) {
            return { cancelled: true, error: "Choose an option or type a custom answer; chat redirect cannot re-answer a historical question." };
          }
          if (answer.isError) throw new PhoneError("The original question could not be re-opened; no branch was changed.");
          if (abort.signal.aborted) return { cancelled: true };
          if (!ctx.isIdle()) return { cancelled: true, error: "The agent started while the question was open; stop it before re-answering." };
          result = await session.navigateTree!(entryId, { ...options, reanswerAskResult: answer });
        } else {
          result = await session.navigateTree!(entryId, options);
        }
        if (result.cancelled || result.aborted) return { cancelled: true, ...(result.aborted ? { aborted: true } : {}) };
        // A physical metadata-only entry keeps the selected leaf on reload.
        sm.appendCustomEntry(GOTO_MARKER, { targetId: entryId });
        await sm.flush();
        if (result.askReanswerCommitted) session.resumeAfterAskReanswer!();
        const editorText = result.editorText;
        return {
          cancelled: false,
          ...(result.askReanswerCommitted ? { askReanswerCommitted: true } : {}),
          ...(editorText ? { editorText } : {}),
        };
      } finally {
        closeCancelChannel.abort();
        treeMoveAbort = undefined;
        await cancelWait;
      }
    },
    "pulse-label": async (args, ctx) => {
      const entryId = typeof args.entryId === "string" ? args.entryId : "";
      const raw = typeof args.label === "string" ? args.label.trim() : "";
      const sm = manager(ctx);
      if (typeof sm.appendLabelChange !== "function") {
        throw new PhoneError("This omp version can't do that from the phone yet.");
      }
      if (!entryId || !sm.getEntry?.(entryId)) {
        throw new PhoneError("That message is no longer in this conversation.");
      }
      // `pi.setLabel(id, label)` is typed for entry labels but only renames
      // the extension (loader.ts); the session manager is the working route.
      sm.appendLabelChange(entryId, raw || undefined);
      await sm.flush?.();
      return { label: raw || null };
    },
    "pulse-command-templates": async (_args, ctx) => ({
      templates: commandTemplates(liveSession(ctx)),
    }),
    "pulse-bash": async (args, ctx) => {
      const command = typeof args.command === "string" ? args.command : "";
      if (!command.trim()) throw new PhoneError("Type a command to run.");
      const session = liveSession(ctx);
      requireMethods(session, "executeBash");
      // OMP 18.10.4's terminal requests useUserShell for explicit ! / !!
      // commands, unlike native RPC bash. Pulse uses piped output rather than
      // a terminal PTY; the composer names that difference before execution.
      const excludeFromContext = args.excludeFromContext !== false;
      const stream = typeof args.stream === "string" ? args.stream : "";
      const live = stream
        ? liveOutput((text) => ctx.ui.setStatus(`${OUTPUT_KEY_PREFIX}${stream}`, text))
        : undefined;
      try {
        const result = await session.executeBash!(command, live?.push, { excludeFromContext, useUserShell: true });
        return { result };
      } finally {
        live?.stop();
      }
    },
  };

  // This command can write project settings. Only the daemon’s isolated,
  // explicitly flagged project-role writer may load it, never a phone chat.
  if (process.env.OMP_PULSE_PROJECT_ROLES === "1") {
    handlers["pulse-project-model-roles"] = async ({ roles }, ctx) => {
      const settings = liveSession(ctx).settings;
      if (!settings?.setProjectModelRole || !settings.clearProjectModelRole || !settings.flush)
        throw new PhoneError("Project model roles aren’t writable in this omp version.");
      if (!roles || typeof roles !== "object" || Array.isArray(roles))
        throw new PhoneError("Pass a model role map.");
      const changes = Object.entries(roles);
      for (const [role, model] of changes) {
        if (!role.trim() || role === "__proto__" || role === "prototype" || role === "constructor" ||
          (model !== null && (typeof model !== "string" || !model.trim())))
          throw new PhoneError("Use a role name and a model selector, or unset the role.");
      }
      for (const [role, model] of changes) {
        if (typeof model === "string") settings.setProjectModelRole(role, model);
        else settings.clearProjectModelRole(role);
      }
      await settings.flush();
      return {};
    };
  }

  for (const [name, run] of Object.entries(handlers)) {
    pi.registerCommand(name, {
      description: "omp-pulse phone control (internal)",
      handler: async (rawArgs: string, ctx: ExtensionCommandContext) => {
        ui = ctx.ui;
        const trimmed = rawArgs.trim();
        const space = trimmed.indexOf(" ");
        const reqId = space === -1 ? trimmed : trimmed.slice(0, space);
        let reply: Reply;
        try {
          if (treeMoveAbort && !Object.hasOwn(READ_ONLY_CONTROLS, name)) {
            throw new PhoneError("Finish or cancel the current tree move first.");
          }
          const payload = space === -1 ? {} : JSON.parse(trimmed.slice(space + 1));
          reply = { ok: true, ...(await run(payload && typeof payload === "object" ? payload : {}, ctx)) };
        } catch (error) {
          const message =
            error instanceof PhoneError
              ? error.message
              : `Couldn't do that: ${error instanceof Error ? error.message : String(error)}`;
          reply = { ok: false, error: message };
        }
        if (reqId) {
          if (name === "pulse-queue-remove") reply = fitQueueRemovalReply(reply, reqId);
          ctx.ui.setStatus(`${REPLY_KEY_PREFIX}${reqId}`, JSON.stringify(reply));
        }
      },
    });
  }
}
