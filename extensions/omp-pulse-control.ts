// omp-pulse managed extension
import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  CompactOptions,
  ExtensionAPI,
  ExtensionContext,
  PlanReviewChoice,
  PlanReviewOption,
  PlanReviewRequestedEvent,
  PlanReviewResolvedEvent,
  Settings,
} from "@oh-my-pi/pi-coding-agent";
import type { AnySetting } from "@oh-my-pi/pi-coding-agent/config/registry";
// omp 19 removed @oh-my-pi/pi-tui/tools/todo; this is the shape parseTodoPhases builds.
type TodoPhase = {
  name: string;
  tasks: { content: string; status: "pending" | "in_progress" | "completed" | "abandoned"; details?: string; notes?: string[] }[];
};
import { OwnerQueueAccess, type QueueOwner } from "./pulse-queue.ts";
import { applyModelSpeed, loadModelSpeedApi, modelSpeedState, type ModelSpeedOwner } from "./pulse-model-speed.ts";
import { refreshModels, refreshProviderModels, type ModelRegistryRefresh } from "./pulse-models.ts";
import { watchQuietRun, type RunOwner } from "./pulse-quiet-run.ts";

/**
 * The desktop link for omp-pulse: live events, prompt delivery and settings.
 *
 * This file runs INSIDE the user's own omp process, which is the only process
 * allowed to write its session file. So instead of the daemon reconstructing
 * what the desktop is doing from the file tail, a relay or a terminal scrape,
 * the owner itself dials the daemon (one loopback WebSocket, see `openLink`),
 * says which conversation it has open, streams its agent events (the same
 * `AgentSessionEvent` shapes `omp --mode rpc` prints) and runs the prompts,
 * steers, aborts and settings changes a phone asks for through omp's own API.
 * The phone therefore never becomes a second writer, and nothing here
 * depends on which terminal hosts omp.
 *
 * The launcher replaces the embedded state-directory expression with a JSON
 * string literal containing Config.state_dir before passing the file to omp.
 */
const EMBEDDED_STATE_DIR = __OMP_PULSE_STATE_DIR_JSON__;
/** Which build of this file it is, filled in by the installer: after an update a running omp still has the old one. */
const EXTENSION_ID = "__OMP_PULSE_EXTENSION_ID__";

/** The link protocol this file speaks; the daemon refuses any other. */
const LINK_PROTOCOL = 3;
/** Published by the daemon in its state directory for as long as it runs. */
const LINK_ENDPOINT_FILE = "link.json";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_METADATA_BYTES = 256 * 1024;
/** A prompt carries up to 8 images of <=5 MiB base64 each (daemon limits). */
const MAX_PROMPT_BODY_BYTES = 48 * 1024 * 1024;
/** An editor dialog's answer is a whole document; the daemon caps it at 256 KiB. */
const MAX_DIALOG_BODY_BYTES = 512 * 1024;
/** A message to a subagent; the phone and the daemon cap its text at 64 KiB. */
const MAX_AGENT_BODY_BYTES = 128 * 1024;
const MAX_AGENT_TEXT_BYTES = 64 * 1024;
/** A roster is a phone list, not an archive: past this the rest stay local. */
const MAX_ROSTER_AGENTS = 256;
/** Registry changes arrive in bursts (spawn, status, activity); one frame each burst. */
const ROSTER_DEBOUNCE_MS = 250;
/** Queue recovery shares the native RPC reassembled-frame ceiling. */
const MAX_QUEUE_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_PROMPT_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_IMAGES = 8;
const MAX_STRING_BYTES = 16 * 1024;
/**
 * Bytes queued on the socket before a daemon that stopped reading is dropped.
 * The link redials and the phone resyncs from the session file, so dropping
 * is safe; buffering without bound inside the user's omp is not. Sized for
 * one queue recovery reply.
 */
const MAX_BUFFERED_BYTES = MAX_QUEUE_RESPONSE_BYTES;
/**
 * Waits between dials. The first is immediate: a daemon restart or a session
 * switch should cost the phone nothing. The rest back off, so a machine with
 * no daemon pays one small file read every 15 s per interactive omp.
 */
const RECONNECT_DELAYS_MS = [0, 250, 500, 1_000, 2_000, 5_000, 15_000];
/**
 * How long the end of a run stays news. A daemon that was restarted is back in
 * seconds; one that somebody starts hours later must not ring once for every
 * omp that is open.
 */
const UNHEARD_END_MS = 10 * 60 * 1000;
/** A link that lasted this long was healthy; its loss starts the delays over. */
const STABLE_LINK_MS = 5_000;
/**
 * OMP extension events otherwise match RPC events. agent_end is projected
 * separately: extensions receive the owner's willContinue, RPC isTerminal.
 */
const FORWARDED_EVENTS = [
  "agent_start",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "auto_compaction_start",
  "auto_compaction_end",
  "auto_retry_start",
  "auto_retry_end",
] as const;
/** Named in the hello so the daemon knows what this owner can do. */
const LIVE_CAPABILITIES = ["control", "events", "prompt", "abort", "abort_and_restore_queue", "remove_queued_message", "rename", "close_if_idle", "agents", "model_speed"];

const THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
type ThinkingEffort = (typeof THINKING_LEVELS)[number];
type ThinkingSelector = "off" | "auto" | ThinkingEffort;
type ApiThinkingLevel = Parameters<ExtensionAPI["setThinkingLevel"]>[0];
type CacheWarming = "off" | "streaming" | "idle";
type ShakeKind = "elide" | "images" | "thinking";
type LoadSettingHandles = () => Promise<{ lookup: (id: string) => AnySetting | undefined }>;
// Resolve inside the injected omp host. Standalone Node extension tests supply a fixture registry.
const loadSettingHandles: LoadSettingHandles = () => import("@oh-my-pi/pi-coding-agent/config/registry");

const CONTROL_METHODS = [
  "get_state",
  "get_available_commands",
  "get_prompt_config",
  "get_model_mention_choices",
  "get_session_controls",
  "set_cost_caps",
  "set_auto_compaction",
  "set_cache_warming",
  "session_command",
  "set_model",
  "set_model_speed",
  "set_fast_mode",
  "set_slow_mode",
  "set_thinking_level",
  "set_session_name",
  "set_todos",
  "set_steering_mode",
  "set_follow_up_mode",
  "set_interrupt_mode",
  "set_auto_retry",
  "abort_retry",
  "abort_branch_summary",
  "clear_context",
  "compact",
  "prompt",
  "abort",
  "resume",
  "abort_and_deliver_queue",
  "abort_and_restore_queue",
  "remove_queued_message",
  "promote_queued_message",
  "close_if_idle",
  "answer_dialog",
  "agent_command",
  "steer_subagent",
  "cancel_subagent",
  "get_subagents",
  "get_subagent_messages",
  "set_subagent_subscription",
  "execute_bash",
  "abort_bash",
  "tree_label",
  "tree_goto",
  "btw",
  "btw_cancel",
  "get_btw_history",
  "goal",
  "plan_mode",
  "export_html",
  "get_model_picker",
  "get_session_stats",
  "get_available_thinking_levels",
  "get_last_assistant_text",
  "get_messages",
  "get_messages_page",
] as const;
type ControlMethod = (typeof CONTROL_METHODS)[number];

interface ControlRequest {
  sessionPath: string;
  method: ControlMethod;
  params: Record<string, unknown>;
}

/** What a control method answers: its `{ok, ...}` envelope, serialised once. */
interface ControlReply {
  /** 200 for an answer, 4xx for a refused request, 5xx for a failed one. */
  status: number;
  json: string;
}

/** The part of a WebSocket this file uses. */
interface LinkSocket {
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}
type LinkSocketConstructor = new (
  url: string,
  options: { headers: Record<string, string> },
) => LinkSocket;

interface LinkEndpoint {
  port: number;
  token: string;
}


type QueuedImage = { type?: "image"; data: string; mimeType: string };
type QueuedMessage = { text: string; images?: QueuedImage[] };
type OwnerQueue = { steering: QueuedMessage[]; followUp: QueuedMessage[]; imagesDropped?: boolean; truncated?: boolean };
type QueueState = { steering: readonly string[]; followUp: readonly string[]; liveSteered?: number; steeringIds?: readonly string[]; followUpIds?: readonly string[] };

type SkillInvocation = { name: string; args: string; prompt: string };
type SkillPrompt = { message: string; details: unknown };

type OwnerSession = QueueOwner & ModelSpeedOwner & RunOwner & {
  prompt?: (text: string, options: Record<string, unknown>) => Promise<boolean>;
  promptCustomMessage?: (message: Record<string, unknown>, options: Record<string, unknown>) => Promise<boolean>;
  clearQueue?: (options: { forInterrupt: true }) => OwnerQueue;
  abort?: (options: { reason: string; deliverQueuedMessages?: boolean; detachTools?: boolean }) => Promise<void>;
  resume?: (options: { onAdmitted: () => void }) => Promise<void>;
  readonly hasInterruptibleInput?: boolean;
  readonly messages?: readonly { role: string }[];
  getQueuedMessages?: () => QueueState;
  readonly steeringMode?: "all" | "one-at-a-time";
  readonly followUpMode?: "all" | "one-at-a-time";
  readonly interruptMode?: "immediate" | "wait";
  setSteeringMode?: (mode: "all" | "one-at-a-time") => void;
  setFollowUpMode?: (mode: "all" | "one-at-a-time") => void;
  setInterruptMode?: (mode: "immediate" | "wait") => void;
  readonly autoRetryEnabled?: boolean;
  setAutoRetryEnabled?: (enabled: boolean) => void;
  abortRetry?: () => void;
  abortBranchSummary?: () => void;
  abortCompaction?: () => void;
  resetSessionContext?: () => Promise<boolean>;
  exportToHtml?: (outputPath: string) => Promise<string>;
  isSlowModeSupported?: () => boolean;
  getSessionStats?: () => Record<string, unknown>;
  hydratePersistedSubagents?: () => Promise<void>;
  getAvailableThinkingLevels?: () => readonly string[];
  getLastAssistantText?: () => string | undefined;
  getGoalModeState?: () => { enabled?: boolean; mode?: string; goal?: Record<string, unknown> } | undefined;
  setGoalModeState?: (state: unknown) => void;
  goalRuntime?: {
    createGoal?: (opts: { objective: string; tokenBudget?: number }) => Promise<unknown>;
    pauseGoal?: () => Promise<unknown>;
    resumeGoal?: () => Promise<unknown>;
    dropGoal?: () => Promise<unknown>;
  };
  sendGoalModeContext?: (opts: { deliverAs: "steer" }) => Promise<void>;
  getPlanModeState?: () => { enabled: boolean; planFilePath: string; workflow?: string; reentry?: boolean } | undefined;
  setPlanModeState?: (state: unknown) => void;
  setActiveToolsByName?: (names: string[]) => Promise<void>;
  restoreNonMCPToolPresentation?: (enabled: string[], mounted: string[], registered: readonly string[]) => Promise<void>;
  getAllToolNames?: () => string[];
  getMountedToolCommandNames?: () => string[];
  hasBuiltInTool?: (name: string) => boolean;
  sendPlanModeContext?: (opts: { deliverAs: "steer" }) => Promise<void>;
  getPlanReferencePath?: () => string;
  getVibeModeState?: () => { enabled?: boolean } | undefined;
  refreshSkillsAndCommands?: () => Promise<void>;
  reloadMCPServers?: () => Promise<void>;
  subscribe?: (listener: (event: unknown) => void) => () => void;
  configuredThinkingLevel?: () => string | undefined;
  getAvailableEffortSelectors?: () => readonly ThinkingSelector[];
  getTodoPhases?: () => TodoPhase[];
  commitTodoPhases?: (phases: TodoPhase[]) => void;
  subscribeCommandMetadataChanged?: (listener: () => void) => () => void;
  readonly slashCommands?: ReadonlyArray<{ name: string; description: string; argumentHint?: string }>;
  isFastModeEnabled?: () => boolean;
  isUltrafastModeEnabled?: () => boolean;
  readonly autoCompactionEnabled?: boolean;
  setAutoCompactionEnabled?: (enabled: boolean) => void;
  setCacheWarmingMode?: (mode: CacheWarming) => CacheWarming;
  costGate?: { readonly spent: number };
  isAdvisorEnabled?: () => boolean;
  formatAdvisorStatus?: () => string;
  getPrewalkState?: () => { target: { provider: string; id: string } } | undefined;
  compact?: (focus: string | undefined, options?: CompactOptions) => Promise<{ tokensBefore: number }>;
  shake?: (mode: ShakeKind) => Promise<{
    toolResultsDropped: number; blocksDropped: number; imagesDropped?: number; thinkingBlocksDropped?: number;
  }>;
  extensionRunner?: {
    hasHandlers: (event: string) => boolean;
    emitInput: (text: string, images: QueuedImage[] | undefined, source: "rpc") => Promise<{ handled?: boolean; text?: string; images?: QueuedImage[] }>;
    getUIContext?: () => ExtensionContext["ui"];
    getCommand?: (name: string) => { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void } | undefined;
  };
  setThinkingLevel?: (level: string | undefined) => void;
  setModel?: (model: NonNullable<ExtensionContext["model"]>, role: string) => Promise<{ switched: boolean }>;
  settings?: { rawValue?: (setting: { segments: string[]; definition: object }) => unknown };
  getEnabledToolNames?: () => string[];
  scopedModels?: Array<{ model: { provider: string; id: string; name?: string } }>;
  modelRegistry?: ModelRegistryRefresh & {
    getAvailable?: () => Array<{ provider: string; id: string; name?: string }>;
  };
  resolveModelMention?: (selector: string) => { selector: string; name: string } | undefined;
  findMentionableModel?: (selector: string) => unknown;
  skillsSettings?: { enableSkillCommands?: boolean };
  skills?: ReadonlyArray<{ name: string }>;
  buildUserSkillPrompt?: (skill: unknown, invocation: SkillInvocation) => Promise<SkillPrompt>;
  renderUserSkillPrompt?: (skill: unknown, invocation: SkillInvocation, body: string) => SkillPrompt;
  executeBash?: (
    command: string,
    onChunk?: (chunk: string) => void,
    options?: { excludeFromContext?: boolean; useUserShell?: boolean },
  ) => Promise<Record<string, unknown>>;
  abortBash?: () => void;
  navigateTree?: (
    entryId: string,
    options?: { summarize?: boolean; customInstructions?: string; requireIdle?: boolean },
  ) => Promise<{ cancelled?: boolean; aborted?: boolean; editorText?: string }>;
};
type OwnerHost = {
  AgentRegistry?: { global?: () => AgentRegistryLike };
  MAIN_AGENT_ID?: string;
  USER_INTERRUPT_LABEL?: string;
  isUserAuthoredMessage?: (message: { role: string }) => boolean;
  VERSION?: string;
  parseSkillInvocation?: (text: string) => SkillInvocation | undefined;
  buildSkillPromptMessage?: (skill: unknown, invocation: SkillInvocation, attribution: "user") => Promise<SkillPrompt>;
  loadSkillPrompt?: (skill: unknown, source: OwnerSession) => Promise<{ skill: unknown; body: string }>;
  SKILL_PROMPT_MESSAGE_TYPE?: string;
};
/** One entry of omp's process-wide agent registry, as far as Pulse reads it. */
type AgentEntry = {
  id?: unknown;
  displayName?: unknown;
  kind?: unknown;
  parentId?: unknown;
  status?: unknown;
  sessionFile?: unknown;
  createdAt?: unknown;
  lastActivity?: unknown;
  session?: OwnerSession | null;
};
type AgentRegistryLike = {
  get?: (id: string) => AgentEntry | undefined;
  list?: () => AgentEntry[];
  onChange?: (listener: () => void) => () => void;
};

function ownerHost(state: BridgeState): OwnerHost | undefined {
  const api = state.api as unknown as { pi?: OwnerHost };
  return api.pi;
}

function linkedOwnerSession(state: BridgeState): OwnerSession | undefined {
  const host = ownerHost(state);
  try {
    return host?.AgentRegistry?.global?.()?.get?.(state.agentId ?? host.MAIN_AGENT_ID ?? "Main")?.session ?? undefined;
  } catch {
    return undefined;
  }
}

