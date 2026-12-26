// What the desktop link knows about its omp (owner session, host, dialogs) and the state one link keeps.
import type {
  CompactOptions,
  ExtensionAPI,
  ExtensionContext,
  PlanReviewOption,
  Settings,
} from "@oh-my-pi/pi-coding-agent";
import type { AnySetting } from "@oh-my-pi/pi-coding-agent/config/registry";
import type { OwnerQueueAccess, QueueOwner } from "./pulse-queue.ts";
import type { loadModelSpeedApi, ModelSpeedOwner } from "./pulse-model-speed.ts";
import type { ModelRegistryRefresh } from "./pulse-models.ts";
import type { RunOwner } from "./pulse-quiet-run.ts";

// omp 19 removed @oh-my-pi/pi-tui/tools/todo; this is the shape parseTodoPhases builds.
export type TodoPhase = {
  name: string;
  tasks: { content: string; status: "pending" | "in_progress" | "completed" | "abandoned"; details?: string; notes?: string[] }[];
};

export const MAX_METADATA_BYTES = 256 * 1024;
/** Queue recovery shares the native RPC reassembled-frame ceiling. */
export const MAX_QUEUE_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MAX_STRING_BYTES = 16 * 1024;

export const THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingEffort = (typeof THINKING_LEVELS)[number];
export type ThinkingSelector = "off" | "auto" | ThinkingEffort;

type CacheWarming = "off" | "streaming" | "idle";
type ShakeKind = "elide" | "images" | "thinking";
export type LoadSettingHandles = () => Promise<{ lookup: (id: string) => AnySetting | undefined }>;

/** The part of a WebSocket the link uses. */
export interface LinkSocket {
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}


type QueuedImage = { type?: "image"; data: string; mimeType: string };
type QueuedMessage = { text: string; images?: QueuedImage[] };
type OwnerQueue = { steering: QueuedMessage[]; followUp: QueuedMessage[]; imagesDropped?: boolean; truncated?: boolean };
export type QueueState = { steering: readonly string[]; followUp: readonly string[]; liveSteered?: number; steeringIds?: readonly string[]; followUpIds?: readonly string[]; withdrawnCommandIds?: readonly string[] };

type SkillInvocation = { name: string; args: string; prompt: string };
export type SkillPrompt = { message: string; details: unknown };

export type OwnerSession = QueueOwner & ModelSpeedOwner & RunOwner & {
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
  renderUserSkillPrompt?: (skill: unknown, invocation: SkillInvocation, body: string) => SkillPrompt | Promise<SkillPrompt>;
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
export type OwnerHost = {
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
export type AgentEntry = {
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
export type AgentRegistryLike = {
  get?: (id: string) => AgentEntry | undefined;
  list?: () => AgentEntry[];
  onChange?: (listener: () => void) => () => void;
};

export interface RunControls {
  resume: boolean;
  deliverQueue: boolean;
}

type RunState = "idle" | "running" | "awaiting";

export interface StateData {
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

export type FeedbackFrame = Record<string, unknown> & {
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

export type BtwControllerLike = {
  ask(question: string, recordId?: string, inject?: boolean): Promise<unknown>;
  cancel(recordId?: string): boolean;
  history(): Promise<unknown[]>;
  close(): Promise<void>;
};
export type GoalControllerLike = {
  handle(params: Record<string, unknown>): Promise<{ goal: unknown; state: unknown }>;
  observe(event: unknown): void;
  stopForHostAbort(): void;
  settled(): Promise<void>;
};
export type ModelPickerLike = {
  query(query: string, limit: number): unknown;
};
export type DesktopLoaders = {
  loadBtw?: () => Promise<{ RpcBtwController: new (session: unknown, emit: (event: unknown) => void) => BtwControllerLike }>;
  loadGoal?: () => Promise<{ RpcGoalController: new (session: unknown) => GoalControllerLike }>;
  loadPicker?: () => Promise<{ RpcModelPicker: new (session: unknown) => ModelPickerLike; DEFAULT_MODEL_PICKER_LIMIT?: number }>;
  loadAcpBuiltins?: () => Promise<{ executeAcpBuiltinSlashCommand: (...args: unknown[]) => Promise<unknown> }>;
};

export interface BridgeState {
  api: ExtensionAPI;
  /** The daemon's state directory. The installer names it in the entrypoint only. */
  stateDir: () => string;
  /** The link's own: let go of a socket that misbehaved and dial again. */
  dropLink: (state: BridgeState, socket: LinkSocket, reason: string) => void;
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
  /** Which daemon last accepted a socket. An update can keep the pid and reuse the port. */
  linkedDaemon?: string;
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

/** omp's blocking dialog methods and the position of their dialog-options argument. */
export const DIALOG_OPTIONS_INDEX = {
  select: 2,
  confirm: 2,
  input: 2,
  editor: 2,
  askDialog: 1,
  formDialog: 1,
  declinableFormDialog: 1,
  approve: 1,
} as const;
export type DialogMethod = keyof typeof DIALOG_OPTIONS_INDEX;

export type DialogFunction = (...args: unknown[]) => unknown;
export type DialogUI = Partial<Record<DialogMethod, DialogFunction>>;

export interface PendingDialog {
  /** The current private wire request, re-keyed on each hello. */
  frame: FeedbackFrame;
  expiresAt?: number;
  /** Apply a phone's `extension_ui_response`; throws when it does not fit. */
  settle(response: Record<string, unknown>): void;
}