function ownerSession(state: BridgeState): OwnerSession {
  const session = linkedOwnerSession(state);
  if (!session || typeof session !== "object") {
    throw new BridgeError("This omp version cannot expose the desktop prompt owner; update omp and reload the desktop-control extension.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  return session;
}

function promptConfig(session: OwnerSession, hostVersion: string | undefined) {
  const settings = session.settings;
  if (typeof settings?.rawValue !== "function" || typeof session.getEnabledToolNames !== "function") {
    throw new BridgeError("The desktop prompt configuration is unavailable in this omp version.", {
      status: 502, code: "prompt_config_unavailable",
    });
  }
  // Match modes/magic-keywords.ts. getEnabledToolNames includes bash-mounted
  // tool commands in omp 19.1; getActiveTools would hide keywords that use them.
  const rawValue = settings.rawValue.bind(settings);
  const enabled = (id: string) => {
    const value = rawValue({ segments: ["magicKeywords", id], definition: {} });
    return typeof value === "boolean" ? value : true;
  };
  if (!enabled("enabled")) return { magicKeywords: [] };
  const tools = session.getEnabledToolNames();
  const [, major, minor] = /^(\d+)\.(\d+)/.exec(hostVersion ?? "") ?? [];
  const chillax = Number(major) > 18 || (Number(major) === 18 && Number(minor) >= 17);
  const definitions = [
    { id: "ultrathink", word: "ultrathink", hue: [0, 330], requires: [] },
    ...(chillax ? [{ id: "chillax", word: "chillax", hue: [180, 235], requires: [] }] : []),
    { id: "orchestrate", word: "orchestrate", hue: [150, 280], requires: ["task"] },
    { id: "workflow", word: "workflowz", hue: [30, 150], requires: ["task", "eval"] },
    { id: "jevify", word: "jevify", hue: [300, 420], requires: ["eval"] },
  ];
  return {
    magicKeywords: definitions
      .filter((keyword) => enabled(keyword.id) && keyword.requires.every((tool) => tools.includes(tool)))
      .map(({ id, word, hue }) => ({ id, word, hue }))
  };
}

function modelMentionChoices(session: OwnerSession) {
  const lookup = session.resolveModelMention ?? session.findMentionableModel;
  if (!Array.isArray(session.scopedModels) || typeof session.modelRegistry?.getAvailable !== "function" ||
    typeof lookup !== "function") {
    throw new BridgeError("Model mention choices are unavailable in this omp version.", {
      status: 502, code: "model_mentions_unavailable",
    });
  }
  const models = session.scopedModels.length
    ? session.scopedModels.map(({ model }) => model) : session.modelRegistry.getAvailable();
  return models.flatMap((model) => {
    const selector = `${model.provider}/${model.id}`;
    const resolved = lookup.call(session, selector);
    if (!resolved) return [];
    // The current owner canonicalises the selector; older owners only confirmed the match.
    return [{
      selector: isRecord(resolved) && typeof resolved.selector === "string" ? resolved.selector : selector,
      name: isRecord(resolved) && typeof resolved.name === "string" ? resolved.name : model.name || model.id,
      provider: model.provider,
    }];
  });
}

interface SlashCommandRow {
  name: string;
  aliases?: readonly string[];
  description?: string;
  source: "builtin" | "extension" | "skill" | "custom" | "mcp_prompt" | "file";
  input?: { hint: string };
  subcommands?: ReadonlyArray<{ name: string; description?: string; usage?: string }>;
}

type BuiltinCommandSpec = Omit<SlashCommandRow, "source" | "input"> & {
  handle?: unknown;
  acpDescription?: string;
  acpInputHint?: string;
  inlineHint?: string;
};

let builtinCatalogue: Promise<readonly SlashCommandRow[]> | undefined;

function readBuiltinCatalogue(): Promise<readonly SlashCommandRow[]> {
  // Keep the existing RPC entries (e.g. /model and /compact): getCommands
  // deliberately excludes all builtins. omp packages this named subpath for
  // extensions; it is optional so a host without it can still update plugins.
  builtinCatalogue ??= import("@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry")
    .then(({ BUILTIN_SLASH_COMMANDS_INTERNAL }: { BUILTIN_SLASH_COMMANDS_INTERNAL: readonly BuiltinCommandSpec[] }): SlashCommandRow[] =>
      BUILTIN_SLASH_COMMANDS_INTERNAL.filter((command) => command.handle).map((command) => {
        const hint = command.acpInputHint ?? command.inlineHint;
        return {
          name: command.name,
          aliases: command.aliases,
          description: command.acpDescription ?? command.description,
          subcommands: command.subcommands,
          input: hint ? { hint } : undefined,
          source: "builtin",
        };
      })
    ).catch(() => []);
  return builtinCatalogue;
}

async function readCommandsJson(state: BridgeState): Promise<string> {
  if (typeof state.api.getCommands !== "function") {
    throw new BridgeError("The desktop command catalogue is unavailable in this omp version.", {
      status: 502, code: "commands_unavailable",
    });
  }
  const builtins = await readBuiltinCatalogue();
  // Use file templates from the active owner rather than rediscovering its
  // project, and reserve builtin names and aliases as RPC does.
  const commands = [...builtins];
  const seen = new Set(builtins.flatMap(({ name, aliases }) => [name, ...(aliases ?? [])]));
  for (const { name, description, source, path } of state.api.getCommands()) {
    if (seen.has(name)) continue;
    seen.add(name);
    commands.push({
      name, ...(description !== undefined ? { description } : {}),
      source: source === "prompt" ? (path?.startsWith("mcp:") ? "mcp_prompt" : "custom") : source,
      input: { hint: "arguments" },
    });
  }
  for (const { name, description, argumentHint } of linkedOwnerSession(state)?.slashCommands ?? []) {
    if (seen.has(name)) continue;
    seen.add(name);
    commands.push({ name, description, source: "file", ...(argumentHint ? { input: { hint: argumentHint } } : {}) });
  }
  const json = JSON.stringify(commands);
  // Do not retain a catalogue too large for a settings RPC reply.
  if (Buffer.byteLength(json, "utf8") > MAX_METADATA_BYTES) {
    throw new BridgeError("The desktop command catalogue is too large for the link.", {
      status: 502, code: "commands_unavailable",
    });
  }
  return json;
}

async function publishCommands(state: BridgeState): Promise<void> {
  const socket = state.socket;
  const binding = state.boundSessionPath;
  if (!socket || state.linkedAt === undefined || typeof state.api.getCommands !== "function") return;
  try {
    const commands = await readCommandsJson(state);
    if (state.socket !== socket || state.boundSessionPath !== binding || state.linkedAt === undefined) return;
    const frame = `{"type":"available_commands_update","commands":${commands}}`;
    if (frame === state.lastCommandsFrame) return;
    state.lastCommandsFrame = frame;
    sendFrame(state, socket, frame);
  } catch {
    // Optional metadata must not break the owner or its link. The RPC read
    // reports why the catalogue is unavailable.
  }
}

interface RunControls {
  resume: boolean;
  deliverQueue: boolean;
}

function supportedRunControls(session: OwnerSession | undefined): RunControls {
  return {
    resume: typeof session?.resume === "function",
    deliverQueue: typeof session?.abort === "function" &&
      typeof session.isStreaming === "boolean" && typeof session.hasInterruptibleInput === "boolean",
  };
}

type RunState = "idle" | "running" | "awaiting";

interface StateData {
  isDesktop: true;
  sessionName?: string;
  model: unknown;
  thinkingLevel: string | null;
  /** The owner's chosen selector, which can differ from the effective effort. */
  configuredThinkingLevel?: string;
  thinkingLevels?: readonly ThinkingSelector[];
  /** Pulse bridge field: native get_state has a boolean that cannot tell ultrafast from fast. */
  fastModeTier?: "off" | "fast" | "ultrafast";
  fastModeEnabled?: boolean;
  slowModeSupported?: boolean;
  slowModeEnabled?: boolean;
  slowModeScope?: "session" | "global";
  modelFallback?: Record<string, unknown> | null;
  isStreaming: boolean;
  isCompacting?: boolean;
  autoCompactionEnabled?: boolean;
  autoRetryEnabled?: boolean;
  compactionStyles?: boolean;
  shakeSupported?: boolean;
  hasPendingAsyncWork: boolean;
  runControls: RunControls;
  todoPhases?: TodoPhase[];
  todoEditingSupported: boolean;
  contextUsage?: unknown;
  contextMeasuredAfter: number;
  queuedMessages?: QueueState;
  steeringMode: "all" | "one-at-a-time" | null;
  followUpMode: "all" | "one-at-a-time" | null;
  interruptMode: "immediate" | "wait" | null;
  settingsReadOnly: boolean;
  goal?: Record<string, unknown> | null;
  planMode?: boolean;
  messageCount?: number;
}

interface BridgeErrorOptions {
  status?: number;
  code?: string;
  data?: StateData;
}

class BridgeError extends Error {
  readonly status: number;
  readonly code: string;
  readonly data: StateData | undefined;

  constructor(message: string, options: BridgeErrorOptions = {}) {
    super(message);
    this.name = "BridgeError";
    this.status = options.status ?? 400;
    this.code = options.code ?? "bad_request";
    this.data = options.data;
  }
}

type FeedbackFrame = Record<string, unknown> & {
  type: "extension_ui_request";
  id: string;
  method: string;
};
interface RetainedFeedback {
  frame: FeedbackFrame;
  bytes: number;
  received: number;
  notice: boolean;
}

type BtwControllerLike = {
  ask(question: string, recordId?: string, inject?: boolean): Promise<unknown>;
  cancel(recordId?: string): boolean;
  history(): Promise<unknown[]>;
  close(): Promise<void>;
};
type GoalControllerLike = {
  handle(params: Record<string, unknown>): Promise<{ goal: unknown; state: unknown }>;
  observe(event: unknown): void;
  stopForHostAbort(): void;
  settled(): Promise<void>;
};
type ModelPickerLike = {
  query(query: string, limit: number): unknown;
};
type DesktopLoaders = {
  loadBtw?: () => Promise<{ RpcBtwController: new (session: unknown, emit: (event: unknown) => void) => BtwControllerLike }>;
  loadGoal?: () => Promise<{ RpcGoalController: new (session: unknown) => GoalControllerLike }>;
  loadPicker?: () => Promise<{ RpcModelPicker: new (session: unknown) => ModelPickerLike; DEFAULT_MODEL_PICKER_LIMIT?: number }>;
  loadSubagents?: () => Promise<{ readRpcSubagentTranscript: (path: string, fromByte?: number) => Promise<unknown> }>;
  loadAcpBuiltins?: () => Promise<{ executeAcpBuiltinSlashCommand: (...args: unknown[]) => Promise<unknown> }>;
};
const defaultLoadBtw: NonNullable<DesktopLoaders["loadBtw"]> = () =>
  import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-btw");
const defaultLoadGoal: NonNullable<DesktopLoaders["loadGoal"]> = () =>
  import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-goal");
const defaultLoadPicker: NonNullable<DesktopLoaders["loadPicker"]> = () =>
  import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker");
const defaultLoadSubagents: NonNullable<DesktopLoaders["loadSubagents"]> = () =>
  import("@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents");
const defaultLoadAcpBuiltins: NonNullable<DesktopLoaders["loadAcpBuiltins"]> = () =>
  import("@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins");

interface BridgeState {
  api: ExtensionAPI;
  loadHandles: LoadSettingHandles;
  loadSpeed: typeof loadModelSpeedApi;
  loaders: Required<DesktopLoaders>;
  btwController?: { session: OwnerSession; controller: BtwControllerLike };
  goalController?: { session: OwnerSession; controller: GoalControllerLike; startedByBridge: boolean };
  modelPicker?: { session: OwnerSession; picker: ModelPickerLike; defaultLimit: number };
  planSavedTools?: { session: OwnerSession; enabled: string[]; mounted: string[]; registered: readonly string[] };
  capOverrides?: { path: string; settings: Settings; warn: unknown; max: unknown; restore: () => void };
  context: ExtensionContext | undefined;
  /** The socket to the daemon, from dial to close; undefined between dials. */
  socket: LinkSocket | undefined;
  /** When the daemon was sent this socket's hello; undefined until then. */
  linkedAt: number | undefined;
  /** True while the endpoint file is being read for a dial. */
  dialling: boolean;
  reconnectTimer: Timer | undefined;
  reconnectAttempt: number;
  /** A refusal is shown once; the daemon repeats it on every dial. */
  refusalShown: boolean;
  /** The conversation this owner is bound to, which every hello names. */
  boundSessionPath: string | undefined;
  closed: boolean;
  applyingSettings: boolean;
  /** Number of prompt/resume/deliver operations currently admitting outside `operationTail`. */
  promptAdmitting: number;
  operationTail: Promise<unknown>;
  stopping: Promise<void> | undefined;
  agentId: string | undefined;
  /** A yielded run still owns its pending work, even when it is not streaming. */
  runState: RunState;
  /** What the agent said last in this run, and whether a daemon heard it. */
  lastReply: { event: Record<string, unknown>; heard: boolean } | undefined;
  /** How this run stopped, when no daemon was linked to hear of it. */
  unheardEnd: { event: Record<string, unknown>; at: number } | undefined;
  /** Stop looking whether omp has let the run go quiet. */
  unwatchRun: (() => void) | undefined;
  feedback: Map<string, RetainedFeedback>;
  feedbackBytes: number;
  feedbackSessionPath: string | undefined;
  feedbackInstance: string;
  feedbackSequence: number;
  feedbackUI: ExtensionContext["ui"] | undefined;
  restoreFeedbackUI: (() => void) | undefined;
  /** Dialogs the terminal is showing that a phone may answer, by request id. */
  dialogs: Map<string, PendingDialog>;
  planReview: { reviewId: string; dialog: PendingDialog; choices: readonly PlanReviewOption[] } | undefined;
  dialogSequence: number;
  dialogUI: DialogUI | undefined;
  restoreDialogUI: (() => void) | undefined;
  unsubscribeOwner: (() => void) | undefined;
  lastCommandsFrame: string | undefined;
  unsubscribeAgents: (() => void) | undefined;
  rosterTimer: Timer | undefined;
  queueAccess: OwnerQueueAccess;
  /** Whether the daemon currently has a viewer attached to this conversation. */
  watching: boolean;
  /** Monotonic sequence for assistant message_update snapshots and deltas. */
  streamSeq: number;
  /** Deep clone of the last sent assistant message snapshot/delta base. */
  streamBase: Record<string, unknown> | undefined;
  /** One borrowed reference, scoped to this binding. Never clone unwatched tokens. */
  currentAssistant?: Record<string, unknown>;
  resumeTimer?: ReturnType<typeof setTimeout>;
  /** Last assistantMessageEvent.type sent when unwatched, to deduplicate marks. */
  lastMarkKind: string | undefined;
}

function envStateDir(): string {
  const pulse = process.env.OMP_PULSE_STATE_DIR?.trim();
  if (pulse) return pulse;
  const legacy = process.env.OMP_REMOTE_STATE_DIR?.trim();
  if (legacy) return legacy;
  return EMBEDDED_STATE_DIR.trim();
}

function isUnix(): boolean {
  return process.platform !== "win32";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedString(
  value: unknown,
  field: string,
  maxBytes = MAX_STRING_BYTES,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new BridgeError(`${field} must be a non-empty string`, {
      code: "invalid_request",
    });
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new BridgeError(`${field} is too large`, {
      status: 413,
      code: "request_too_large",
    });
  }
  return value;
}

function jsonResponse(value: unknown, status = 200): ControlReply {
  return { status, json: JSON.stringify(value) };
}

function errorResponse(error: unknown): ControlReply {
  if (error instanceof BridgeError) {
    const body: { ok: false; error: string; code: string; data?: StateData } = {
      ok: false,
      error: error.message,
      code: error.code,
    };
    if (error.data !== undefined) body.data = error.data;
    return jsonResponse(body, error.status);
  }
  return jsonResponse(
    {
      ok: false,
      error: "desktop control operation failed",
      code: "operation_failed",
    },
    500,
  );
}

/** Validate one `rpc` frame of `bytes` wire bytes into a control request. */
function parseControlRequest(frame: Record<string, unknown>, bytes: number): ControlRequest {
  const sessionPath = boundedString(frame.sessionPath, "sessionPath");
  const name = boundedString(frame.method, "method");
  const method = CONTROL_METHODS.find((known) => known === name);
  if (method === undefined) {
    throw new BridgeError("unsupported desktop control method; reload the desktop-control extension to update it", {
      code: "unsupported_method",
      status: 404,
    });
  }
  // The frame ceiling is sized for image prompts; every other method keeps
  // the settings limit.
  const limit = method === "prompt"
    ? MAX_PROMPT_BODY_BYTES
    : method === "answer_dialog"
      ? MAX_DIALOG_BODY_BYTES
      : method === "agent_command" ? MAX_AGENT_BODY_BYTES : MAX_BODY_BYTES;
  if (bytes > limit) {
    throw new BridgeError("request body is too large", {
      status: 413,
      code: "request_too_large",
    });
  }
  const params = frame.params === undefined ? {} : frame.params;
  if (!isRecord(params)) {
    throw new BridgeError("params must be a JSON object", {
      code: "invalid_request",
    });
  }
  return { sessionPath, method, params };
}

function sensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[-_]/g, "");
  return (
    normalized === "headers" ||
    normalized === "apikey" ||
    normalized === "accesstoken" ||
    normalized === "refreshtoken" ||
    normalized === "authorization" ||
    normalized === "cookie" ||
    normalized === "credential" ||
    normalized === "credentials" ||
    normalized.includes("secret") ||
    normalized.includes("password") ||
    normalized.endsWith("token")
  );
}

function sanitizeBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (sensitiveKey(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return "[redacted]";
  }
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return value;
  if (typeof value === "string") return value;
  if (depth > 8) return "[truncated]";
  if (Array.isArray(value))
    return value.slice(0, 128).map((item) => sanitizeValue(item, depth + 1));
  if (!isRecord(value)) return undefined;

  const output: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (sensitiveKey(key)) continue;
    output[key] =
      key === "baseUrl" && typeof nested === "string"
        ? sanitizeBaseUrl(nested)
        : sanitizeValue(nested, depth + 1);
  }
  return output;
}

function sanitizeModel(model: unknown): unknown {
  if (!isRecord(model)) return null;
  return sanitizeValue(model);
}

function currentSessionPath(context: ExtensionContext): string | undefined {
  const manager = context.sessionManager as
    | { getSessionFile?: () => string | undefined }
    | undefined;
  return typeof manager?.getSessionFile === "function"
    ? manager.getSessionFile()
    : undefined;
}

function isStreaming(state: BridgeState, context: ExtensionContext): boolean {
  return state.runState === "running" || (state.runState === "idle" && !context.isIdle());
}

function currentState(state: BridgeState): StateData {
  const contextMeasuredAfter = Date.now();
  const context = state.context;
  if (!context) {
    throw new BridgeError("desktop session is not initialized", {
      status: 503,
      code: "no_session",
    });
  }
  const level = state.api.getThinkingLevel();
  let queuedMessages: QueueState | undefined;
  let configuredThinkingLevel: string | undefined;
  let thinkingLevels: StateData["thinkingLevels"];
  let todoPhases: StateData["todoPhases"];
  let fastModeTier: StateData["fastModeTier"];
  let steeringMode: StateData["steeringMode"] = null;
  let followUpMode: StateData["followUpMode"] = null;
  let interruptMode: StateData["interruptMode"] = null;
  const session = linkedOwnerSession(state);
  const runControls = supportedRunControls(session);
  if (runControls.resume) {
    // Mirror the owner's #resumeIdle guard, including skill prompts and
    // summaries; a new chat with only assistant/system messages can't resume.
    const isUserAuthored = ownerHost(state)?.isUserAuthoredMessage;
    runControls.resume = session?.messages?.some((message) =>
      message.role === "compactionSummary" || message.role === "branchSummary" ||
      (isUserAuthored ? isUserAuthored(message) : message.role === "user")
    ) === true;
  }
  if (session) {
    queuedMessages = state.queueAccess.snapshot(session) ?? session.getQueuedMessages?.();
    if (session.configuredThinkingLevel) configuredThinkingLevel = session.configuredThinkingLevel() ?? "";
    thinkingLevels = session.getAvailableEffortSelectors?.();
    todoPhases = session.getTodoPhases?.();
    if (typeof session.isFastModeEnabled === "function" && typeof session.isUltrafastModeEnabled === "function") {
      fastModeTier = session.isUltrafastModeEnabled() ? "ultrafast" : session.isFastModeEnabled() ? "fast" : "off";
    }
    steeringMode = session.steeringMode === "all" || session.steeringMode === "one-at-a-time" ? session.steeringMode : null;
    followUpMode = session.followUpMode === "all" || session.followUpMode === "one-at-a-time" ? session.followUpMode : null;
    interruptMode = session.interruptMode === "immediate" || session.interruptMode === "wait" ? session.interruptMode : null;
  }
  let modelFallback: Record<string, unknown> | null | undefined;
  const branch = context.sessionManager.getBranch?.();
  if (branch) {
    modelFallback = null;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type !== "custom" || entry.customType !== "omp-pulse-model-fallback" || !isRecord(entry.data)) continue;
      const at = Date.parse(entry.timestamp);
      modelFallback = { ...entry.data, entryId: entry.id, ...(Number.isFinite(at) ? { at } : {}) };
      break;
    }
  }
  const isCompacting = session?.isCompacting;
  const compactionStyles = typeof context.compact === "function" && typeof session?.compact === "function";
  const sessionName = state.api.getSessionName?.();
  const contextUsage = context.getContextUsage?.();
  const fastModeEnabled = typeof session?.isFastModeEnabled === "function" ? session.isFastModeEnabled() : undefined;
  const slowModeSupported = typeof session?.isSlowModeSupported === "function" ? session.isSlowModeSupported() : undefined;
  const slowModeEnabled = typeof session?.isSlowModeEnabled === "function" ? session.isSlowModeEnabled() : undefined;
  const slowModeScope = typeof session?.getSlowModeScope === "function" ? session.getSlowModeScope() : undefined;
  const autoRetryEnabled = typeof session?.autoRetryEnabled === "boolean" ? session.autoRetryEnabled : undefined;
  const goal = typeof session?.getGoalModeState === "function" ? (session.getGoalModeState()?.goal ?? null) : undefined;
  const planMode = typeof session?.getPlanModeState === "function" ? session.getPlanModeState()?.enabled === true : undefined;
  const messageCount = Array.isArray(session?.messages) ? session.messages.length : undefined;
  const settingsReadOnly = !(
    typeof session?.setSteeringMode === "function" &&
    typeof session?.setFollowUpMode === "function" &&
    typeof session?.setInterruptMode === "function"
  );
  return {
    isDesktop: true,
    ...(typeof sessionName === "string" && sessionName ? { sessionName } : {}),
    model: sanitizeModel(context.model),
    thinkingLevel: typeof level === "string" ? level : null,
    ...(configuredThinkingLevel !== undefined ? { configuredThinkingLevel } : {}),
    ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    ...(fastModeTier !== undefined ? { fastModeTier } : {}),
    ...(fastModeEnabled !== undefined ? { fastModeEnabled } : {}),
    ...(slowModeSupported !== undefined ? { slowModeSupported } : {}),
    ...(slowModeEnabled !== undefined ? { slowModeEnabled } : {}),
    ...(slowModeScope !== undefined ? { slowModeScope } : {}),
    ...(modelFallback !== undefined ? { modelFallback } : {}),
    isStreaming: isStreaming(state, context),
    ...(isCompacting !== undefined ? { isCompacting } : {}),
    autoCompactionEnabled: session?.autoCompactionEnabled,
    ...(autoRetryEnabled !== undefined ? { autoRetryEnabled } : {}),
    compactionStyles,
    shakeSupported: typeof session?.shake === "function",
    hasPendingAsyncWork: state.runState === "awaiting",
    runControls,
    todoEditingSupported: typeof session?.getTodoPhases === "function" && typeof session.commitTodoPhases === "function",
    ...(todoPhases !== undefined ? { todoPhases } : {}),
    ...(contextUsage !== undefined ? { contextUsage } : {}),
    contextMeasuredAfter,
    steeringMode,
    followUpMode,
    interruptMode,
    settingsReadOnly,
    ...(goal !== undefined ? { goal } : {}),
    ...(planMode !== undefined ? { planMode } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(queuedMessages ? { queuedMessages } : {}),
  };
}

function sameModel(left: unknown, right: unknown): boolean {
  if (!isRecord(left) || !isRecord(right)) return false;
  return left.provider === right.provider && left.id === right.id;
}

function modelLevels(model: unknown): Set<string> {
  if (!isRecord(model)) return new Set();
  if (model.reasoning === false) return new Set();
  const thinking = isRecord(model.thinking) ? model.thinking : undefined;
  const explicit = thinking?.efforts ?? thinking?.levels;
  if (Array.isArray(explicit)) {
    return new Set(
      explicit.filter(
        (level): level is string =>
          typeof level === "string" &&
          THINKING_LEVELS.includes(level as ThinkingEffort),
      ),
    );
  }

  const min =
    typeof thinking?.minLevel === "string" ? thinking.minLevel : undefined;
  const max =
    typeof thinking?.maxLevel === "string" ? thinking.maxLevel : undefined;
  const minIndex = min ? THINKING_LEVELS.indexOf(min as ThinkingEffort) : -1;
  const maxIndex = max ? THINKING_LEVELS.indexOf(max as ThinkingEffort) : -1;
  if (minIndex < 0 || maxIndex < minIndex) return new Set();
  return new Set(THINKING_LEVELS.slice(minIndex, maxIndex + 1));
}

function validateThinkingLevel(
  value: unknown,
  model: unknown,
  ownerLevels?: readonly ThinkingSelector[],
): ThinkingSelector {
  const level = boundedString(value, "level", 128);
  if (level === "auto") {
    if (ownerLevels ? !ownerLevels.includes("auto") : !isRecord(model) || model.reasoning !== true) {
      throw new BridgeError("automatic thinking is not supported by the selected model", { code: "unsupported_level" });
    }
    return "auto";
  }
  if (level === "off") return level;
  if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
    throw new BridgeError("unsupported thinking level", {
      code: "unsupported_level",
    });
  }
  if (ownerLevels ? !ownerLevels.includes(level as ThinkingEffort) : !modelLevels(model).has(level)) {
    throw new BridgeError(
      "thinking level is not supported by the selected model",
      {
        code: "unsupported_level",
      },
    );
  }
  return level as ThinkingEffort;
}

function parseModelParams(params: Record<string, unknown>): {
  provider: string;
  modelId: string;
  thinkingLevel: unknown;
  role?: string;
  hasThinkingLevel: boolean;
} {
  const provider = boundedString(params.provider, "provider");
  const modelId = boundedString(params.modelId, "modelId");
  const hasThinkingLevel = Object.prototype.hasOwnProperty.call(
    params,
    "thinkingLevel",
  );
  const thinkingLevel = params.thinkingLevel;
  if (hasThinkingLevel && typeof thinkingLevel !== "string") {
    throw new BridgeError("thinkingLevel must be a string", {
      code: "invalid_request",
    });
  }
  const role = params.role === undefined ? undefined : boundedString(params.role, "role", 128);
  return { provider, modelId, ...(role !== undefined ? { role } : {}), thinkingLevel, hasThinkingLevel };
}

/** A phone can choose a model this process has not loaded: its cached list came from a newer omp. */
async function findModel(state: BridgeState, provider: string, modelId: string) {
  const registry = state.context?.modelRegistry;
  const known = registry?.find(provider, modelId);
  if (known) return known;
  await refreshProviderModels(registry, provider);
  return registry?.find(provider, modelId);
}

function assertIdle(state: BridgeState, context: ExtensionContext, session?: OwnerSession): void {
  if (state.runState !== "idle" || !context.isIdle() || session?.isCompacting) {
    throw new BridgeError("desktop session is busy", {
      status: 409,
      code: "session_busy",
    });
  }
}

function parseTodoPhases(value: unknown): TodoPhase[] {
  if (!Array.isArray(value)) throw new BridgeError("phases must be a list of todo phases");
  return value.map((phase: unknown) => {
    if (!isRecord(phase) || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) {
      throw new BridgeError("a todo phase must have a name and a list of tasks");
    }
    return {
      name: phase.name,
      tasks: phase.tasks.map((task: unknown) => {
        if (!isRecord(task) || typeof task.content !== "string") {
          throw new BridgeError("a todo task must have text");
        }
        const { status, details, notes } = task;
        if (status !== "pending" && status !== "in_progress" && status !== "completed" && status !== "abandoned") {
          throw new BridgeError("a todo task must have a valid status");
        }
        if ((details !== undefined && typeof details !== "string") ||
          (notes !== undefined && (!Array.isArray(notes) || !notes.every((note: unknown) => typeof note === "string")))) {
          throw new BridgeError("invalid todo details or notes");
        }
        return {
          content: task.content,
          status,
          ...(details !== undefined ? { details } : {}),
          ...(notes !== undefined ? { notes } : {}),
        };
      }),
    };
  });
}

function publishTodos(state: BridgeState, todoPhases: TodoPhase[] | undefined): void {
  const socket = state.socket;
  if (!socket || state.linkedAt === undefined || todoPhases === undefined) return;
  const frame = JSON.stringify({ type: "todo_update", todoPhases });
  // Large tool output remains available in history; it must not exhaust
  // the bounded socket buffer on an otherwise idle link.
  if (Buffer.byteLength(frame, "utf8") <= MAX_METADATA_BYTES) sendFrame(state, socket, frame);
}

function commitTodos(state: BridgeState, context: ExtensionContext, params: Record<string, unknown>): ControlReply {
  const session = linkedOwnerSession(state);
  if (typeof session?.getTodoPhases !== "function" || typeof session.commitTodoPhases !== "function") {
    throw new BridgeError("This desktop omp cannot edit todos.", { status: 502, code: "unsupported_owner_api" });
  }
  // The TUI's isIdle only describes streaming; a manual compaction can be
  // active without a model loop. Check it before accepting a whole board.
  assertIdle(state, context, session);
  // Compare the raw snapshots and commit in the same JS turn: a stale
  // full-board write must not erase an edit made on the laptop.
  if (params.expectedPhases !== undefined && !isDeepStrictEqual(params.expectedPhases, session.getTodoPhases())) {
    throw new BridgeError("The todo list has changed. Refresh it before editing.", { status: 409, code: "todos_changed" });
  }
  session.commitTodoPhases(parseTodoPhases(params.phases));
  const todoPhases = session.getTodoPhases();
  publishTodos(state, todoPhases);
  return jsonResponse({ ok: true, data: { todoPhases } });
}

function assertBoundSession(
  state: BridgeState,
  requestedPath: string,
): ExtensionContext {
  const context = state.context;
  if (!context) {
    throw new BridgeError("desktop session is not initialized", {
      status: 503,
      code: "no_session",
    });
  }
  const actualPath = currentSessionPath(context);
  if (actualPath === undefined) {
    throw new BridgeError("desktop session has no session file", {
      status: 503,
      code: "no_session",
    });
  }
  if (actualPath !== requestedPath) {
    throw new BridgeError(
      "session path does not match the active desktop session",
      {
        status: 409,
        code: "session_mismatch",
      },
    );
  }
  return context;
}

function actualStateOrUndefined(state: BridgeState): StateData | undefined {
  try {
    return currentState(state);
  } catch {
    return undefined;
  }
}

function parseCompactParams(params: Record<string, unknown>): string | undefined {
  const raw = params.customInstructions;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new BridgeError("customInstructions must be a string", {
      status: 400,
      code: "invalid_request",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (Buffer.byteLength(trimmed, "utf8") > MAX_STRING_BYTES) {
    throw new BridgeError("customInstructions is too large", {
      status: 400,
      code: "invalid_request",
    });
  }
  return trimmed;
}

function validUsd(value: unknown): value is number | null {
  return value === null || typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Slash commands refused over the desktop link because they are internal to
 * Pulse or would switch/destroy the live terminal session behind the user's back.
 */
const BLOCKED_DESKTOP_SLASH = new Set([
  "switch",
  "fresh",
  "cd",
  "move",
  "exit",
  "quit",
  "new",
  "resume",
]);

function parseSlashCommand(text: string): { name: string; args: string } | undefined {
  const rest = text.startsWith("/") ? text.slice(1) : "";
  if (!rest) return undefined;
  let cut = 0;
  while (cut < rest.length && !/\s/.test(rest[cut]) && rest[cut] !== ":") cut++;
  const name = rest.slice(0, cut).toLowerCase();
  if (!name) return undefined;
  const tail = rest.slice(cut);
  const args = (tail.startsWith(":") ? tail.slice(1) : tail).trim();
  return { name, args };
}

/** Validate a slash command allowed to run through the desktop link. */
export function validConversationSlash(text: unknown): text is string {
  if (typeof text !== "string" || !text || text !== text.trim() || text.length > 4096) return false;
  if (/[\r\n\0]/.test(text)) return false;
  const parsed = parseSlashCommand(text);
  if (!parsed) return false;
  if (parsed.name.startsWith("pulse-")) return false;
  if (BLOCKED_DESKTOP_SLASH.has(parsed.name)) return false;
  if (parsed.name === "session") {
    const sub = parsed.args.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
    if (sub === "delete" || sub === "new" || sub === "switch") return false;
  }
  return true;
}

async function runConversationSlash(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const text = request.params.text;
  if (!validConversationSlash(text)) throw new BridgeError("This desktop command is not available by phone.");
  const context = assertBoundSession(state, request.sessionPath);
  const session = ownerSession(state);
  let output = "";
  const appendOutput = (line: string) => {
    output += output ? `\n${line}` : line;
  };
  let acpResult: unknown = false;
  try {
    const { executeAcpBuiltinSlashCommand } = await state.loaders.loadAcpBuiltins();
    acpResult = await executeAcpBuiltinSlashCommand(text, {
      session,
      sessionManager: (session as unknown as { sessionManager?: unknown }).sessionManager ?? context.sessionManager,
      settings: session.settings,
      cwd: context.cwd,
      output: appendOutput,
      async refreshCommands() {
        await session.refreshSkillsAndCommands?.();
        void publishCommands(state);
      },
      async reloadPlugins() {
        await session.reloadMCPServers?.();
        await session.refreshSkillsAndCommands?.();
        void publishCommands(state);
      },
    });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (!/Cannot find (?:package|module)/i.test(message)) {
      throw new BridgeError(message || "The desktop could not run that command.");
    }
  }
  if (acpResult && typeof acpResult === "object") {
    const res = acpResult as { prompt?: unknown; agentInvoked?: unknown; failed?: unknown };
    if (res.failed) throw new BridgeError(output || "The desktop did not apply that command.");
    if (typeof res.prompt === "string" && res.prompt.trim()) {
      const { prompt } = res;
      if (typeof session.prompt !== "function") {
        throw new BridgeError("This desktop omp cannot dispatch slash-command prompts.");
      }
      await admitTurn(state, (admission) => session.prompt!(prompt, { streamingBehavior: "steer", ...admission }));
      return jsonResponse({ ok: true, data: { output, agentInvoked: true } });
    }
    return jsonResponse({ ok: true, data: { output, agentInvoked: res.agentInvoked === true } });
  }
  const parsed = parseSlashCommand(text);
  const extCmd = parsed ? session.extensionRunner?.getCommand?.(parsed.name) : undefined;
  if (extCmd && typeof extCmd.handler === "function") {
    await extCmd.handler(parsed!.args, context);
    return jsonResponse({ ok: true, data: { output, agentInvoked: false } });
  }
  throw new BridgeError("This desktop command is not available by phone.");
}

async function conversationControls(state: BridgeState, request: ControlRequest): Promise<ControlReply> {
  const { lookup } = await state.loadHandles();
  assertBoundSession(state, request.sessionPath);
  const session = ownerSession(state);
  const settings = session.settings as unknown as Settings | undefined;
  const warn = lookup("session.warnCost");
  const max = lookup("session.maxCost");
  const spent = session.costGate?.spent;
  const canCap = settings && warn && max && typeof spent === "number" && Number.isFinite(spent) && spent >= 0;
  if (request.method === "set_cost_caps") {
    const { warnCost, maxCost } = request.params;
    if (!validUsd(warnCost) || !validUsd(maxCost) || warnCost !== null && maxCost !== null && warnCost > maxCost)
      throw new BridgeError("Enter positive USD amounts, with Warn at no higher than Stop at, or leave a field blank.");
    if (!canCap) throw new BridgeError("Spending limits aren’t available in this omp version.", { code: "unsupported_owner_api" });
    if (state.capOverrides && (state.capOverrides.path !== request.sessionPath || state.capOverrides.settings !== settings)) {
      state.capOverrides.restore();
      state.capOverrides = undefined;
    }
    const originalWarn = state.capOverrides ? state.capOverrides.warn : warn.provenance(settings) === "runtime" ? warn.get(settings) : undefined;
    const originalMax = state.capOverrides ? state.capOverrides.max : max.provenance(settings) === "runtime" ? max.get(settings) : undefined;
    const baseline = state.capOverrides ?? {
      path: request.sessionPath, settings, warn: originalWarn, max: originalMax,
      restore: () => {
        warn.override(settings, originalWarn);
        max.override(settings, originalMax);
      },
    };
    warn.override(settings, warnCost ?? baseline.warn);
    max.override(settings, maxCost ?? baseline.max);
    state.capOverrides = warnCost !== null || maxCost !== null ? baseline : undefined;
  }
  const target = session.getPrewalkState?.()?.target;
  return jsonResponse({
    ok: true, data: {
      cost: canCap ? { spent, warnCost: warn.get(settings) ?? null, maxCost: max.get(settings) ?? null } : undefined,
      cacheWarming: typeof session.setCacheWarmingMode === "function" && settings
        ? lookup("providers.cacheWarming")?.get(settings)
        : undefined,
      advisor: session.isAdvisorEnabled && session.formatAdvisorStatus
        ? { enabled: session.isAdvisorEnabled(), status: session.formatAdvisorStatus() }
        : undefined,
      prewalk: session.getPrewalkState ? target ? { target: `${target.provider}/${target.id}` } : null : undefined,
    }
  });
}

async function compactSession(
  state: BridgeState,
  context: ExtensionContext,
  params: Record<string, unknown>,
): Promise<ControlReply> {
  const instructions = parseCompactParams(params);
  const session = linkedOwnerSession(state);
  assertIdle(state, context, session);
  const { mode, shake } = params;
  if (mode !== undefined && mode !== "remote" && mode !== "snapcompact" && mode !== "handoff" && mode !== "soft"
    && mode !== "smolscan" && mode !== "spotlight")
    throw new BridgeError("Unknown compaction style.");
  if (mode === "snapcompact" && instructions) throw new BridgeError("Snapcompact doesn’t accept focus instructions.");
  const explicit = mode !== undefined || shake !== undefined;
  try {
    if (shake !== undefined) {
      if ((shake !== "elide" && shake !== "images" && shake !== "thinking") || mode || instructions)
        throw new BridgeError("Choose what to remove: elide, images or thinking.");
      if (!session?.shake) throw new BridgeError("This desktop omp does not support Shake.", { code: "unsupported_owner_api" });
      const result = await session.shake(shake);
      const changed = result.toolResultsDropped > 0 || result.blocksDropped > 0 ||
        (result.imagesDropped ?? 0) > 0 || (result.thinkingBlocksDropped ?? 0) > 0;
      return jsonResponse({ ok: true, data: changed ? { status: "done" } : { status: "refused", output: "Nothing to shake." } });
    }
    const usageBefore = context.getContextUsage()?.tokens;
    let tokensBefore = usageBefore;
    if (mode && instructions) {
      // The extension API can take focus (string) or mode (options), not
      // both. Use the same underlying owner when supplying both.
      if (!session?.compact) throw new BridgeError("This desktop omp does not support focused compaction styles.", { code: "unsupported_owner_api" });
      tokensBefore = (await session.compact(instructions, { mode })).tokensBefore;
    } else if (instructions) {
      await context.compact(instructions);
    } else {
      await context.compact({ mode, onComplete(result) { tokensBefore = result.tokensBefore; } });
    }
    return jsonResponse({ ok: true, data: { ...(explicit ? { status: "done" } : {}), tokensBefore } });
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    const message = error instanceof Error ? error.message : "Couldn’t compact the desktop conversation.";
    if (explicit && /nothing to compact|too small|already compacted|cancel/i.test(message)) {
      return jsonResponse({ ok: true, data: { status: "refused", output: message } });
    }
    throw new BridgeError(message, { status: 400, code: "compact_failed", data: actualStateOrUndefined(state) });
  }
}

/**
 * Normalise a phone prompt into omp's content shape. Images arrive as the
 * daemon forwards them (`{data, mimeType}`; older clients sent `mime`).
 */
function parsePromptParams(params: Record<string, unknown>): {
  text: string;
  images: Array<{ type: "image"; data: string; mimeType: string }>;
  deliverAs: "steer" | "followUp" | "interrupt" | undefined;
} {
  const text = typeof params.text === "string" ? params.text : "";
  if (Buffer.byteLength(text, "utf8") > MAX_PROMPT_TEXT_BYTES) {
    throw new BridgeError("prompt text is too large", {
      status: 413,
      code: "request_too_large",
    });
  }
  const rawImages = Array.isArray(params.images) ? params.images : [];
  if (rawImages.length > MAX_PROMPT_IMAGES) {
    throw new BridgeError("too many images", {
      status: 413,
      code: "request_too_large",
    });
  }
  const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const image of rawImages) {
    if (!isRecord(image) || typeof image.data !== "string" || !image.data) {
      throw new BridgeError("image must carry base64 data", {
        code: "invalid_request",
      });
    }
    const mimeType =
      typeof image.mimeType === "string"
        ? image.mimeType
        : typeof image.mime === "string"
          ? image.mime
          : "image/png";
    images.push({ type: "image", data: image.data, mimeType });
  }
  if (!text && images.length === 0) {
    throw new BridgeError("text or images required", {
      code: "invalid_request",
    });
  }
  const deliverAs =
    params.deliverAs === "steer" || params.deliverAs === "followUp" || params.deliverAs === "interrupt"
      ? params.deliverAs
      : undefined;
  return { text, images, deliverAs };
}

/**
 * Start a turn and return once omp has taken it. AgentSession.prompt resolves
 * after the whole turn; its admission callback is the owner's queue/start
 * boundary, not a reason to await model output. Deferred by one task so
 * immediate validation/auth failures still reject delivery.
 */
function admitTurn(
  state: BridgeState,
  start: (admission: { onPromptAdmitted: () => void; throwOnDrop: true }) => unknown,
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let admitted = false;
  let timer: NodeJS.Timeout | undefined;
  const onPromptAdmitted = () => {
    timer ??= setTimeout(() => { admitted = true; resolve(); }, 0);
  };
  Promise.resolve(start({ onPromptAdmitted, throwOnDrop: true })).then(() => {
    // Local extension/custom commands can finish without starting a turn.
    if (timer === undefined) resolve();
  }, (error) => {
    clearTimeout(timer);
    if (!admitted) reject(error);
    else broadcastEvent(state, {
      type: "notice", level: "error", source: "omp-pulse-control",
      message: `Desktop prompt failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  });
  return promise;
}

/**
 * Deliver a phone prompt through omp's own prompt flow. Idle: starts a turn,
 * exactly as if typed. Streaming: omp queues it as a steer (or the requested
 * follow-up) into the running turn — the phone never needs to wait.
 */
async function promptSession(
  state: BridgeState,
  context: ExtensionContext,
  params: Record<string, unknown>,
): Promise<ControlReply> {
  let { text, images, deliverAs } = parsePromptParams(params);
  const streaming = isStreaming(state, context);
  const session = ownerSession(state);
  if (typeof session.prompt !== "function") {
    throw new BridgeError("This omp version cannot process desktop prompts normally; update omp and reload the desktop-control extension.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  try {
    const boundPath = currentSessionPath(context);
    const runner = session.extensionRunner;
    if (runner?.hasHandlers("input")) {
      const result = await runner.emitInput(text, images, "rpc");
      // A handler consumed it (a `fileMention` skip, a local command): omp ran
      // no turn, so the daemon must not wait for one.
      if (result.handled) return jsonResponse({ ok: true, data: { delivery: "local", isStreaming: isStreaming(state, context) } });
      // A native navigation can happen while an async handler runs. Its
      // transformed input must never leak into the newly selected session.
      assertBoundSession(state, boundPath ?? "");
      if (result.text !== undefined) text = result.text;
      if (result.images !== undefined) images = result.images.map((image) => ({ ...image, type: "image" as const }));
    }
    if (!text.trim() && !images.length) {
      return jsonResponse({ ok: true, data: { delivery: "local", isStreaming: streaming } });
    }
    const host = ownerHost(state);
    let custom: Record<string, unknown> | undefined;
    if (session.skillsSettings?.enableSkillCommands) {
      if (typeof host?.parseSkillInvocation !== "function") {
        throw new Error("This omp version cannot resolve skill invocations.");
      }
      const invocation = host.parseSkillInvocation(text);
      const skill = invocation && session.skills?.find((entry) => entry.name === invocation.name);
      if (invocation && skill) {
        if (typeof session.promptCustomMessage !== "function" || typeof host.SKILL_PROMPT_MESSAGE_TYPE !== "string") {
          throw new Error("This omp version cannot process skill prompts.");
        }
        let built: SkillPrompt;
        if (typeof host.loadSkillPrompt === "function" && typeof session.renderUserSkillPrompt === "function") {
          // Rendering authorizes model mentions on the active branch. Like
          // native RPC, check that the request is still bound after file I/O.
          const loaded = await host.loadSkillPrompt(skill, session);
          assertBoundSession(state, boundPath ?? "");
          built = session.renderUserSkillPrompt(loaded.skill, invocation, loaded.body);
        } else if (typeof session.buildUserSkillPrompt === "function") {
          built = await session.buildUserSkillPrompt(skill, invocation);
        } else if (typeof host.buildSkillPromptMessage === "function") {
          // omp 18.10.4 has no authorization step for skill arguments.
          built = await host.buildSkillPromptMessage(skill, invocation, "user");
        } else {
          throw new Error("This omp version cannot process skill prompts.");
        }
        custom = {
          customType: host.SKILL_PROMPT_MESSAGE_TYPE,
          content: images.length ? [{ type: "text", text: built.message }, ...images] : built.message,
          display: true, details: built.details, attribution: "user",
        };
      }
    }
    assertBoundSession(state, boundPath ?? "");
    if (deliverAs === "interrupt" && streaming && typeof session.abort === "function") {
      state.goalController?.controller.stopForHostAbort();
      const reason = ownerHost(state)?.USER_INTERRUPT_LABEL ?? "Interrupted by user";
      await session.abort({ reason, detachTools: true });
      assertBoundSession(state, boundPath ?? "");
    }
    await admitTurn(state, (admission) => {
      const options = {
        ...(!custom && images.length ? { images } : {}),
        streamingBehavior: deliverAs === "followUp" ? "followUp" : "steer",
        ...admission,
      };
      return custom
        ? session.promptCustomMessage!(custom, { ...options, queueChipText: text })
        : session.prompt!(text, options);
    });
  } catch (error) {
    throw new BridgeError(
      error instanceof Error && error.message
        ? `desktop rejected the prompt: ${error.message}` : "desktop rejected the prompt",
      { status: 502, code: "prompt_rejected" },
    );
  }
  return jsonResponse({
    ok: true,
    data: { delivery: streaming ? (deliverAs ?? "steer") : "prompt", isStreaming: streaming },
  });
}

function unsupportedQueueOwner(): never {
  throw new BridgeError("This omp version cannot recover the desktop queue safely; update omp and reload the desktop-control extension.", {
    status: 502, code: "unsupported_owner_api",
  });
}

/** At most this many unacknowledged records per session; the oldest go first. */
const MAX_RECOVERY_RECORDS = 64;

async function recoveryDirectory(sessionPath: string): Promise<string> {
  const directory = join(envStateDir(), "queue-recovery", createHash("sha256").update(sessionPath).digest("hex"));
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (isUnix()) await chmod(directory, 0o700);
  return directory;
}

/** Same id the daemon derives, so one owner-issued item is one record whoever journals it. */
function itemRecoveryId(itemId: string): string {
  return createHash("sha256").update(`queue-item\0${itemId}`).digest("hex").slice(0, 32);
}

async function pruneRecovery(directory: string): Promise<void> {
  const records: { file: string; modified: number }[] = [];
  for (const name of await readdir(directory)) {
    if (!name.endsWith(".json")) continue;
    const file = join(directory, name);
    records.push({ file, modified: (await stat(file)).mtimeMs });
  }
  if (records.length < MAX_RECOVERY_RECORDS) return;
  records.sort((a, b) => a.modified - b.modified || (a.file < b.file ? -1 : 1));
  for (const { file } of records.slice(0, records.length + 1 - MAX_RECOVERY_RECORDS)) await unlink(file).catch(() => undefined);
}

/**
 * The withdrawal is already committed in omp, so the journal write must come
 * before the reply: a lost connection must not lose the text. A record too
 * large for a link frame stays intact on disk and the reply carries only its
 * id; the daemon replays it one record at a time. A journal that cannot be
 * written falls back to the plain reply rather than dropping the content the
 * caller can still receive.
 */
async function retainWithdrawal(
  sessionPath: string,
  kind: "queue" | "message",
  data: Record<string, unknown>,
  itemId?: string,
): Promise<ControlReply> {
  const plain = () => jsonResponse({ ok: true, data });
  const id = itemId ? itemRecoveryId(itemId) : randomBytes(16).toString("hex");
  let directory: string;
  try {
    directory = await recoveryDirectory(sessionPath);
    const final = join(directory, `${id}.json`);
    const known = itemId !== undefined && await stat(final).then(() => true, () => false);
    if (!known) {
      await pruneRecovery(directory);
      const tmp = join(directory, `${id}.tmp`);
      const file = await open(tmp, "w", 0o600);
      try {
        await file.writeFile(JSON.stringify({ id, kind, sessionPath, ...(itemId ? { itemId } : {}), data: { ...data, recoveryId: id } }));
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(tmp, final);
    }
  } catch {
    return plain();
  }
  const withId = jsonResponse({ ok: true, data: { ...data, recoveryId: id } });
  return Buffer.byteLength(withId.json, "utf8") <= MAX_QUEUE_RESPONSE_BYTES
    ? withId
    : jsonResponse({ ok: true, data: { recoveryId: id, recoveryPending: true } });
}

function applyThinkingLevel(state: BridgeState, level: ThinkingSelector): void {
  if (level !== "auto") {
    // The concrete selector was validated against the host model.
    state.api.setThinkingLevel(level as ApiThinkingLevel);
    return;
  }
  const session = ownerSession(state);
  if (!session.setThinkingLevel || !session.configuredThinkingLevel) {
    throw new Error("automatic thinking is unavailable in this owner");
  }
  session.setThinkingLevel(level);
}

async function resumeSession(state: BridgeState, sessionPath: string): Promise<ControlReply> {
  const session = ownerSession(state);
  if (typeof session.resume !== "function") {
    throw new BridgeError("The desktop omp does not support resuming a run.", { code: "unsupported_owner_api" });
  }
  const admitted = Promise.withResolvers<void>();
  const resuming = session.resume({ onAdmitted: admitted.resolve });
  try {
    // Some resumes schedule a continuation directly, without claiming a prompt.
    await Promise.race([resuming, admitted.promise]);
  } catch (error) {
    throw new BridgeError(error instanceof Error ? error.message : "The desktop could not resume the run.", {
      status: 409, code: "resume_failed",
    });
  }
  void resuming.catch((error: unknown) => {
    if (state.boundSessionPath !== sessionPath) return;
    broadcastEvent(state, {
      type: "notice", level: "error", source: "omp-pulse-control",
      message: `Couldn't resume on the desktop: ${error instanceof Error ? error.message : String(error)}`,
    });
  });
  return jsonResponse({ ok: true });
}

async function getBtwController(state: BridgeState, session: OwnerSession): Promise<BtwControllerLike> {
  if (state.btwController && state.btwController.session === session) {
    return state.btwController.controller;
  }
  await state.btwController?.controller.close().catch(() => undefined);
  state.btwController = undefined;
  let mod: { RpcBtwController: new (session: unknown, emit: (event: unknown) => void) => BtwControllerLike };
  try {
    mod = await state.loaders.loadBtw();
  } catch {
    throw new BridgeError("Side questions are unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  if (typeof mod?.RpcBtwController !== "function") {
    throw new BridgeError("Side questions are unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  const controller = new mod.RpcBtwController(session, (event: unknown) => {
    broadcastEvent(state, event);
  });
  state.btwController = { session, controller };
  return controller;
}

async function getGoalController(state: BridgeState, session: OwnerSession): Promise<{ controller: GoalControllerLike; entry: NonNullable<BridgeState["goalController"]> }> {
  if (state.goalController && state.goalController.session === session) {
    return { controller: state.goalController.controller, entry: state.goalController };
  }
  let mod: { RpcGoalController: new (session: unknown) => GoalControllerLike };
  try {
    mod = await state.loaders.loadGoal();
  } catch {
    throw new BridgeError("Goal mode is unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  if (typeof mod?.RpcGoalController !== "function") {
    throw new BridgeError("Goal mode is unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  const controller = new mod.RpcGoalController(session);
  const entry = { session, controller, startedByBridge: false };
  state.goalController = entry;
  return { controller, entry };
}

async function getModelPicker(state: BridgeState, session: OwnerSession): Promise<{ picker: ModelPickerLike; defaultLimit: number }> {
  if (state.modelPicker && state.modelPicker.session === session) {
    return { picker: state.modelPicker.picker, defaultLimit: state.modelPicker.defaultLimit };
  }
  let mod: { RpcModelPicker: new (session: unknown) => ModelPickerLike; DEFAULT_MODEL_PICKER_LIMIT?: number };
  try {
    mod = await state.loaders.loadPicker();
  } catch {
    throw new BridgeError("The runtime that owns this conversation does not expose a model picker.", {
      status: 502, code: "unsupported_rpc",
    });
  }
  if (typeof mod?.RpcModelPicker !== "function") {
    throw new BridgeError("The runtime that owns this conversation does not expose a model picker.", {
      status: 502, code: "unsupported_rpc",
    });
  }
  const picker = new mod.RpcModelPicker(session);
  const defaultLimit = typeof mod.DEFAULT_MODEL_PICKER_LIMIT === "number" ? mod.DEFAULT_MODEL_PICKER_LIMIT : 50;
  state.modelPicker = { session, picker, defaultLimit };
  return { picker, defaultLimit };
}

async function runPlanMode(
  state: BridgeState,
  context: ExtensionContext,
  params: Record<string, unknown>,
): Promise<ControlReply> {
  const enabled = params.enabled;
  if (typeof enabled !== "boolean") {
    throw new BridgeError("enabled must be true or false", { status: 400, code: "invalid_request" });
  }
  const session = ownerSession(state);
  if (typeof session.getPlanModeState !== "function" || typeof session.setPlanModeState !== "function") {
    throw new BridgeError("Plan mode is unavailable in this omp version.", {
      status: 502, code: "unsupported_owner_api",
    });
  }
  const sm = context.sessionManager as unknown as {
    appendModeChange?: (mode: string, data?: Record<string, unknown>) => void;
    buildSessionContext?: () => { mode?: string };
    flush?: () => Promise<void>;
  };
  const current = session.getPlanModeState();
  const isCurrentlyEnabled = current?.enabled === true;
  if (enabled) {
    if (isCurrentlyEnabled) {
      return jsonResponse({ ok: true, data: { enabled: true, planFilePath: current?.planFilePath ?? "local://PLAN.md" } });
    }
    if (session.getGoalModeState?.()?.enabled || sm?.buildSessionContext?.()?.mode === "goal_paused") {
      throw new BridgeError("Exit goal mode first.");
    }
    if (session.getVibeModeState?.()?.enabled) {
      throw new BridgeError("Exit vibe mode first.");
    }
    const planFilePath = current?.planFilePath || session.getPlanReferencePath?.() || "local://PLAN.md";
    const enabledTools = session.getEnabledToolNames?.() ?? [];
    const mountedTools = session.getMountedToolCommandNames?.() ?? [];
    const registeredTools = session.getAllToolNames?.() ?? enabledTools;
    const planTools = enabledTools.filter((name) => name !== "write");
    if (session.hasBuiltInTool?.("write")) planTools.push("write");
    const previousState = current;
    session.setPlanModeState({ enabled: true, planFilePath, workflow: "parallel", reentry: Boolean(current) });
    if (typeof session.setActiveToolsByName === "function") {
      try {
        await session.setActiveToolsByName(planTools);
      } catch (error) {
        session.setPlanModeState(previousState);
        throw error;
      }
    }
    state.planSavedTools = { session, enabled: enabledTools, mounted: mountedTools, registered: registeredTools };
    if (session.isStreaming && typeof session.sendPlanModeContext === "function") {
      await session.sendPlanModeContext({ deliverAs: "steer" });
    }
    sm?.appendModeChange?.("plan", { planFilePath });
    await sm?.flush?.().catch(() => undefined);
    return jsonResponse({ ok: true, data: { enabled: true, planFilePath } });
  }
  if (!isCurrentlyEnabled) {
    return jsonResponse({ ok: true, data: { enabled: false } });
  }
  session.setPlanModeState(undefined);
  if (state.planSavedTools && state.planSavedTools.session === session) {
    const saved = state.planSavedTools;
    state.planSavedTools = undefined;
    if (typeof session.restoreNonMCPToolPresentation === "function") {
      await session.restoreNonMCPToolPresentation(saved.enabled, saved.mounted, saved.registered);
    } else if (typeof session.setActiveToolsByName === "function") {
      await session.setActiveToolsByName(saved.enabled);
    }
  }
  sm?.appendModeChange?.("none");
  await sm?.flush?.().catch(() => undefined);
  return jsonResponse({ ok: true, data: { enabled: false } });
}

async function dispatch(
  state: BridgeState,
  request: ControlRequest,
): Promise<ControlReply> {
  if (state.closed) {
    throw new BridgeError("desktop control bridge is shutting down", {
      status: 503,
      code: "shutting_down",
    });
  }
  const context = assertBoundSession(state, request.sessionPath);

  if (request.method === "answer_dialog") {
    return answerDialog(state, request.params);
  }
  // A subagent runs while the main turn does: talking to it cannot wait for idle.
  if (request.method === "agent_command") {
    return agentCommand(state, request.params);
  }
  if (request.method === "steer_subagent") {
    const subagentId = typeof request.params.subagentId === "string" ? request.params.subagentId : "";
    const message = typeof request.params.message === "string" ? request.params.message : "";
    return agentCommand(state, { cmd: "chat", agentId: subagentId, text: message });
  }
  if (request.method === "cancel_subagent") {
    const subagentId = typeof request.params.subagentId === "string" ? request.params.subagentId : "";
    return agentCommand(state, { cmd: "kill", agentId: subagentId });
  }
  if (request.method === "get_subagents") {
    return jsonResponse({ ok: true, data: { subagents: agentRoster(state) } });
  }
  if (request.method === "get_subagent_messages") {
    const subagentId = typeof request.params.subagentId === "string" ? request.params.subagentId : "";
    const fromByte = typeof request.params.fromByte === "number" ? request.params.fromByte : 0;
    const entry = agentRegistry(state)?.get?.(subagentId);
    if (!entry || entry.kind !== "sub" || typeof entry.sessionFile !== "string" || !entry.sessionFile) {
      throw new BridgeError("that agent has no transcript", { status: 404, code: "agent_missing" });
    }
    const { readRpcSubagentTranscript } = await state.loaders.loadSubagents();
    const transcript = await readRpcSubagentTranscript(entry.sessionFile, fromByte);
    return jsonResponse({ ok: true, data: transcript });
  }
  if (request.method === "set_subagent_subscription") {
    return jsonResponse({ ok: true, data: {} });
  }
  if (request.method === "get_state") {
    const api = await state.loadSpeed();
    const bound = assertBoundSession(state, request.sessionPath);
    const modelSpeed = modelSpeedState(linkedOwnerSession(state), bound.model, api);
    return jsonResponse({ ok: true, data: { ...currentState(state), modelSpeed } });
  }
  if (request.method === "get_available_commands") {
    const commands = await readCommandsJson(state);
    assertBoundSession(state, request.sessionPath);
    return { status: 200, json: `{"ok":true,"data":{"commands":${commands}}}` };
  }
  if (request.method === "get_prompt_config") {
    const api = await state.loadSpeed();
    const bound = assertBoundSession(state, request.sessionPath);
    const session = ownerSession(state);
    const base = promptConfig(session, ownerHost(state)?.VERSION);
    const fastModeTier = typeof session.isFastModeEnabled === "function" && typeof session.isUltrafastModeEnabled === "function"
      ? (session.isUltrafastModeEnabled() ? "ultrafast" : session.isFastModeEnabled() ? "fast" : "off")
      : undefined;
    const modelSpeed = modelSpeedState(session, bound.model, api);
    return jsonResponse({
      ok: true,
      data: {
        ...base,
        ...(fastModeTier !== undefined ? { fastModeTier } : {}),
        ...(modelSpeed !== undefined ? { modelSpeed } : {}),
      },
    });
  }
  if (request.method === "get_model_mention_choices") {
    const session = ownerSession(state);
    // Typing "@" must not wait on the network behind the settings queue: the
    // next mention sees whatever this finds.
    void refreshModels(session.modelRegistry);
    return jsonResponse({ ok: true, data: { choices: modelMentionChoices(session) } });
  }
  if (request.method === "get_model_picker") {
    const session = ownerSession(state);
    const { picker, defaultLimit } = await getModelPicker(state, session);
    const limit = typeof request.params.limit === "number" ? request.params.limit : defaultLimit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new BridgeError("The model picker limit must be between 1 and 200.");
    }
    const query = typeof request.params.query === "string" ? request.params.query : "";
    await refreshModels(session.modelRegistry);
    assertBoundSession(state, request.sessionPath);
    return jsonResponse({ ok: true, data: picker.query(query, limit) });
  }
  if (request.method === "get_session_stats") {
    const session = ownerSession(state);
    if (typeof session.getSessionStats !== "function") {
      throw new BridgeError("Session stats are unavailable in this omp version.", { code: "unsupported_owner_api" });
    }
    await session.hydratePersistedSubagents?.().catch(() => undefined);
    return jsonResponse({ ok: true, data: session.getSessionStats() });
  }
  if (request.method === "get_available_thinking_levels") {
    const session = ownerSession(state);
    if (typeof session.getAvailableThinkingLevels !== "function") {
      throw new BridgeError("Thinking levels are unavailable in this omp version.", { code: "unsupported_owner_api" });
    }
    return jsonResponse({ ok: true, data: { levels: ["off", ...session.getAvailableThinkingLevels()] } });
  }
  if (request.method === "get_last_assistant_text") {
    const session = ownerSession(state);
    const text = typeof session.getLastAssistantText === "function" ? (session.getLastAssistantText() ?? null) : null;
    return jsonResponse({ ok: true, data: { text } });
  }
  if (request.method === "get_messages" || request.method === "get_messages_page") {
    const session = ownerSession(state);
    const messages = Array.isArray(session.messages) ? session.messages : [];
    if (request.method === "get_messages") {
      return jsonResponse({ ok: true, data: { messages } });
    }
    const limit = typeof request.params.limit === "number" && request.params.limit > 0
      ? Math.min(Math.trunc(request.params.limit), 200)
      : 50;
    const offset = typeof request.params.offset === "number" && request.params.offset >= 0
      ? Math.trunc(request.params.offset)
      : Math.max(0, messages.length - limit);
    return jsonResponse({
      ok: true,
      data: { messages: messages.slice(offset, offset + limit), total: messages.length, offset },
    });
  }
  if (request.method === "btw") {
    const session = ownerSession(state);
    const question = typeof request.params.question === "string" ? request.params.question : "";
    const recordId = typeof request.params.recordId === "string" ? request.params.recordId : undefined;
    const inject = request.params.inject === true;
    const controller = await getBtwController(state, session);
    const record = await controller.ask(question, recordId, inject);
    return jsonResponse({ ok: true, data: { record } });
  }
  if (request.method === "btw_cancel") {
    const session = ownerSession(state);
    const recordId = typeof request.params.recordId === "string" ? request.params.recordId : undefined;
    const controller = await getBtwController(state, session);
    return jsonResponse({ ok: true, data: { cancelled: controller.cancel(recordId) } });
  }
  if (request.method === "get_btw_history") {
    const session = ownerSession(state);
    const controller = await getBtwController(state, session);
    return jsonResponse({ ok: true, data: { records: await controller.history() } });
  }
  if (request.method === "goal") {
    const session = ownerSession(state);
    const op = typeof request.params.op === "string" ? request.params.op : "";
    if (op === "get" && !state.goalController) {
      const current = session.getGoalModeState?.();
      return jsonResponse({ ok: true, data: { goal: current?.goal ?? null, state: current ?? null } });
    }
    const { controller, entry } = await getGoalController(state, session);
    if (op === "create" || op === "resume") entry.startedByBridge = true;
    else if (op === "pause" || op === "drop") entry.startedByBridge = false;
    const data = await controller.handle(request.params);
    return jsonResponse({ ok: true, data });
  }
  if (request.method === "plan_mode") {
    return runPlanMode(state, context, request.params);
  }
  if (request.method === "export_html") {
    const session = ownerSession(state);
    const outputPath = typeof request.params.outputPath === "string" ? request.params.outputPath : "";
    if (!outputPath) throw new BridgeError("outputPath required");
    if (typeof session.exportToHtml !== "function") {
      throw new BridgeError("HTML export is unavailable in this omp version.", { code: "unsupported_owner_api" });
    }
    const path = await session.exportToHtml(outputPath);
    return jsonResponse({ ok: true, data: { path } });
  }
  if (request.method === "get_session_controls" || request.method === "set_cost_caps") {
    return conversationControls(state, request);
  }
  if (request.method === "session_command") return runConversationSlash(state, request);
  if (request.method === "set_auto_compaction") {
    const session = ownerSession(state);
    const enabled = request.params.enabled;
    if (typeof enabled !== "boolean") throw new BridgeError("enabled must be true or false");
    if (!session.setAutoCompactionEnabled) throw new BridgeError("This desktop omp does not support automatic compaction control.", { code: "unsupported_owner_api" });
    session.setAutoCompactionEnabled(enabled);
    return jsonResponse({ ok: true, data: { enabled: session.autoCompactionEnabled } });
  }
  if (request.method === "set_auto_retry") {
    const session = ownerSession(state);
    const enabled = request.params.enabled;
    if (typeof enabled !== "boolean") throw new BridgeError("enabled must be true or false");
    if (typeof session.setAutoRetryEnabled !== "function") {
      throw new BridgeError("This desktop omp does not support automatic retry control.", { code: "unsupported_owner_api" });
    }
    session.setAutoRetryEnabled(enabled);
    return jsonResponse({ ok: true, data: { enabled: session.autoRetryEnabled ?? enabled } });
  }
  if (request.method === "abort_retry") {
    const session = ownerSession(state);
    if (typeof session.abortRetry !== "function") {
      throw new BridgeError("This desktop omp cannot cancel retries.", { code: "unsupported_owner_api" });
    }
    session.abortRetry();
    return jsonResponse({ ok: true, data: {} });
  }
  if (request.method === "abort_branch_summary") {
    const session = ownerSession(state);
    if (typeof session.abortBranchSummary !== "function") {
      throw new BridgeError("This desktop omp cannot cancel branch summaries.", { code: "unsupported_owner_api" });
    }
    session.abortBranchSummary();
    return jsonResponse({ ok: true, data: {} });
  }
  if (request.method === "set_steering_mode") {
    const session = ownerSession(state);
    const mode = request.params.mode;
    if (mode !== "all" && mode !== "one-at-a-time") throw new BridgeError('mode must be "all" or "one-at-a-time"');
    if (typeof session.setSteeringMode !== "function") {
      throw new BridgeError("This desktop omp does not support changing steering mode.", { code: "unsupported_owner_api" });
    }
    session.setSteeringMode(mode);
    return jsonResponse({ ok: true, data: { mode } });
  }
  if (request.method === "set_follow_up_mode") {
    const session = ownerSession(state);
    const mode = request.params.mode;
    if (mode !== "all" && mode !== "one-at-a-time") throw new BridgeError('mode must be "all" or "one-at-a-time"');
    if (typeof session.setFollowUpMode !== "function") {
      throw new BridgeError("This desktop omp does not support changing follow-up mode.", { code: "unsupported_owner_api" });
    }
    session.setFollowUpMode(mode);
    return jsonResponse({ ok: true, data: { mode } });
  }
  if (request.method === "set_interrupt_mode") {
    const session = ownerSession(state);
    const mode = request.params.mode;
    if (mode !== "immediate" && mode !== "wait") throw new BridgeError('mode must be "immediate" or "wait"');
    if (typeof session.setInterruptMode !== "function") {
      throw new BridgeError("This desktop omp does not support changing interrupt mode.", { code: "unsupported_owner_api" });
    }
    session.setInterruptMode(mode);
    return jsonResponse({ ok: true, data: { mode } });
  }
  if (request.method === "set_fast_mode") {
    const session = ownerSession(state);
    const enabled = request.params.enabled;
    if (typeof enabled !== "boolean") throw new BridgeError("enabled must be true or false");
    if (typeof session.setFastMode !== "function") {
      throw new BridgeError("Fast mode is unavailable in this omp version.", { code: "unsupported_owner_api" });
    }
    const applied = session.setFastMode(enabled);
    if (enabled && !applied) {
      throw new BridgeError("Fast mode is unavailable for the current model.");
    }
    return jsonResponse({
      ok: true,
      data: {
        enabled: session.isFastModeEnabled?.() ?? enabled,
        active: session.isFastModeActive?.() ?? false,
      },
    });
  }
  if (request.method === "set_slow_mode") {
    const session = ownerSession(state);
    const enabled = request.params.enabled;
    if (typeof enabled !== "boolean") throw new BridgeError("enabled must be true or false");
    if (typeof session.setSlowMode !== "function") {
      throw new BridgeError("Slow mode is unavailable in this omp version.", { code: "unsupported_owner_api" });
    }
    const applied = session.setSlowMode(enabled);
    if (enabled && !applied) {
      throw new BridgeError("Slow mode is unavailable for the current model.");
    }
    return jsonResponse({
      ok: true,
      data: { enabled: session.isSlowModeEnabled?.() ?? enabled },
    });
  }
  if (request.method === "set_cache_warming") {
    const session = ownerSession(state);
    const mode = request.params.mode;
    if (mode !== "off" && mode !== "streaming" && mode !== "idle") throw new BridgeError("Choose Off, Streaming or Idle.");
    if (!session.setCacheWarmingMode) throw new BridgeError("This desktop omp does not support cache warming control.", { code: "unsupported_owner_api" });
    return jsonResponse({ ok: true, data: { mode: session.setCacheWarmingMode(mode) } });
  }

  // Prompts and aborts are the reason a phone exists: they must work while
  // the agent is mid-turn, so they sit above the settings idle gate.
  if (request.method === "prompt") {
    return promptSession(state, context, request.params);
  }
  if (request.method === "abort") {
    state.goalController?.controller.stopForHostAbort();
    context.abort();
    return jsonResponse({ ok: true, data: currentState(state) });
  }
  if (request.method === "resume") {
    return resumeSession(state, request.sessionPath);
  }
  if (request.method === "abort_and_deliver_queue") {
    const session = ownerSession(state);
    if (!supportedRunControls(session).deliverQueue || typeof session.abort !== "function") {
      throw new BridgeError("The desktop omp cannot interrupt and deliver queued input.", { code: "unsupported_owner_api" });
    }
    if (!session.isStreaming || !session.hasInterruptibleInput) {
      return jsonResponse({ ok: true, data: { aborted: false } });
    }
    const reason = ownerHost(state)?.USER_INTERRUPT_LABEL ?? "Interrupted by user";
    await session.abort({ reason, deliverQueuedMessages: true, detachTools: true });
    return jsonResponse({ ok: true, data: { aborted: true } });
  }
  if (request.method === "abort_and_restore_queue") {
    const session = ownerSession(state);
    // Check both authoritative APIs before withdrawing anything. A boolean
    // remove or text-only queue snapshot cannot recover the user's photos.
    if (typeof session.clearQueue !== "function" || typeof session.abort !== "function") {
      unsupportedQueueOwner();
    }
    const queue = session.clearQueue({ forInterrupt: true });
    // Persist before awaiting abort or replying: losing either connection
    // must not make the withdrawal disappear with its caller.
    const recovered = queue.steering.length + queue.followUp.length > 0;
    const response = recovered
      ? await retainWithdrawal(request.sessionPath, "queue", { ...queue })
      : jsonResponse({ ok: true, data: queue });
    // A redirect with recovered input lets Bash/eval background eligible
    // work. A plain Stop with nothing to recover stops the tools too.
    state.goalController?.controller.stopForHostAbort();
    await session.abort({
      reason: ownerHost(state)?.USER_INTERRUPT_LABEL ?? "Interrupted by user",
      detachTools: recovered,
    });
    return response;
  }
  if (request.method === "remove_queued_message") {
    const { itemId, queue } = request.params;
    if (typeof itemId !== "string" || !itemId || (queue !== "steering" && queue !== "followUp")) {
      throw new BridgeError('itemId must identify a held message and queue must be "steering" or "followUp"');
    }
    const session = ownerSession(state);
    if (!state.queueAccess.snapshot(session)) unsupportedQueueOwner();
    const taken = state.queueAccess.take(session, queue, itemId);
    return taken
      ? retainWithdrawal(request.sessionPath, "message", {
        removed: true, text: taken.text, ...(taken.images?.length ? { images: taken.images } : {}),
      }, itemId)
      : jsonResponse({ ok: true, data: { removed: false } });
  }
  if (request.method === "promote_queued_message") {
    const session = ownerSession(state);
    const { itemId, message } = request.params;
    if (typeof itemId === "string" && itemId) {
      const promoted = state.queueAccess.promote(session, itemId);
      return jsonResponse({ ok: true, data: { promoted } });
    }
    if (typeof message === "string" && typeof session.promoteQueuedMessage === "function") {
      return jsonResponse({ ok: true, data: { promoted: session.promoteQueuedMessage(message) } });
    }
    throw new BridgeError("itemId or message is required to promote a queued message.");
  }
  // Renaming writes a title entry through omp's own session API, the same
  // call `/rename` makes on the laptop; it is safe mid-turn, like a prompt.
  if (request.method === "set_session_name") {
    const name = typeof request.params.name === "string" ? request.params.name.trim() : "";
    if (!name || name.length > 200) {
      throw new BridgeError("session name must be 1-200 characters", {
        status: 400,
        code: "invalid_name",
      });
    }
    await state.api.setSessionName(name);
    return jsonResponse({ ok: true, data: { name: state.api.getSessionName() ?? name } });
  }

  if (request.method === "close_if_idle") {
    // An open dialog is someone mid-answer at the laptop (a /model picker is
    // open while idle), or a turn waiting on input: neither is closable.
    const busy = (session: ExtensionContext) =>
      state.runState !== "idle" || state.promptAdmitting > 0 || !session.isIdle() || session.hasPendingMessages() ||
      state.dialogs.size > 0 || pendingPlanReview(session) !== undefined;
    if (busy(context)) {
      return jsonResponse({
        ok: false,
        code: "turn_running",
        error: "A reply is running or waiting for input. Nothing was closed.",
      });
    }
    // The control queue serializes this check against phone prompts. Refuse
    // future bridge calls before asking omp to exit at its next idle boundary.
    state.closed = true;
    setTimeout(() => {
      try {
        const current = assertBoundSession(state, request.sessionPath);
        if (busy(current)) {
          state.closed = false;
          return;
        }
        current.shutdown();
      } catch {
        state.closed = false;
      }
    }, 0);
    return jsonResponse({ ok: true, data: { shutdownRequested: true } });
  }

  if (request.method === "execute_bash") {
    const command = typeof request.params.command === "string" ? request.params.command : "";
    if (!command.trim()) {
      throw new BridgeError("Type a command to run.", { status: 400, code: "bad_request" });
    }
    const session = ownerSession(state);
    if (typeof session.executeBash !== "function") {
      throw new BridgeError("This omp version cannot run shell commands over the desktop link.", {
        status: 501,
        code: "unsupported_owner_api",
      });
    }
    const excludeFromContext = request.params.excludeFromContext === true;
    const runId = typeof request.params.runId === "string" ? request.params.runId : "";
    let pending = "";
    let timer: Timer | undefined;
    const flushChunk = () => {
      timer = undefined;
      if (!pending || !runId) return;
      const text = pending;
      pending = "";
      broadcastEvent(state, { type: "bash_output", id: runId, text });
    };
    const onChunk = runId
      ? (chunk: string) => {
        if (!chunk) return;
        pending += chunk;
        if (pending.length > 64 * 1024) pending = pending.slice(pending.length - 64 * 1024);
        if (!timer) timer = setTimeout(flushChunk, 100);
      }
      : undefined;
    try {
      const result = await session.executeBash(command, onChunk, { excludeFromContext, useUserShell: true });
      return jsonResponse({ ok: true, result });
    } finally {
      if (timer) clearTimeout(timer);
      pending = "";
    }
  }

  if (request.method === "abort_bash") {
    const session = ownerSession(state);
    if (typeof session.abortBash !== "function") {
      throw new BridgeError("This omp version cannot abort shell commands over the desktop link.", {
        status: 501,
        code: "unsupported_owner_api",
      });
    }
    session.abortBash();
    return jsonResponse({ ok: true, data: { aborted: true } });
  }

  if (request.method === "tree_label") {
    const entryId = typeof request.params.entryId === "string" ? request.params.entryId : "";
    const raw = typeof request.params.label === "string" ? request.params.label.trim() : "";
    const sm = context.sessionManager as unknown as {
      getEntry?: (id: string) => unknown;
      appendLabelChange?: (id: string, label: string | undefined) => void;
      flush?: () => Promise<void>;
    };
    if (typeof sm?.appendLabelChange !== "function") {
      throw new BridgeError("This omp version cannot label messages over the desktop link.", {
        status: 501,
        code: "unsupported_owner_api",
      });
    }
    if (!entryId || !sm.getEntry?.(entryId)) {
      throw new BridgeError("That message is no longer in this conversation.", { status: 404, code: "not_found" });
    }
    sm.appendLabelChange(entryId, raw || undefined);
    await sm.flush?.();
    return jsonResponse({ ok: true, data: { label: raw || null } });
  }

  if (request.method === "set_todos") {
    return commitTodos(state, context, request.params);
  }

  assertIdle(state, context);

  if (request.method === "clear_context") {
    const session = ownerSession(state);
    if (typeof session.resetSessionContext !== "function") {
      throw new BridgeError("This desktop omp cannot clear context over the desktop link.", {
        status: 501, code: "unsupported_owner_api",
      });
    }
    if (session.isCompacting && typeof session.abortCompaction === "function") {
      session.abortCompaction();
      for (let i = 0; i < 100 && session.isCompacting; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    const cleared = await session.resetSessionContext();
    if (!cleared) {
      throw new BridgeError("Could not clear context while the conversation is busy.", {
        status: 409, code: "session_busy",
      });
    }
    return jsonResponse({ ok: true, data: { cleared: true } });
  }

  if (request.method === "tree_goto") {
    const entryId = typeof request.params.entryId === "string" ? request.params.entryId : "";
    const summarize = request.params.summarize === true;
    const customInstructions = typeof request.params.customInstructions === "string"
      ? request.params.customInstructions
      : undefined;
    const session = ownerSession(state);
    const sm = context.sessionManager as unknown as {
      getEntry?: (id: string) => unknown;
      appendCustomEntry?: (type: string, data: Record<string, unknown>) => void;
      flush?: () => Promise<void>;
    };
    if (typeof session.navigateTree !== "function" || typeof sm?.appendCustomEntry !== "function") {
      throw new BridgeError("This omp version cannot navigate the conversation tree over the desktop link.", {
        status: 501,
        code: "unsupported_owner_api",
      });
    }
    if (!entryId || !sm.getEntry?.(entryId)) {
      throw new BridgeError("That message is no longer in this conversation.", { status: 404, code: "not_found" });
    }
    const result = await session.navigateTree(entryId, {
      summarize,
      ...(customInstructions !== undefined ? { customInstructions } : {}),
      requireIdle: true,
    });
    if (result?.cancelled || result?.aborted) {
      return jsonResponse({ ok: true, data: { cancelled: true, ...(result.aborted ? { aborted: true } : {}) } });
    }
    sm.appendCustomEntry("omp-pulse-goto", { targetId: entryId });
    await sm.flush?.();
    return jsonResponse({
      ok: true,
      data: { cancelled: false, ...(result?.editorText ? { editorText: result.editorText } : {}) },
    });
  }

  if (request.method === "compact") {
    return compactSession(state, context, request.params);
  }

  if (request.method === "set_model_speed") {
    const api = await state.loadSpeed();
    const bound = assertBoundSession(state, request.sessionPath);
    assertIdle(state, bound);
    const session = ownerSession(state);
    try {
      return jsonResponse({ ok: true, data: { modelSpeed: applyModelSpeed(session, bound.model, api, request.params) } });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      throw new BridgeError(error.message);
    }
  }

  if (request.method === "set_thinking_level") {
    const model = context.model;
    const level = validateThinkingLevel(request.params.level, model, linkedOwnerSession(state)?.getAvailableEffortSelectors?.());
    try {
      applyThinkingLevel(state, level);
    } catch {
      throw new BridgeError("failed to set thinking level", {
        status: 502,
        code: "thinking_level_failed",
        data: actualStateOrUndefined(state),
      });
    }
    const actual = currentState(state);
    const expected = level;
    if ((actual.configuredThinkingLevel ?? actual.thinkingLevel) !== expected) {
      throw new BridgeError("thinking level was not applied", {
        status: 502,
        code: "thinking_level_not_applied",
        data: actual,
      });
    }
    return jsonResponse({ ok: true, data: actual });
  }

  const { provider, modelId, thinkingLevel, hasThinkingLevel, role } =
    parseModelParams(request.params);
  const model = await findModel(state, provider, modelId);
  assertBoundSession(state, request.sessionPath);
  if (!isRecord(model) || model.provider !== provider || model.id !== modelId) {
    throw new BridgeError("omp on your computer does not have this model. Check that it is signed in to this provider there.", {
      status: 404,
      code: "model_not_found",
    });
  }
  const session = linkedOwnerSession(state);
  const currentLevels = sameModel(context.model, model) ? session?.getAvailableEffortSelectors?.() : undefined;
  const level = hasThinkingLevel ? validateThinkingLevel(thinkingLevel, model, currentLevels) : undefined;

  try {
    if (role !== undefined && role !== "default") {
      if (typeof session?.setModel !== "function") {
        throw new BridgeError("The desktop omp does not support selecting a model by role.", { code: "unsupported_owner_api" });
      }
      await session.setModel(model, role);
    } else if (await state.api.setModel(model) === false) {
      throw new BridgeError("requested model has no available credentials", {
        status: 502,
        code: "model_unavailable",
        data: actualStateOrUndefined(state),
      });
    }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError("failed to set model", {
      status: 502,
      code: "model_change_failed",
      data: actualStateOrUndefined(state),
    });
  }

  let actual = currentState(state);
  if (!sameModel(context.model, model)) {
    throw new BridgeError("model change was not applied", {
      status: 502,
      code: "model_not_applied",
      data: actual,
    });
  }

  if (level !== undefined) {
    try {
      validateThinkingLevel(level, context.model, actual.thinkingLevels);
      applyThinkingLevel(state, level);
    } catch {
      actual = actualStateOrUndefined(state) ?? actual;
      throw new BridgeError("model changed but thinking level failed", {
        status: 502,
        code: "partial_apply",
        data: actual,
      });
    }
    actual = currentState(state);
    const expected = level;
    if ((actual.configuredThinkingLevel ?? actual.thinkingLevel) !== expected) {
      throw new BridgeError(
        "model changed but thinking level was not applied",
        {
          status: 502,
          code: "partial_apply",
          data: actual,
        },
      );
    }
  }

  return jsonResponse({ ok: true, data: actual });
}

function enqueue<T>(
  state: BridgeState,
  operation: () => Promise<T> | T,
): Promise<T> {
  const next = state.operationTail.then(operation, operation) as Promise<T>;
  state.operationTail = next.catch(() => undefined);
  return next;
}

/**
 * Stop using the current socket, if any, without scheduling a dial. The
 * handlers are cleared first: a socket this file let go of must not report
 * back into a newer one's state.
 */
function detachLink(state: BridgeState, reason: string): void {
  const socket = state.socket;
  state.socket = undefined;
  const linkedAt = state.linkedAt;
  state.linkedAt = undefined;
  resetStreamState(state);
  if (linkedAt !== undefined && Date.now() - linkedAt >= STABLE_LINK_MS) {
    state.reconnectAttempt = 0;
  }
  if (!socket) return;
  socket.onopen = null;
  socket.onmessage = null;
  socket.onclose = null;
  socket.onerror = null;
  try {
    socket.close(1000, reason);
  } catch {
    // Already closed, or never opened.
  }
}

function scheduleDial(state: BridgeState): void {
  if (state.closed || state.reconnectTimer !== undefined) return;
  const last = RECONNECT_DELAYS_MS.length - 1;
  const delay = RECONNECT_DELAYS_MS[Math.min(state.reconnectAttempt, last)];
  state.reconnectAttempt = Math.min(state.reconnectAttempt + 1, last);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = undefined;
    void openLink(state);
  }, delay);
  // Never hold the user's omp open for a daemon that is not there.
  state.reconnectTimer.unref?.();
}

/** The socket ended or misbehaved: let go of it and dial again. */
function dropLink(state: BridgeState, socket: LinkSocket, reason: string): void {
  if (state.socket !== socket) return;
  detachLink(state, reason);
  scheduleDial(state);
}

/**
 * Queue one frame for the daemon. A daemon that stopped draining is dropped
 * instead of buffered without bound inside the user's omp; the link redials
 * and the phone catches up from the session file.
 */
function sendFrame(state: BridgeState, socket: LinkSocket, frame: string): boolean {
  if (state.socket !== socket || state.linkedAt === undefined) return false;
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    dropLink(state, socket, "daemon is not reading");
    return false;
  }
  try {
    socket.send(frame);
    return true;
  } catch {
    dropLink(state, socket, "send failed");
    return false;
  }
}

/**
 * Send one agent event to the daemon. Not serialised at all while no daemon
 * is linked, so an unpaired desktop pays nothing per token.
 */
function resetStreamState(state: BridgeState): void {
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

function broadcastAssistantUpdate(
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

function broadcastEvent(state: BridgeState, event: unknown): boolean {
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

function forgetRun(state: BridgeState): void {
  state.lastReply = undefined;
  state.unheardEnd = undefined;
  state.unwatchRun?.();
  state.unwatchRun = undefined;
}

/** The agent has stopped: the turn is over, or it waits for background work. */
function runStopped(state: BridgeState, event: Record<string, unknown>, runState: "idle" | "awaiting"): void {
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
function missedEvents(state: BridgeState): Record<string, unknown>[] {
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

const MAX_FEEDBACK_ENTRIES = 64;
const MAX_FEEDBACK_NOTICES = 32;
const MAX_FEEDBACK_BYTES = 256 * 1024;
const MAX_FEEDBACK_FRAME_BYTES = 64 * 1024;
const FEEDBACK_NOTICE_TTL_MS = 5 * 60 * 1000;

function internalFeedbackText(value: unknown): boolean {
  return typeof value === "string" &&
    (value.startsWith("omp-pulse:") || value.startsWith("omp-pulse-out:"));
}

function removeFeedback(state: BridgeState, key: string): void {
  const previous = state.feedback.get(key);
  if (!previous) return;
  state.feedbackBytes -= previous.bytes;
  state.feedback.delete(key);
}

function feedbackRequests(state: BridgeState): FeedbackFrame[] {
  const now = Date.now();
  for (const [key, entry] of state.feedback) {
    if (entry.notice && now - entry.received >= FEEDBACK_NOTICE_TTL_MS) {
      removeFeedback(state, key);
    }
  }
  return [...state.feedback.values()].map((entry) => entry.frame);
}

function publishFeedback(
  state: BridgeState,
  method: string,
  fields: Record<string, unknown>,
): void {
  const context = state.context;
  if (state.closed || !context || currentSessionPath(context) !== state.feedbackSessionPath) return;
  if (["statusKey", "widgetKey", "message"].some((key) => internalFeedbackText(fields[key]))) return;
  const frame: FeedbackFrame = {
    type: "extension_ui_request",
    id: `pulse-ui:${state.feedbackInstance}:${++state.feedbackSequence}`,
    method,
    ...fields,
  };
  const notice = method === "notify";
  const key = method === "setStatus" ? `status:${fields.statusKey}` :
    method === "setWidget" ? `widget:${fields.widgetKey}` :
      notice ? `notice:${frame.id}` : "editor";
  feedbackRequests(state);
  removeFeedback(state, key);
  const present = method === "setStatus" ? typeof fields.statusText === "string" :
    method === "setWidget" ? Array.isArray(fields.widgetLines) : true;
  const bytes = Buffer.byteLength(JSON.stringify(frame));
  if (present && bytes <= MAX_FEEDBACK_FRAME_BYTES) {
    if (notice) {
      const notices = [...state.feedback].filter(([, entry]) => entry.notice);
      if (notices.length >= MAX_FEEDBACK_NOTICES) removeFeedback(state, notices[0][0]);
    }
    while (state.feedback.size >= MAX_FEEDBACK_ENTRIES || state.feedbackBytes + bytes > MAX_FEEDBACK_BYTES) {
      const oldest = state.feedback.keys().next().value;
      if (oldest === undefined) break;
      removeFeedback(state, oldest);
    }
    state.feedback.set(key, { frame, bytes, received: Date.now(), notice });
    state.feedbackBytes += bytes;
  }
  broadcastEvent(state, frame);
}

/**
 * Wrap the runner's shared UI: omp can give individual extension handlers a
 * facade, so patching one handler's UI misses notices from other extensions.
 * Mutate only real methods, call the terminal implementation first, and restore
 * our wrappers on shutdown/object replacement. Never synthesize unsupported UI.
 */
function mirrorFeedbackUI(state: BridgeState, ui: ExtensionContext["ui"]): void {
  if (state.feedbackUI === ui) return;
  if (state.feedbackUI !== undefined) {
    state.feedback.clear();
    state.feedbackBytes = 0;
    broadcastEvent(state, { type: "extension_ui_snapshot", requests: [] });
  }
  state.restoreFeedbackUI?.();
  state.feedbackUI = ui;
  if (!ui) return;
  const restores: Array<() => void> = [];
  const forward = (method: string, fields: Record<string, unknown>) => {
    if (state.feedbackUI !== ui) return;
    // Mirroring must never change the result/exception of a terminal UI call.
    try { publishFeedback(state, method, fields); } catch { /* terminal already handled it */ }
  };
  if (typeof ui.notify === "function") {
    const original = ui.notify;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forward("notify", { message: args[0], notifyType: args[1] });
      return result;
    };
    ui.notify = wrapped;
    restores.push(() => { if (ui.notify === wrapped) ui.notify = original; });
  }
  if (typeof ui.setStatus === "function") {
    const original = ui.setStatus;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forward("setStatus", { statusKey: args[0], statusText: args[1] });
      return result;
    };
    ui.setStatus = wrapped;
    restores.push(() => { if (ui.setStatus === wrapped) ui.setStatus = original; });
  }
  // An extension can hand the phone its own lines (`mirrorLines`) when what it
  // draws in the terminal is not what Pulse should show, e.g. a JSON payload
  // Pulse renders as a card while the terminal gets a two-line strip.
  const forwardWidget = (widgetKey: unknown, content: unknown, options: unknown) => {
    const { mirrorLines: mirror, placement: widgetPlacement } =
      (options ?? {}) as { mirrorLines?: unknown; placement?: unknown };
    const textual = (value: unknown): value is string[] => Array.isArray(value) && value.every((line) => typeof line === "string");
    if (textual(mirror)) forward("setWidget", { widgetKey, widgetLines: [...mirror], widgetPlacement });
    else if (content === undefined || textual(content)) {
      // Like RPC mode, custom component factories remain terminal-only.
      forward("setWidget", { widgetKey, widgetLines: content === undefined ? undefined : [...content], widgetPlacement });
    } else {
      // A terminal component replaces any previously mirrored text widget.
      forward("setWidget", { widgetKey });
    }
  };
  if (typeof ui.setWidget === "function") {
    const original = ui.setWidget;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forwardWidget(args[0], args[1], args[2]);
      return result;
    };
    ui.setWidget = wrapped;
    restores.push(() => { if (ui.setWidget === wrapped) ui.setWidget = original; });
  }
  // omp gives each extension a facade whose setWidget calls this host method
  // with the extension's path first, so the wrapper above never sees it. Not in
  // the public UI type. Keys are per owner in omp and stay as the phone knew them.
  const owned = ui as unknown as { setOwnedWidget?: (owner: string, key: string, content: unknown, options?: unknown) => void };
  if (typeof owned.setOwnedWidget === "function") {
    const original = owned.setOwnedWidget;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forwardWidget(args[1], args[2], args[3]);
      return result;
    };
    owned.setOwnedWidget = wrapped;
    restores.push(() => { if (owned.setOwnedWidget === wrapped) owned.setOwnedWidget = original; });
  }
  if (typeof ui.setEditorText === "function") {
    const original = ui.setEditorText;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      forward("set_editor_text", { text: args[0] });
      return result;
    };
    ui.setEditorText = wrapped;
    restores.push(() => { if (ui.setEditorText === wrapped) ui.setEditorText = original; });
  }
  if (typeof ui.pasteToEditor === "function" && typeof ui.getEditorText === "function") {
    const original = ui.pasteToEditor;
    const wrapped: typeof original = function(...args) {
      const result = original.apply(ui, args);
      // Paste inserts at the terminal cursor; mirror the actual resulting draft.
      try { forward("set_editor_text", { text: ui.getEditorText() }); } catch { /* terminal is authoritative */ }
      return result;
    };
    ui.pasteToEditor = wrapped;
    restores.push(() => { if (ui.pasteToEditor === wrapped) ui.pasteToEditor = original; });
  }
  state.restoreFeedbackUI = () => {
    for (const restore of restores) restore();
    state.feedbackUI = undefined;
    state.restoreFeedbackUI = undefined;
  };
}

/** omp's blocking dialog methods and the position of their dialog-options argument. */
const DIALOG_OPTIONS_INDEX = {
  select: 2,
  confirm: 2,
  input: 2,
  editor: 2,
  askDialog: 1,
  formDialog: 1,
  declinableFormDialog: 1,
  approve: 1,
} as const;
type DialogMethod = keyof typeof DIALOG_OPTIONS_INDEX;
const DIALOG_METHODS: readonly DialogMethod[] = ["select", "confirm", "input", "editor", "askDialog", "formDialog", "declinableFormDialog", "approve"];
type DialogFunction = (...args: unknown[]) => unknown;
type DialogUI = Partial<Record<DialogMethod, DialogFunction>>;
/** A dialog larger than this stays terminal-only rather than ride every hello. */
const MAX_DIALOG_FRAME_BYTES = 256 * 1024;
/** omp shows one dialog at a time and queues the rest; more than this is a runaway. */
const MAX_PENDING_DIALOGS = 64;
/** Leave room for the choices on a phone; longer drafts remain in the terminal. */
const MAX_PLAN_PREVIEW_CHARS = 4_000;

/** How one terminal dialog is put to a phone, and what a phone's reply means to it. */
interface DialogPlan {
  /** The request in the shape `omp --mode rpc-ui` gives the same dialog. */
  request: Record<string, unknown> & { method: string };
  /** The terminal method's result for a phone's answer; throws when it does not fit. */
  answered(response: Record<string, unknown>): unknown;
  /** The terminal method's result when the phone dismisses the dialog. */
  cancelled: unknown;
}

interface PendingDialog {
  /** The current private wire request, re-keyed on each hello. */
  frame: FeedbackFrame;
  expiresAt?: number;
  /** Apply a phone's `extension_ui_response`; throws when it does not fit. */
  settle(response: Record<string, unknown>): void;
}

function invalidAnswer(message: string): BridgeError {
  return new BridgeError(message, { status: 400, code: "invalid_answer" });
}

function dialogGone(): BridgeError {
  return new BridgeError("that question is no longer waiting", { status: 409, code: "dialog_gone" });
}

function answerText(response: Record<string, unknown>): string {
  if (typeof response.value !== "string") throw invalidAnswer("this question takes a text answer");
  return response.value;
}

function selectPlan(title: unknown, items: unknown, given: unknown): DialogPlan | undefined {
  if (typeof title !== "string" || !Array.isArray(items) || items.length === 0) return undefined;
  const labels: string[] = [];
  const details: Array<{ description?: string }> = [];
  for (const item of items) {
    const label = typeof item === "string" ? item : isRecord(item) && typeof item.label === "string" ? item.label : undefined;
    if (label === undefined) return undefined;
    labels.push(label);
    details.push(isRecord(item) && typeof item.description === "string" ? { description: item.description } : {});
  }
  const described = details.some((detail) => detail.description !== undefined);
  const { selectionMarker, checkedIndices, markableCount, initialIndex, approval, toolCallId, parentToolCallId } = isRecord(given) ? given : {};
  return {
    request: {
      method: "select", title, options: labels, ...(described ? { optionDetails: details } : {}),
      ...(selectionMarker === "radio" || selectionMarker === "checkbox" ? { selectionMarker } : {}),
      ...(Array.isArray(checkedIndices) && checkedIndices.every(Number.isSafeInteger) ? { checkedIndices: [...checkedIndices] } : {}),
      ...(Number.isSafeInteger(markableCount) ? { markableCount } : {}),
      ...(Number.isSafeInteger(initialIndex) ? { initialIndex } : {}),
      // As omp's own RPC host forwards them (rpc-mode.ts requestRpcDialog).
      ...(approval === true ? { approval } : {}),
      ...(typeof toolCallId === "string" ? { toolCallId } : {}),
      ...(typeof parentToolCallId === "string" ? { parentToolCallId } : {}),
    },
    answered: (response) => {
      const value = answerText(response);
      if (!labels.includes(value)) throw invalidAnswer("pick one of the offered options");
      return value;
    },
    cancelled: undefined,
  };
}

/** `ask` as one request carrying every question; answers are checked the way omp's RPC host checks them. */
function askPlan(questions: unknown): DialogPlan | undefined {
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  const asked: Array<{ id: string; question: string; labels: string[]; multi: boolean }> = [];
  for (const question of questions) {
    if (!isRecord(question) || typeof question.id !== "string" || typeof question.question !== "string" ||
      !Array.isArray(question.options)) return undefined;
    const labels: string[] = [];
    for (const option of question.options) {
      if (!isRecord(option) || typeof option.label !== "string") return undefined;
      labels.push(option.label);
    }
    asked.push({ id: question.id, question: question.question, labels, multi: question.multi === true });
  }
  return {
    request: { method: "ask", questions },
    answered: (response) => {
      const answers = response.answers;
      if (!Array.isArray(answers) || answers.length !== asked.length) {
        throw invalidAnswer(`answer all ${asked.length} questions, in order`);
      }
      return {
        kind: "submit",
        results: asked.map((question, index) => {
          const answer: unknown = answers[index];
          if (!isRecord(answer) || answer.id !== question.id || !Array.isArray(answer.selectedOptions)) {
            throw invalidAnswer("an answer does not match its question");
          }
          const selected = answer.selectedOptions.filter(
            (label): label is string => typeof label === "string" && question.labels.includes(label),
          );
          if (selected.length !== answer.selectedOptions.length) {
            throw invalidAnswer("an answer selects an option that was not offered");
          }
          if (answer.customInput !== undefined && typeof answer.customInput !== "string") {
            throw invalidAnswer("a custom answer must be text");
          }
          const custom = typeof answer.customInput === "string" ? answer.customInput.trim() : "";
          if (!question.multi && (selected.length > 1 || (selected.length > 0 && custom !== ""))) {
            throw invalidAnswer("a single-choice question takes one answer");
          }
          return {
            id: question.id,
            question: question.question,
            options: question.labels,
            multi: question.multi,
            selectedOptions: selected,
            customInput: custom === "" ? undefined : custom,
          };
        }),
      };
    },
    cancelled: undefined,
  };
}

/**
 * A tool approval as the select omp itself offers a host without an approval
 * dialog (its `approvalChoiceLabels`): each grant for this session, each grant
 * across sessions, this call only, the session answer when offered, and Deny.
 */
function approvePlan(prompt: unknown): DialogPlan | undefined {
  if (!isRecord(prompt) || typeof prompt.full !== "string") return undefined;
  const session = typeof prompt.session === "string" && prompt.session ? prompt.session : undefined;
  const grants: Array<{ label: string; alwaysLabel: string; scope: unknown }> = [];
  if (prompt.grants !== undefined) {
    if (!Array.isArray(prompt.grants)) return undefined;
    for (const grant of prompt.grants) {
      if (!isRecord(grant) || typeof grant.label !== "string" || typeof grant.alwaysLabel !== "string") return undefined;
      grants.push({ label: grant.label, alwaysLabel: grant.alwaysLabel, scope: grant.scope });
    }
  }
  const once = grants.length ? "Approve Once" : "Approve";
  const labels = [
    ...grants.map((grant) => grant.label),
    ...grants.map((grant) => grant.alwaysLabel),
    once,
    ...(session ? [session] : []),
    "Deny",
  ];
  return {
    request: { method: "select", title: prompt.full, options: labels, approval: true },
    answered: (response) => {
      const choice = answerText(response);
      if (choice === once) return "once";
      if (session !== undefined && choice === session) return "session";
      for (const grant of grants) {
        if (choice === grant.label) return { grant: grant.scope, always: false };
        if (choice === grant.alwaysLabel) return { grant: grant.scope, always: true };
      }
      if (choice === "Deny") return "deny";
      throw invalidAnswer("pick one of the offered options");
    },
    // Dismissing an approval denies it, as Escape does in the terminal.
    cancelled: "deny",
  };
}

/**
 * omp before 18.11.3 takes only `true` from `approve` and denies on anything
 * else, so allowing a tool on the phone refused it.
 */
function approvalForHost(state: BridgeState, answer: unknown): unknown {
  const [major = 0, minor = 0, patch = 0] = (ownerHost(state)?.VERSION ?? "").split(".").map(Number);
  return major === 18 && (minor < 11 || (minor === 11 && patch < 3)) ? answer !== "deny" : answer;
}

function planDialog(method: DialogMethod, args: unknown[]): DialogPlan | undefined {
  const title = args[0];
  switch (method) {
    case "select":
      return selectPlan(title, args[1], args[2]);
    case "confirm":
      if (typeof title !== "string") return undefined;
      return {
        request: { method: "confirm", title, ...(typeof args[1] === "string" ? { message: args[1] } : {}) },
        answered: (response) => {
          if (typeof response.confirmed !== "boolean") throw invalidAnswer("this question takes yes or no");
          return response.confirmed;
        },
        cancelled: false,
      };
    case "input":
      if (typeof title !== "string") return undefined;
      return {
        request: {
          method: "input", title, ...(typeof args[1] === "string" ? { placeholder: args[1] } : {}),
          ...(isRecord(args[2]) && typeof args[2].secret === "boolean" ? { secret: args[2].secret } : {}),
        },
        answered: answerText,
        cancelled: undefined,
      };
    case "editor":
      if (typeof title !== "string") return undefined;
      return {
        request: { method: "editor", title, ...(typeof args[1] === "string" ? { prefill: args[1] } : {}) },
        answered: answerText,
        cancelled: undefined,
      };
    case "askDialog":
      return askPlan(title);
    case "formDialog":
    // An MCP server's questions (omp 19.4.1+) come through here and not
    // `formDialog`, so a phone never saw them and the server waited.
    case "declinableFormDialog":
      // omp 18.18.6+ raises `ask` as an HTML form. The daemon reads the form
      // and turns a phone's answers into its field values.
      if (typeof title !== "string" || title.length === 0) return undefined;
      return {
        request: { method: "form", html: title },
        answered: (response) => {
          if (!isRecord(response.data)) throw invalidAnswer("a form answer carries its field values");
          return { data: response.data };
        },
        // Dismissing on the phone is not an answer, so never omp's "decline".
        cancelled: method === "declinableFormDialog" ? "cancel" : undefined,
      };
    case "approve":
      return approvePlan(title);
  }
}

function nextDialogId(state: BridgeState): string {
  return `pulse-dialog:${state.feedbackInstance}:${++state.dialogSequence}`;
}

function newDialogFrame(state: BridgeState, request: DialogPlan["request"]): FeedbackFrame | undefined {
  const frame = { type: "extension_ui_request" as const, id: nextDialogId(state), ...request };
  return Buffer.byteLength(JSON.stringify(frame), "utf8") <= MAX_DIALOG_FRAME_BYTES ? frame : undefined;
}

function withdrawDialog(state: BridgeState, dialog: PendingDialog): void {
  // Every hello re-keys a live dialog, so use its current id.
  const id = dialog.frame.id;
  if (state.dialogs.get(id) !== dialog) return;
  state.dialogs.delete(id);
  broadcastEvent(state, { type: "extension_ui_request", id: `${id}:end`, method: "cancel", targetId: id });
}

const PLAN_CHOICE_DESCRIPTIONS: Record<PlanReviewChoice, string> = {
  execute: "Start afresh with just the plan.",
  compact: "Summarise this conversation, then execute.",
  keep: "Execute with the current conversation in context.",
  refine: "Send feedback for the next planning turn.",
  save: "Save a copy without leaving plan review.",
};

function pendingPlanReview(context: ExtensionContext): PlanReviewRequestedEvent | undefined {
  if (typeof context.getPendingPlanReview === "function" && typeof context.resolvePlanReview === "function") {
    return context.getPendingPlanReview();
  }
  return undefined;
}

function withdrawPlanReview(state: BridgeState, reviewId: string): void {
  const pending = state.planReview;
  if (pending?.reviewId !== reviewId) return;
  state.planReview = undefined;
  withdrawDialog(state, pending.dialog);
}

function requirePlanReview(state: BridgeState, reviewId: string): PlanReviewRequestedEvent {
  const review = state.context && pendingPlanReview(state.context);
  if (review?.reviewId === reviewId) return review;
  withdrawPlanReview(state, reviewId);
  throw dialogGone();
}

function resolvePlanOnPhone(state: BridgeState, reviewId: string, choice: PlanReviewChoice, feedback?: string): void {
  // This synchronous owner call arbitrates the race. A local pick can already
  // have won even when its plan_review_resolved event has not reached us yet.
  const input = feedback === undefined ? undefined : { feedback };
  if (!state.context?.resolvePlanReview?.(reviewId, choice, input)) {
    requirePlanReview(state, reviewId);
    throw invalidAnswer("that choice is no longer available for this plan");
  }
  withdrawPlanReview(state, reviewId);
  // Saving consumes the phone's request, but leaves omp's review open.
  if (choice === "save" && state.context) {
    const pending = pendingPlanReview(state.context);
    if (pending?.reviewId === reviewId) offerPlanReview(state, pending);
  }
}

function offerPlanReview(
  state: BridgeState,
  review: PlanReviewRequestedEvent,
  stage: "choice" | "feedback" = "choice",
  delivery: "live" | "hello" = "live",
): void {
  if (state.closed) return;
  const previous = state.planReview;
  const { reviewId } = review;
  const choices: PlanReviewOption[] = stage === "choice" ? review.options.filter((option: PlanReviewOption) => !option.disabled) : [];
  let request: DialogPlan["request"];
  if (stage === "choice") {
    if (choices.length === 0) {
      if (previous) withdrawPlanReview(state, previous.reviewId);
      return;
    }
    // The select wire has no body; the sheet renders the title with line breaks.
    const content = review.planContent.trim();
    const preview = content.length > MAX_PLAN_PREVIEW_CHARS
      ? `${content.slice(0, MAX_PLAN_PREVIEW_CHARS).trimEnd()}\n\n[Plan preview shortened]` : content;
    request = {
      method: "select",
      title: `Plan ready: ${review.title}${preview ? `\n\n${preview}` : ""}`,
      options: choices.map(({ label }) => label),
      optionDetails: choices.map(({ id }) => ({ description: PLAN_CHOICE_DESCRIPTIONS[id] })),
    };
  } else {
    request = { method: "input", title: `Feedback on ${review.title}`, placeholder: "What should change?" };
  }
  if (delivery === "hello" && previous?.reviewId === reviewId &&
    previous.dialog.frame.method === request.method && previous.dialog.frame.title === request.title &&
    previous.choices.length === choices.length &&
    previous.choices.every((choice, index) => choice.id === choices[index].id && choice.label === choices[index].label)) return;
  if (previous) withdrawPlanReview(state, previous.reviewId);
  if (state.dialogs.size >= MAX_PENDING_DIALOGS) return;
  const frame = newDialogFrame(state, request);
  if (!frame) return;
  const dialog: PendingDialog = {
    frame,
    settle(response) {
      if (response.cancelled === true) {
        withdrawPlanReview(state, reviewId);
        if (stage === "feedback") offerPlanReview(state, requirePlanReview(state, reviewId));
        return;
      }
      const value = answerText(response);
      if (stage === "feedback") {
        if (!value.trim()) throw invalidAnswer("enter feedback for the next planning turn");
        resolvePlanOnPhone(state, reviewId, "refine", value);
        return;
      }
      const choice = choices.find(({ label }) => label === value);
      if (!choice) throw invalidAnswer("pick one of the offered options");
      if (choice.id === "refine") {
        offerPlanReview(state, requirePlanReview(state, reviewId), "feedback");
      } else {
        // Let omp use its selected execution role; it also checks the choice
        // against that role if the terminal slider moved after this offer.
        resolvePlanOnPhone(state, reviewId, choice.id);
      }
    },
  };
  state.planReview = { reviewId, dialog, choices };
  state.dialogs.set(frame.id, dialog);
  if (delivery === "live") broadcastEvent(state, frame);
}

/**
 * Re-key private wire IDs for a new hello. The daemon can recognise a dialog
 * that stayed open through a brief disconnect by its original id.
 */
function reofferDialogs(state: BridgeState): FeedbackFrame[] {
  const open = [...state.dialogs.values()];
  const now = Date.now();
  state.dialogs.clear();
  return open.map((dialog) => {
    dialog.frame = {
      ...dialog.frame,
      dialogKey: dialog.frame.dialogKey ?? dialog.frame.id,
      id: nextDialogId(state),
      ...(dialog.expiresAt !== undefined ? { timeout: Math.max(0, dialog.expiresAt - now) } : {}),
    };
    state.dialogs.set(dialog.frame.id, dialog);
    return dialog.frame;
  });
}

/**
 * Show a dialog in the terminal as omp asked, and offer it to the phone too.
 * Whoever answers first wins: a phone's answer dismisses the terminal dialog
 * through the dialog's own abort signal, and a terminal answer withdraws the
 * phone's copy. Mirroring must never change what the terminal shows or
 * returns on its own: a dialog that cannot be put to a phone, or one raised
 * after shutdown, runs exactly as omp called it.
 */
function raceDialog(
  state: BridgeState,
  ui: DialogUI,
  method: DialogMethod,
  original: DialogFunction,
  args: unknown[],
): unknown {
  const plan = state.closed || state.dialogs.size >= MAX_PENDING_DIALOGS ? undefined : planDialog(method, args);
  if (!plan) return original.apply(ui, args);
  const optionsIndex = DIALOG_OPTIONS_INDEX[method];
  const given = isRecord(args[optionsIndex]) ? args[optionsIndex] : {};
  const timeout = typeof given.timeout === "number" && Number.isFinite(given.timeout) && given.timeout > 0
    ? given.timeout : undefined;
  const expiresAt = timeout === undefined ? undefined : Date.now() + timeout;
  const frame = newDialogFrame(state, { ...plan.request, ...(timeout !== undefined ? { timeout } : {}) });
  if (!frame) return original.apply(ui, args);

  const outer = given.signal instanceof AbortSignal ? given.signal : undefined;
  const dismiss = new AbortController();
  const shownWith = [...args];
  while (shownWith.length <= optionsIndex) shownWith.push(undefined);
  shownWith[optionsIndex] = {
    ...given,
    signal: outer ? AbortSignal.any([outer, dismiss.signal]) : dismiss.signal,
  };
  // A synchronous throw from the terminal is omp's to see; nothing is registered yet.
  const terminal = Promise.resolve(original.apply(ui, shownWith));

  const phone = Promise.withResolvers<unknown>();
  const dialog: PendingDialog = {
    frame,
    expiresAt,
    settle: (response) => {
      const value = response.cancelled === true ? plan.cancelled : plan.answered(response);
      withdrawDialog(state, dialog);
      phone.resolve(method === "approve" ? approvalForHost(state, value) : value);
    },
  };
  state.dialogs.set(frame.id, dialog);
  broadcastEvent(state, frame);
  return Promise.race([
    terminal.then((value) => ({ value, byPhone: false })),
    phone.promise.then((value) => ({ value, byPhone: true })),
  ]).then(
    (winner) => {
      withdrawDialog(state, dialog);
      if (winner.byPhone) {
        // The dismissed terminal dialog still settles; a late rejection must
        // not surface as unhandled in the user's omp.
        terminal.catch(() => undefined);
        dismiss.abort();
      }
      return winner.value;
    },
    (error: unknown) => {
      withdrawDialog(state, dialog);
      throw error;
    },
  );
}

/**
 * Interpose on the UI object omp's tools and every extension's dialogs go
 * through. OMP 18.18 gives each extension a facade (`context.ui`) over the
 * runner's shared object, and the `ask` tool and tool approvals call that
 * shared object directly: wrapping only the facade would see this
 * extension's own dialogs, and wrapping both made every dialog call itself
 * without end. So exactly one object is wrapped, the shared one when omp
 * exposes it, and its methods are put back on shutdown or replacement.
 */
function mirrorDialogs(state: BridgeState, sharedUI: ExtensionContext["ui"]): void {
  // Every method is feature-detected below; the object is omp's own.
  const ui = isRecord(sharedUI) ? (sharedUI as DialogUI) : undefined;
  if (state.dialogUI === ui) return;
  state.restoreDialogUI?.();
  state.dialogUI = ui;
  if (!ui) return;
  const restores: Array<() => void> = [];
  for (const method of DIALOG_METHODS) {
    const original = ui[method];
    if (typeof original !== "function") continue;
    const wrapped: DialogFunction = (...args) => raceDialog(state, ui, method, original, args);
    ui[method] = wrapped;
    restores.push(() => { if (ui[method] === wrapped) ui[method] = original; });
  }
  state.restoreDialogUI = () => {
    for (const restore of restores) restore();
    state.dialogUI = undefined;
    state.restoreDialogUI = undefined;
  };
}

function agentRegistry(state: BridgeState): AgentRegistryLike | undefined {
  try {
    return ownerHost(state)?.AgentRegistry?.global?.();
  } catch {
    return undefined;
  }
}

/**
 * This omp's subagents, in the row shape omp's own Collab host publishes
 * (`displayName`, `status`, `createdAt`, ...), plus `sessionFile`, which the
 * daemon keeps for transcript reads and never forwards to a phone.
 */
function agentRoster(state: BridgeState): Record<string, unknown>[] {
  let entries: AgentEntry[];
  try {
    entries = agentRegistry(state)?.list?.() ?? [];
  } catch {
    return [];
  }
  const rows: Record<string, unknown>[] = [];
  for (const entry of entries) {
    if (entry.kind !== "sub" || typeof entry.id !== "string") continue;
    const sessionFile = typeof entry.sessionFile === "string" && entry.sessionFile !== "" ? entry.sessionFile : undefined;
    rows.push({
      id: entry.id,
      displayName: entry.displayName,
      kind: "sub",
      parentId: entry.parentId,
      status: entry.status,
      hasSessionFile: sessionFile !== undefined,
      createdAt: entry.createdAt,
      lastActivity: entry.lastActivity,
      ...(sessionFile ? { sessionFile } : {}),
    });
    if (rows.length >= MAX_ROSTER_AGENTS) break;
  }
  return rows;
}

function scheduleRoster(state: BridgeState): void {
  if (state.rosterTimer !== undefined) return;
  state.rosterTimer = setTimeout(() => {
    state.rosterTimer = undefined;
    if (!state.closed) broadcastEvent(state, { type: "live_agents", agents: agentRoster(state) });
  }, ROSTER_DEBOUNCE_MS);
}

/**
 * A phone talking to a subagent: `chat` steers a message into a live agent,
 * `kill` stops a running one. omp's extension API reaches the registry but
 * not its agent lifecycle manager, so a parked agent cannot be revived from
 * here (omp's Collab host could): that is refused, never faked.
 */
async function agentCommand(state: BridgeState, params: Record<string, unknown>): Promise<ControlReply> {
  const { cmd, agentId } = params;
  if ((cmd !== "chat" && cmd !== "kill") || typeof agentId !== "string" || agentId === "") {
    throw new BridgeError("agent commands are chat or kill, naming an agent", { code: "invalid_request" });
  }
  const entry = agentRegistry(state)?.get?.(agentId);
  if (!entry || entry.kind !== "sub") {
    throw new BridgeError("that agent is not part of this omp", { status: 404, code: "agent_missing" });
  }
  const session = entry.session ?? undefined;
  if (cmd === "chat") {
    const text = typeof params.text === "string" ? params.text.trim() : "";
    if (!text || Buffer.byteLength(text, "utf8") > MAX_AGENT_TEXT_BYTES) {
      throw new BridgeError("a message of at most 64 KiB is required", { code: "invalid_request" });
    }
    const prompt = session?.prompt;
    if (!session || typeof prompt !== "function") {
      throw new BridgeError("This agent is parked; continue it on the computer.", { status: 409, code: "agent_parked" });
    }
    // The reply confirms the message reached the agent, not the end of its
    // turn, which can outlast any request. A later failure is shown where
    // the agent runs.
    void Promise.resolve()
      .then(() => prompt.call(session, text, { streamingBehavior: "steer" }))
      .catch((error: unknown) => {
        try {
          state.context?.ui?.notify?.(`omp-pulse: agent ${agentId}: ${error instanceof Error ? error.message : String(error)}`, "warning");
        } catch {
          // The notice is a courtesy; the terminal may have no UI to show it.
        }
      });
    return jsonResponse({ ok: true, data: { delivered: true } });
  }
  const abort = session?.abort;
  if (entry.status !== "running" || !session || typeof abort !== "function") {
    throw new BridgeError("That agent is not running.", { status: 409, code: "agent_not_running" });
  }
  await abort.call(session, { reason: "Stopped from the phone" });
  return jsonResponse({ ok: true, data: { stopped: true } });
}

/** A phone's answer to a dialog the terminal is showing. */
function answerDialog(state: BridgeState, params: Record<string, unknown>): ControlReply {
  const response = params.response;
  if (!isRecord(response) || typeof response.id !== "string") {
    throw new BridgeError("response must name the dialog it answers", { code: "invalid_request" });
  }
  const dialog = state.dialogs.get(response.id);
  if (!dialog) {
    throw dialogGone();
  }
  dialog.settle(response);
  return jsonResponse({ ok: true, data: { answered: true } });
}

/** Where the daemon listens, or undefined while none is running. */
async function readEndpoint(): Promise<LinkEndpoint | undefined> {
  const stateDir = envStateDir();
  if (!stateDir) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(stateDir, LINK_ENDPOINT_FILE), "utf8"));
  } catch {
    // No daemon, or one caught mid-publish: the next dial reads it again.
    return undefined;
  }
  if (!isRecord(parsed) || parsed.version !== 1) return undefined;
  const { port, token } = parsed;
  if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65_535) return undefined;
  if (typeof token !== "string" || token.length === 0) return undefined;
  return { port, token };
}

/**
 * Requests that wait for the owner to finish something: a turn's admission, a
 * compaction, or a move that omp completes only after awaiting this very
 * extension's session handlers. Held in the control queue they waited on
 * themselves: Clear context hung until omp gave up on the handler, every
 * rewind was cancelled by the navigation guard, and Stop sat behind the
 * `/commit` turn or compaction it was meant to end.
 */
const AWAITS_OWNER: ReadonlySet<ControlMethod> = new Set<ControlMethod>([
  "prompt",
  "resume",
  "abort_and_deliver_queue",
  "session_command",
  "compact",
  "clear_context",
  "tree_goto",
]);

/** Run one request the daemon sent and serialise its answer. */
async function control(
  state: BridgeState,
  frame: Record<string, unknown>,
  bytes: number,
): Promise<ControlReply> {
  try {
    const request = parseControlRequest(frame, bytes);
    if (request.method === "answer_dialog") {
      // A dialog can be raised BY a queued control operation (a model change
      // that asks for confirmation), so its answer must not wait behind it.
      return await dispatch(state, request);
    }
    if (AWAITS_OWNER.has(request.method)) {
      // Do not hold the control queue the owner's lifecycle hooks must publish
      // through, and do not mark settings as applying: that would cancel the
      // owner's navigation.
      // Track active admission so a racing `close_if_idle` sees busy and refuses.
      state.promptAdmitting += 1;
      try {
        await state.operationTail;
        return await dispatch(state, request);
      } finally {
        state.promptAdmitting = Math.max(0, state.promptAdmitting - 1);
      }
    }
    if (
      request.method === "execute_bash" ||
      request.method === "abort_bash" ||
      request.method === "btw" ||
      request.method === "btw_cancel" ||
      request.method === "get_btw_history" ||
      request.method === "abort_retry" ||
      request.method === "abort_branch_summary" ||
      request.method === "promote_queued_message" ||
      request.method === "steer_subagent" ||
      request.method === "cancel_subagent" ||
      request.method === "get_subagents" ||
      request.method === "get_subagent_messages" ||
      request.method === "set_subagent_subscription" ||
      request.method === "get_model_picker" ||
      request.method === "get_session_stats" ||
      request.method === "get_available_thinking_levels" ||
      request.method === "get_last_assistant_text" ||
      request.method === "get_messages" ||
      request.method === "get_messages_page"
    ) {
      // Side questions, shell runs, aborts, queue promotion and read-only queries
      // must run concurrently without waiting behind slow serialised mutations.
      return await dispatch(state, request);
    }
    return await enqueue(state, async () => {
      state.applyingSettings = request.method !== "get_state";
      try {
        return await dispatch(state, request);
      } finally {
        state.applyingSettings = false;
      }
    });
  } catch (error) {
    return errorResponse(error);
  }
}

async function receiveFrame(state: BridgeState, socket: LinkSocket, raw: string): Promise<void> {
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(frame)) return;
  if (frame.type === "refused") {
    // The daemon will refuse every dial until one side is updated: say why
    // once, and fall back to the slowest cadence.
    state.reconnectAttempt = RECONNECT_DELAYS_MS.length - 1;
    if (!state.refusalShown && typeof frame.reason === "string") {
      state.refusalShown = true;
      try {
        state.context?.ui?.notify?.(`omp-pulse: ${frame.reason}`, "warning");
      } catch {
        // The notice is a courtesy; the terminal may have no UI to show it.
      }
    }
    return;
  }
  if (frame.type === "watch" && typeof frame.watching === "boolean") {
    if (state.watching !== frame.watching) {
      state.watching = frame.watching;
      const current = state.currentAssistant;
      resetStreamState(state);
      state.currentAssistant = current;
      if (state.watching && current) {
        // Let an update already in this task supply the fresh full frame. If
        // the provider is silent, don't wait for it to write another token.
        state.resumeTimer = setTimeout(() => {
          state.resumeTimer = undefined;
          if (state.socket !== socket || !state.watching || state.currentAssistant !== current) return;
          broadcastAssistantUpdate(state, socket, { type: "message_update", message: current });
        }, 0);
      }
    }
    return;
  }
  if (frame.type === "resync") {
    state.streamBase = undefined;
    return;
  }
  if (frame.type !== "rpc" || typeof frame.id !== "number" || !Number.isSafeInteger(frame.id)) return;
  const reply = await control(state, frame, Buffer.byteLength(raw, "utf8"));
  // Answer on the socket that asked; after a rebind the daemon has already
  // failed that request.
  sendFrame(state, socket, `{"type":"rpc_result","id":${frame.id},"status":${reply.status},"body":${reply.json}}`);
}

/**
 * Tell the daemon which conversation this owner has open. Sent first on
 * every socket, and again on the same socket when omp moves to another
 * conversation (`/resume`, `/new`, a branch): the daemon rebinds in place, so
 * a request in flight across the switch still gets its answer.
 */
function sayHello(state: BridgeState, socket: LinkSocket): void {
  const context = state.context;
  const sessionPath = state.boundSessionPath;
  if (state.socket !== socket || !context || sessionPath === undefined) return;
  // Every fresh hello starts watched until the daemon says otherwise, with no
  // delta base carried over from an earlier socket or conversation.
  state.watching = true;
  resetStreamState(state);
  const session = linkedOwnerSession(state);
  const missed = missedEvents(state);
  try {
    const pending = pendingPlanReview(context);
    if (pending) {
      // Re-read the options: keep-context can change when the terminal moves
      // the execution slider. Preserve an in-progress feedback step.
      const offered = state.planReview;
      if (!offered || offered.reviewId !== pending.reviewId || offered.dialog.frame.method !== "input") {
        offerPlanReview(state, pending, "choice", "hello");
      }
    } else if (state.planReview) {
      withdrawPlanReview(state, state.planReview.reviewId);
    }
    const controls = supportedRunControls(session);
    const sm = context.sessionManager as unknown as {
      appendLabelChange?: unknown;
      appendCustomEntry?: unknown;
    } | undefined;
    const capabilities = [
      ...LIVE_CAPABILITIES,
      ...(typeof state.api.getCommands === "function" ? ["commands"] : []),
      ...(controls.resume ? ["resume"] : []),
      ...(controls.deliverQueue ? ["abort_and_deliver_queue"] : []),
      ...(session?.settings ? ["session_controls", "slash_commands"] : []),
      ...(typeof context.compact === "function" && typeof session?.compact === "function" ? ["compaction_styles"] : []),
      ...(typeof session?.getTodoPhases === "function" && typeof session.commitTodoPhases === "function" ? ["set_todos"] : []),
      ...(typeof session?.executeBash === "function" ? ["bash"] : []),
      ...(typeof session?.abortBash === "function" ? ["abort_bash"] : []),
      ...(typeof sm?.appendLabelChange === "function" ? ["tree_label"] : []),
      ...(typeof session?.navigateTree === "function" && typeof sm?.appendCustomEntry === "function" ? ["tree_goto"] : []),
      ...(typeof session?.promoteQueuedMessage === "function" ? ["promote_queued_message"] : []),
      ...(session ? ["btw", "session_queries"] : []),
      ...(session?.goalRuntime || typeof session?.getGoalModeState === "function" ? ["goal"] : []),
      ...(typeof session?.getPlanModeState === "function" && typeof session.setPlanModeState === "function" ? ["plan_mode"] : []),
      ...(typeof session?.setSteeringMode === "function" || typeof session?.setAutoRetryEnabled === "function" || typeof session?.setFastMode === "function" ? ["session_settings"] : []),
      ...(typeof session?.abortRetry === "function" ? ["abort_retry"] : []),
      ...(typeof session?.abortBranchSummary === "function" ? ["abort_branch_summary"] : []),
      ...(typeof session?.resetSessionContext === "function" ? ["clear_context"] : []),
      ...(typeof session?.exportToHtml === "function" ? ["export_html"] : []),
      ...(session?.modelRegistry ? ["model_picker"] : []),
      ...(typeof session?.abort === "function" && typeof session?.prompt === "function" ? ["interrupt_prompt"] : []),
    ];
    socket.send(JSON.stringify({
      type: "hello",
      protocol: LINK_PROTOCOL,
      extension: EXTENSION_ID,
      omp: ownerHost(state)?.VERSION,
      pid: process.pid,
      ...(state.agentId ? { agentId: state.agentId } : {}),
      sessionPath,
      isStreaming: isStreaming(state, context),
      ...(state.runState === "awaiting" ? { awaitingAsyncWork: true } : {}),
      ...(missed.length > 0 ? { missed } : {}),
      capabilities,
      feedbackRequests: feedbackRequests(state),
      dialogRequests: reofferDialogs(state),
      agents: agentRoster(state),
    }));
  } catch {
    dropLink(state, socket, "hello failed");
    return;
  }
  state.linkedAt ??= Date.now();
  state.unheardEnd = undefined;
  if (state.lastReply) state.lastReply.heard = true;
  // A phone's state read may have landed just before this writer bound.
  // Send the current board after hello so it belongs to the new binding.
  publishTodos(state, session?.getTodoPhases?.());
  state.lastCommandsFrame = undefined;
  void publishCommands(state);
}

/**
 * Dial the daemon and say hello. One socket carries everything: the hello
 * names the bound conversation and whether a turn is running (so a daemon
 * that connects mid-turn shows it at once), then agent events flow out, with
 * agent_end normalized to RPC terminality, and the daemon's requests flow in.
 * The connection is the liveness: when omp exits the daemon sees it close.
 */
async function openLink(state: BridgeState): Promise<void> {
  if (state.closed || state.socket || state.dialling) return;
  if (state.boundSessionPath === undefined) return;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = undefined;
  state.dialling = true;
  let endpoint: LinkEndpoint | undefined;
  try {
    endpoint = await readEndpoint();
  } finally {
    state.dialling = false;
  }
  if (state.closed || state.socket || state.boundSessionPath === undefined) return;
  if (!endpoint) {
    scheduleDial(state);
    return;
  }
  let socket: LinkSocket;
  try {
    // Bun's WebSocket client takes request headers as a second argument,
    // which the DOM typing of the global does not describe.
    const Socket = WebSocket as unknown as LinkSocketConstructor;
    socket = new Socket(`ws://127.0.0.1:${endpoint.port}/link`, {
      headers: { authorization: `Bearer ${endpoint.token}` },
    });
  } catch {
    scheduleDial(state);
    return;
  }
  state.socket = socket;
  socket.onopen = () => sayHello(state, socket);
  socket.onmessage = (event) => {
    if (state.socket !== socket || typeof event.data !== "string") return;
    // A raw handler that rejects would surface as an unhandled rejection in
    // the user's omp; `control` already turns every failure into a reply.
    receiveFrame(state, socket, event.data).catch(() => undefined);
  };
  socket.onclose = () => dropLink(state, socket, "closed");
  socket.onerror = () => dropLink(state, socket, "error");
}

function subscribeOwner(state: BridgeState, session: OwnerSession, binding: string): () => void {
  let active = true;
  const isCurrent = () => active && !state.closed && state.boundSessionPath === binding;
  const queueEvents = state.queueAccess.observeDeliveries(session,
    queue => broadcastEvent(state, { type: "queue_update", ...queue }),
    () => isCurrent() && state.linkedAt !== undefined);
  const events = session.subscribe?.((event) => {
    if (!isCurrent() || state.linkedAt === undefined || !isRecord(event)) return;
    switch (event.type) {
      case "queue_update": {
        if (queueEvents) break;
        const queue = state.queueAccess.snapshot(session);
        broadcastEvent(state, queue ? { ...event, ...queue } : event);
        break;
      }
      case "tool_execution_end":
        // The todo tool installs the new board before returning (including
        // during maintenance). Never poll the board on token updates.
        if (event.toolName === "todo" && event.isError !== true) publishTodos(state, session.getTodoPhases?.());
        break;
      case "todo_auto_clear":
        publishTodos(state, session.getTodoPhases?.());
        break;
      case "thinking_level_changed":
      case "model_changed":
      case "notice":
      case "goal_updated":
      case "btw_record":
      case "config_update":
      case "session_info_update":
      case "extension_error":
      case "command_output":
      case "manual_compaction_start":
      case "manual_compaction_end":
        // Forward native AgentSession events directly to the phone.
        broadcastEvent(state, event);
        if (state.goalController?.startedByBridge && event.type === "goal_updated") {
          state.goalController.controller.observe(event);
        }
        break;
      case "message_start":
      case "agent_end":
        if (state.goalController?.startedByBridge) {
          state.goalController.controller.observe(event);
        }
        break;
    }
  });
  const commands = session.subscribeCommandMetadataChanged?.(() => {
    if (isCurrent()) void publishCommands(state);
  });
  return () => {
    active = false;
    queueEvents?.();
    events?.();
    commands?.();
  };
}

async function stopLink(state: BridgeState): Promise<void> {
  if (state.stopping) return state.stopping;
  state.stopping = (async () => {
    state.closed = true;
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = undefined;
    state.unsubscribeOwner?.();
    state.unsubscribeOwner = undefined;
    state.unsubscribeAgents?.();
    state.unsubscribeAgents = undefined;
    clearTimeout(state.rosterTimer);
    state.rosterTimer = undefined;
    state.restoreFeedbackUI?.();
    state.restoreDialogUI?.();
    state.dialogs.clear();
    state.planReview = undefined;
    state.lastCommandsFrame = undefined;
    state.feedback.clear();
    state.feedbackBytes = 0;
    state.feedbackSessionPath = undefined;
    forgetRun(state);
    await state.btwController?.controller.close().catch(() => undefined);
    state.btwController = undefined;
    state.goalController = undefined;
    state.modelPicker = undefined;
    state.planSavedTools = undefined;
    // After any control request already running, so its reply still goes out.
    await enqueue(state, () => {
      detachLink(state, "shutdown");
      state.boundSessionPath = undefined;
    });
  })();
  return state.stopping;
}

export default function ompPulseControl(
  pi: ExtensionAPI,
  loadHandles = loadSettingHandles,
  loadSpeed = loadModelSpeedApi,
  loaders: DesktopLoaders = {},
): void {
  const state: BridgeState = {
    api: pi,
    loadHandles,
    loadSpeed,
    loaders: {
      loadBtw: loaders.loadBtw ?? defaultLoadBtw,
      loadGoal: loaders.loadGoal ?? defaultLoadGoal,
      loadPicker: loaders.loadPicker ?? defaultLoadPicker,
      loadSubagents: loaders.loadSubagents ?? defaultLoadSubagents,
      loadAcpBuiltins: loaders.loadAcpBuiltins ?? defaultLoadAcpBuiltins,
    },
    context: undefined,
    socket: undefined,
    linkedAt: undefined,
    dialling: false,
    reconnectTimer: undefined,
    reconnectAttempt: 0,
    refusalShown: false,
    boundSessionPath: undefined,
    closed: false,
    applyingSettings: false,
    promptAdmitting: 0,
    operationTail: Promise.resolve(),
    stopping: undefined,
    agentId: undefined,
    runState: "idle",
    lastReply: undefined,
    unheardEnd: undefined,
    unwatchRun: undefined,
    feedback: new Map(),
    feedbackBytes: 0,
    feedbackSessionPath: undefined,
    feedbackInstance: randomBytes(16).toString("hex"),
    feedbackSequence: 0,
    feedbackUI: undefined,
    restoreFeedbackUI: undefined,
    dialogs: new Map(),
    planReview: undefined,
    dialogSequence: 0,
    dialogUI: undefined,
    restoreDialogUI: undefined,
    unsubscribeOwner: undefined,
    lastCommandsFrame: undefined,
    unsubscribeAgents: undefined,
    rosterTimer: undefined,
    queueAccess: new OwnerQueueAccess(),
    watching: true,
    streamSeq: 0,
    streamBase: undefined,
    lastMarkKind: undefined,
  };

  const onSessionReady = async (
    event: unknown,
    context: ExtensionContext,
  ): Promise<void> => {
    // Only the interactive desktop session is the phone's counterpart.
    // Subagents are identified explicitly via context.agent (kind "sub",
    // 18.3.2+); older binaries fall back to the hasUI heuristic. Under the
    // earlier per-omp descriptor, every task call overwrote the desktop's
    // entry with the child's session (and removed it at the child's
    // shutdown), leaving the real desktop conversation unreachable; a
    // subagent's hello would rebind the link the same way. The daemon's own
    // RPC children (OMP_PULSE_CHILD) are already driven over their stdio; a
    // link there would deliver every event to the phone twice.
    const agent = (
      context as ExtensionContext & {
        agent?: { kind?: string; id?: string };
      }
    ).agent;
    if ((agent && agent.kind !== "main") ||
      (context.mode !== undefined ? context.mode !== "tui" : !context.hasUI)) return;
    if (process.env.OMP_PULSE_CHILD === "1") return;
    // session_shutdown closes the link for the whole process. Without
    // re-arming here, the next start/switch in the same process would never
    // dial again, leaving the phone without this conversation until omp
    // restarts.
    if (state.stopping) {
      try {
        await state.stopping;
      } catch {
        // Teardown is best-effort; re-arm regardless.
      }
      state.stopping = undefined;
    }
    state.closed = false;
    await enqueue(state, async () => {
      const previous = state.boundSessionPath;
      const binding = currentSessionPath(context);
      const switched = previous !== binding || (isRecord(event) && event.type === "session_clear");
      if (previous !== binding) {
        state.capOverrides?.restore();
        state.capOverrides = undefined;
      }
      state.context = context;
      state.agentId = typeof agent?.id === "string" ? agent.id : undefined;
      state.boundSessionPath = binding;
      const session = linkedOwnerSession(state);
      if (switched) {
        await state.btwController?.controller.close().catch(() => undefined);
        state.btwController = undefined;
        state.goalController = undefined;
        state.modelPicker = undefined;
        state.planSavedTools = undefined;
        // Navigation retires a run even if omp abandons it without agent_end.
        resetStreamState(state);
        forgetRun(state);
        state.runState = session?.isRunActive && session.isStreaming === false && session.wakeSources !== undefined
          ? "awaiting"
          : session?.isRunActive || !context.isIdle() ? "running" : "idle";
        state.dialogs.clear();
        state.planReview = undefined;
        state.feedback.clear();
        state.feedbackBytes = 0;
        state.feedbackSessionPath = binding;
      }
      const ui = session?.extensionRunner?.getUIContext?.() ?? context.ui;
      mirrorFeedbackUI(state, ui);
      mirrorDialogs(state, ui);
      state.unsubscribeOwner?.();
      state.unsubscribeOwner = session && binding !== undefined ? subscribeOwner(state, session, binding) : undefined;
      // The registry is process-wide, so one subscription serves every
      // conversation this omp moves through; stopLink drops it.
      try {
        state.unsubscribeAgents ??= agentRegistry(state)?.onChange?.(() => scheduleRoster(state));
      } catch {
        // An omp without an agent registry has no subagents to show.
      }
      // A link speaks for one conversation at a time. After /resume, /new or
      // a branch the owner says hello again, naming the new one, so the
      // daemon never labels events with the conversation left behind. With
      // no session file there is nothing to speak for.
      if (binding === undefined) {
        detachLink(state, "no session file");
      } else if (switched && state.socket && state.linkedAt !== undefined) {
        sayHello(state, state.socket);
      }
      await openLink(state);
    });
  };

  // setModel may await metadata. A native navigation during that await must
  // not redirect the settings write into a different conversation.
  const guardNavigation = () =>
    state.applyingSettings ? { cancel: true } : undefined;
  pi.on("session_before_switch", guardNavigation);
  pi.on("session_before_branch", guardNavigation);
  pi.on("session_before_tree", guardNavigation);

  pi.on("agent_end", (event: unknown) => {
    if (!isRecord(event)) return;
    // The owner has already decided whether maintenance/retry/queued work
    // continues the turn. isIdle() only describes the underlying model call
    // and can be true here even though that logical turn has not finished.
    const isTerminal = event.willContinue !== true && event.isTerminal !== false;
    // Since omp 18.21 the extension runner projects native agent_pause to
    // `agent_end` with these flags. Match the RPC wire's awaiting loop end.
    state.unwatchRun?.();
    state.unwatchRun = undefined;
    if (isTerminal || event.awaitingAsyncWork === true) {
      runStopped(state, event, isTerminal ? "idle" : "awaiting");
      return;
    }
    broadcastEvent(state, { ...event, isTerminal });
    state.unwatchRun = watchQuietRun(() => linkedOwnerSession(state), () =>
      runStopped(state, { type: "agent_end", messages: [], awaitingAsyncWork: true }, "awaiting"));
  });

  pi.on("plan_review_requested", (event: PlanReviewRequestedEvent) => {
    const context = state.context;
    if (!context || !state.boundSessionPath || currentSessionPath(context) !== state.boundSessionPath ||
      typeof context.resolvePlanReview !== "function" || typeof context.getPendingPlanReview !== "function" ||
      event.reviewId === state.planReview?.reviewId) return;
    const sessionId = context.sessionManager.getSessionId?.();
    if (sessionId !== undefined && sessionId !== event.sessionId) return;
    offerPlanReview(state, event);
  });
  pi.on("plan_review_resolved", (event: PlanReviewResolvedEvent) => {
    withdrawPlanReview(state, event.reviewId);
  });

  pi.on("retry_fallback_applied", (event, context) => {
    // The daemon installs its own child owner hook; globally installed
    // desktop extensions can also load there and must not journal twice.
    if (!state.context || process.env.OMP_PULSE_CHILD === "1") return;
    // OMP persists only the ephemeral model switch, not its explanation.
    // Append through the sole owner, never from the daemon/file reader.
    pi.appendEntry("omp-pulse-model-fallback", event);
    const receipt = context.sessionManager.getLeafEntry?.();
    const at = receipt ? Date.parse(receipt.timestamp) : NaN;
    broadcastEvent(state, {
      ...event,
      ...(receipt?.type === "custom" && receipt.customType === "omp-pulse-model-fallback"
        ? { entryId: receipt.id, ...(Number.isFinite(at) ? { at } : {}) } : {}),
    });
  });

  for (const name of FORWARDED_EVENTS) {
    pi.on(name, (event: unknown) => {
      if (name === "agent_start") {
        state.runState = "running";
        forgetRun(state);
      }
      const heard = broadcastEvent(state, event);
      if (name === "message_end" && isRecord(event) && isRecord(event.message) && event.message.role === "assistant") {
        state.lastReply = { event, heard };
      }
    });
  }

  pi.on("session_start", onSessionReady);
  pi.on("session_switch", onSessionReady);
  pi.on("session_clear", onSessionReady);
  pi.on("session_branch", onSessionReady);
  pi.on("session_tree", onSessionReady);
  pi.on("session_shutdown", async () => {
    state.capOverrides?.restore();
    state.capOverrides = undefined;
    await stopLink(state);
  });
}
