import {
  landedEdits,
  messageStartMs,
  slotOf,
  type UiMessage,
  type UiPart,
} from "@/domain/messages";
import type { Thinking } from "@/platform/appearance";

import { spokenDuration } from "./duration";
import { summarizeRun, thoughtLabel, type RunPhoto, type ThinkingUiPart } from "./run-summary";
import { toolSummary } from "./tool-summary";
import {
  askTimeoutLabel,
  commandFromArgs,
  filePathLabel,
  filePathsForTool,
  fileRangeFromArgs,
  toolFace,
  toolKind,
  toolSource,
  type ToolUiPart,
} from "./tools/describe";
import { intentFromThought } from "./tools/shell-describe";

/** Tern's visible tail count inside a live folded run; earlier steps collapse into the `+N` row. */
export const WORK_VISIBLE_TAIL = 5;

export type WorkCategory = "read" | "edit" | "search" | "bash" | "task" | "todo" | "tool";
export type ToolAccess = "write" | "execute";

export interface DiffStat {
  added: number;
  removed: number;
}

export interface WorkThoughtStep {
  kind: "thought";
  key: string;
  thought: ThinkingUiPart;
  ms?: number;
  messageId: string;
}

export interface WorkToolStep {
  kind: "tool";
  key: string;
  part: ToolUiPart;
  messageId: string;
  category: WorkCategory;
  access: ToolAccess | null;
  diffStat: DiffStat | null;
  tookMs?: number;
  /**
   * The reasoning that led to this call, folded into the step instead of a separate
   * "Thought for 5s" row. Only for shell calls without an intent of their own: in Freehand
   * mode every step is a bare `bash`, and its reasoning is the only account of what it is for.
   */
  why?: ThinkingUiPart;
  /** The step as a title, from `why`: "Checking whether the port is free". */
  title?: string;
}

export type WorkStep = WorkThoughtStep | WorkToolStep;

export interface WorkTimingSummary {
  startedAt?: number;
  endedAt?: number;
  stopped?: boolean;
  error?: boolean;
}

export interface WorkFoldPlan {
  steps: WorkStep[];
  toolCount: number;
  categories: WorkCategory[];
  totalDiff: DiffStat | null;
  summaryLabel: string;
  durationMs?: number;
  /** Earliest known timestamp (ms) when work in this stretch started. */
  startedAt?: number;
  failed: number;
  interrupted: number;
  finalFailureId: string | null;
  photos: RunPhoto[];
  hasRunningTool: boolean;
  /** True when the newest part of the stretch is actively streaming (running tool or trailing live thought). */
  inFlight: boolean;
  /** Active shimmering header label while live ("Running cargo test…", "Thinking…"), or null when nothing is in flight. */
  liveTitle: string | null;
  /** Settled detailed header label ("Worked for 12s · Ran 5 commands", "Thought for 3s", "Stopped after 14s"). */
  settledTitle: string;
  /** Calm, messenger-style live status ("Thinking", "Running command", "Editing WorkFold.tsx", or explicit tool intent). */
  calmLiveTitle: string | null;
  /** Calm, messenger-style settled summary ("Worked for 43s · 3 steps", "Thought for 8s", "Failed after 12s"). */
  calmSettledTitle: string;
  /** Latest non-empty non-redacted thought text in this stretch, for the quiet 3-line live preview. */
  latestThoughtText: string | null;
}

const VERB: Record<WorkCategory, [string, string]> = {
  read: ["Reading", "Read"],
  edit: ["Editing", "Edited"],
  search: ["Searching", "Searched"],
  bash: ["Running", "Ran"],
  task: ["Starting agents", "Started agents"],
  todo: ["Updating tasks", "Updated tasks"],
  tool: ["Using tools", "Used tools"],
};

const NAMED_TOOL_VERBS: Record<string, { label: string; doing: string; did: string }> = {
  eval: { label: "code", doing: "Running code", did: "Ran code" },
  wait: { label: "wait", doing: "Waiting", did: "Waited" },
  ask: { label: "ask", doing: "Asking", did: "Asked" },
};

const SCHEME_LABELS: Record<string, string> = { agent: "agents", skill: "skills" };

function shortName(name: string): string {
  return name.toLowerCase().split(/[.:/]/).at(-1) ?? name.toLowerCase();
}

export function workCategoryOf(part: ToolUiPart): WorkCategory {
  if (part.name.startsWith("mcp__")) return "tool";
  const kind = toolKind(part.name);
  if (kind === "file") {
    if (!filePathsForTool(part).some((path) => !path.includes("://") || path.startsWith("local://"))) {
      return "tool";
    }
    return shortName(part.name) === "read" ? "read" : "edit";
  }
  if (kind === "bash") return "bash";
  if (kind === "search") return "search";
  if (kind === "task") return "task";
  if (kind === "todo") return "todo";
  return "tool";
}

/** Tern's icon corner dot: amber for file writes, accent for command/code execution, none for reads. */
export function toolAccessOf(part: ToolUiPart): ToolAccess | null {
  const name = shortName(part.name);
  if (["edit", "write", "apply_patch", "hashline", "ast_edit"].includes(name)) {
    // Device writes (xd://…) are tool invocations, not workspace file writes.
    if (filePathsForTool(part).some((path) => !path.includes("://") || path.startsWith("local://"))) {
      return "write";
    }
    return null;
  }
  if (["bash", "shell", "run", "eval", "js", "python"].includes(name)) return "execute";
  return null;
}

function sourceOf(part: ToolUiPart): { id: string; label: string; doing?: string; did?: string } {
  const lower = part.name.toLowerCase();
  const named = NAMED_TOOL_VERBS[lower];
  if (named) return { id: lower, ...named };
  const path = part.name.startsWith("mcp__")
    ? undefined
    : filePathsForTool(part).find((candidate) => candidate.includes("://"));
  const scheme = path?.match(/^([a-z]+):\/\//)?.[1];
  if (!path || !scheme) return toolSource(part);
  if (scheme === "xd") return toolSource({ ...part, args: { path } });
  return { id: scheme, label: SCHEME_LABELS[scheme] ?? scheme };
}

function toolDiffStat(part: ToolUiPart): DiffStat | null {
  const landed = landedEdits(part);
  if (!landed.length) return null;
  let added = 0;
  let removed = 0;
  for (const edit of landed) {
    added += edit.added;
    removed += edit.removed;
  }
  return added > 0 || removed > 0 ? { added, removed } : null;
}

function chipTarget(part: ToolUiPart, category: WorkCategory): string {
  const askTimeout = askTimeoutLabel(part);
  if (askTimeout) return `Ask · ${askTimeout}`;
  if (category === "read" || category === "edit") {
    const paths = filePathsForTool(part);
    if (paths.length > 1) return `${paths.length} files`;
    if (paths[0]) return filePathLabel(paths[0]).basename;
  }
  const face = toolFace(part);
  return face.target || face.label || part.name;
}

/** A running call as a calm messenger status line says it (never raw shell scripts). */
export function calmLiveStepLabel(part: ToolUiPart): string {
  const intent = part.intent?.trim();
  if (intent) return intent.split("\n", 1)[0]!.trim();
  const category = workCategoryOf(part);
  switch (category) {
    case "read": {
      const target = chipTarget(part, "read");
      return target && target !== "Reading" ? `Reading ${target}` : "Reading files";
    }
    case "edit": {
      const target = chipTarget(part, "edit");
      return target && target !== "Editing" ? `Editing ${target}` : "Editing files";
    }
    case "search":
      return shortName(part.name).includes("web") ? "Searching the web" : "Searching";
    case "bash":
      return "Running command";
    case "task":
      return "Running subagent";
    case "todo":
      return "Updating tasks";
    case "tool": {
      const source = sourceOf(part);
      return source.doing ?? `Using ${source.label}`;
    }
  }
}

/** A running call as a live work header says it: "Reading retry.ts", "Running cargo test". */
export function liveStepLabel(part: ToolUiPart): string {
  const category = workCategoryOf(part);
  if (category === "tool") {
    const intent = part.intent?.trim();
    if (intent) return intent;
    const source = sourceOf(part);
    return source.doing ?? `Using ${source.label}`;
  }
  const doing = VERB[category][0];
  const target = chipTarget(part, category);
  if (target.startsWith(`${doing} `) || /^[A-Z][a-z]+ing\b/.test(target)) return target;
  return target && target !== doing ? `${doing} ${target}` : doing;
}

/** Up to `max` distinct tool categories in order of appearance. */
export function workCategories(messages: readonly UiMessage[], max = 4): WorkCategory[] {
  const out: WorkCategory[] = [];
  const seen = new Set<WorkCategory>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (part.kind !== "tool") continue;
      const category = workCategoryOf(part);
      if (seen.has(category)) continue;
      seen.add(category);
      out.push(category);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Anything a settled work stretch would show: a tool call, or a non-empty thought when thinking is visible. */
export function hasShownWork(messages: readonly UiMessage[], thinking: Thinking): boolean {
  return messages.some((message) =>
    message.parts.some(
      (part) =>
        part.kind === "tool" ||
        (part.kind === "thinking" && thinking !== "hidden" && (part.text.trim() !== "" || !!part.redacted)),
    ),
  );
}

/** Extract flattened chronological steps, totals, diff stats, and live/settled titles for one work stretch. */
export function planWorkFold(
  messages: readonly UiMessage[],
  {
    live = false,
    continued = false,
    reply = "",
    thinking = "collapsed",
    summary,
    failedOverride = false,
  }: {
    live?: boolean;
    continued?: boolean;
    reply?: string;
    thinking?: Thinking;
    summary?: WorkTimingSummary;
    failedOverride?: boolean;
  } = {},
): WorkFoldPlan {
  const runSummary = summarizeRun(messages, { continued, live, reply });
  const steps: WorkStep[] = [];
  const seenCallIds = new Set<string>();
  const categories: WorkCategory[] = [];
  const seenCategories = new Set<WorkCategory>();

  let totalAdded = 0;
  let totalRemoved = 0;
  let toolCount = 0;
  let startedAt: number | undefined = summary?.startedAt;
  let fallbackCreatedAt: number | undefined;
  let endedAt: number | undefined = summary?.endedAt;
  let lastToolEnded: number | undefined;
  let pendingThought: { step: WorkThoughtStep; from?: number } | null = null;
  let hasRunningTool = false;
  let lastRunningTool: ToolUiPart | null = null;
  let lastRunningTitle: string | undefined;
  let lastPartKind: UiPart["kind"] | null = null;

  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const msgSlot = slotOf(message);
    const msgStart = messageStartMs(message);
    const msgCreated = message.createdAt?.getTime();
    const msgDone = (message.completedAt ?? message.createdAt)?.getTime();

    if (summary?.startedAt === undefined) {
      if (msgStart !== undefined && Number.isFinite(msgStart)) {
        startedAt = startedAt === undefined ? msgStart : Math.min(startedAt, msgStart);
      } else if (fallbackCreatedAt === undefined && msgCreated !== undefined && Number.isFinite(msgCreated)) {
        fallbackCreatedAt = msgCreated;
      }
    }
    if (msgStart !== undefined && msgDone !== undefined && Number.isFinite(msgDone)) {
      if (summary?.endedAt === undefined) {
        endedAt = endedAt === undefined ? msgDone : Math.max(endedAt, msgDone);
      }
    }

    for (let index = 0; index < message.parts.length; index++) {
      const part = message.parts[index]!;
      if (part.kind === "thinking") {
        lastPartKind = "thinking";
        const hasBody = part.text.trim() !== "" || !!part.redacted;
        if (!hasBody && !live) continue;
        if (thinking === "hidden" && !live) continue;
        const step: WorkThoughtStep = {
          kind: "thought",
          key: `${msgSlot}:thought:${index}`,
          thought: part,
          messageId: message.id,
        };
        const from = lastToolEnded ?? msgStart;
        // If no tool follows in this message, measure against message completion when honest.
        if (from !== undefined && msgDone !== undefined && msgDone > from && !live) {
          step.ms = msgDone - from;
        }
        pendingThought = { step, from };
        if (hasBody || live) steps.push(step);
      } else if (part.kind === "tool") {
        lastPartKind = "tool";
        if (seenCallIds.has(part.callId)) continue;
        seenCallIds.add(part.callId);
        toolCount++;

        if (part.startedAt !== undefined && Number.isFinite(part.startedAt)) {
          if (summary?.startedAt === undefined) {
            startedAt = startedAt === undefined ? part.startedAt : Math.min(startedAt, part.startedAt);
          }
          if (pendingThought && pendingThought.from !== undefined && part.startedAt > pendingThought.from) {
            pendingThought.step.ms = part.startedAt - pendingThought.from;
          }
        }
        let why: ThinkingUiPart | undefined;
        const lead = pendingThought?.step;
        if (lead && thinking !== "hidden" && !lead.thought.redacted && lead.thought.text.trim()
          && !part.intent?.trim() && toolKind(part.name) === "bash") {
          const at = steps.lastIndexOf(lead);
          if (at >= 0) {
            steps.splice(at, 1);
            why = lead.thought;
          }
        }
        const title = why ? intentFromThought(why.text) ?? undefined : undefined;
        pendingThought = null;

        if (part.endedAt !== undefined && Number.isFinite(part.endedAt)) {
          lastToolEnded = part.endedAt;
          if (summary?.endedAt === undefined) {
            endedAt = endedAt === undefined ? part.endedAt : Math.max(endedAt, part.endedAt);
          }
        }

        if (part.state === "running") {
          hasRunningTool = true;
          lastRunningTool = part;
          lastRunningTitle = title;
        }

        const category = workCategoryOf(part);
        if (!seenCategories.has(category)) {
          seenCategories.add(category);
          if (categories.length < 4) categories.push(category);
        }

        const diffStat = toolDiffStat(part);
        if (diffStat) {
          totalAdded += diffStat.added;
          totalRemoved += diffStat.removed;
        }

        const tookMs =
          part.startedAt !== undefined && part.endedAt !== undefined && part.endedAt > part.startedAt
            ? part.endedAt - part.startedAt
            : undefined;

        steps.push({
          kind: "tool",
          key: part.callId,
          part,
          messageId: message.id,
          category,
          access: toolAccessOf(part),
          diffStat,
          tookMs,
          ...(why ? { why } : {}),
          ...(title ? { title } : {}),
        });
      }
    }
  }

  const effectiveStart = startedAt ?? fallbackCreatedAt;
  const durationMs =
    effectiveStart !== undefined && endedAt !== undefined && endedAt > effectiveStart
      ? endedAt - effectiveStart
      : undefined;
  const spoken = durationMs !== undefined ? spokenDuration(durationMs) : null;
  const endedOnFailure = failedOverride || runSummary.finalFailureId !== null || !!summary?.error;
  const failedTail = endedOnFailure
    ? " · failed"
    : runSummary.failed > 0
      ? ` · ${runSummary.failed} ${runSummary.failed === 1 ? "error" : "errors"}`
      : "";
  const interruptedTail =
    !live && runSummary.interrupted > 0
      ? ` · ${runSummary.interrupted === 1 ? "interrupted" : `${runSummary.interrupted} interrupted`}`
      : "";

  let settledTitle: string;
  if (summary?.stopped) {
    settledTitle = spoken ? `Stopped after ${spoken}` : "Stopped";
  } else if (toolCount === 0) {
    settledTitle = spoken ? `Thought for ${spoken}` : "Thought";
    settledTitle += failedTail;
  } else {
    const countPart =
      runSummary.label && runSummary.label !== "Working" && runSummary.label !== "Thought"
        ? runSummary.label
        : "";
    if (spoken && countPart) settledTitle = `Worked for ${spoken} · ${countPart}`;
    else if (spoken) settledTitle = `Worked for ${spoken}`;
    else if (countPart) settledTitle = countPart;
    else settledTitle = `Used ${toolCount} ${toolCount === 1 ? "tool" : "tools"}`;
    settledTitle += `${failedTail}${interruptedTail}`;
  }

  const inFlight = live && (hasRunningTool || lastPartKind === "thinking");
  let liveTitle: string | null = null;
  let calmLiveTitle: string | null = null;
  if (live) {
    if (lastRunningTool) {
      liveTitle = `${(lastRunningTitle ?? liveStepLabel(lastRunningTool)).replace(/[.…]+$/, "")}…`;
      calmLiveTitle = (lastRunningTitle ?? calmLiveStepLabel(lastRunningTool)).replace(/[.…]+$/, "");
    } else if (lastPartKind === "thinking") {
      liveTitle = "Thinking…";
      calmLiveTitle = "Thinking…";
    }
  }

  let latestThoughtText: string | null = null;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i]!;
    if (step.kind === "thought" && !step.thought.redacted) {
      const trimmed = step.thought.text.trim();
      if (trimmed) {
        latestThoughtText = trimmed;
        break;
      }
    }
  }

  const visibleStepCount = steps.length;
  const stepCountText = visibleStepCount > 0 ? `${visibleStepCount} ${visibleStepCount === 1 ? "step" : "steps"}` : "";
  const routineErrorTail =
    !endedOnFailure && runSummary.failed > 0
      ? ` · ${runSummary.failed} ${runSummary.failed === 1 ? "error" : "errors"}`
      : "";
  let calmSettledTitle: string;
  if (summary?.stopped) {
    calmSettledTitle = spoken ? `Stopped after ${spoken}` : "Stopped";
  } else if (toolCount === 0) {
    calmSettledTitle = spoken ? `Thought for ${spoken}` : "Thought";
    calmSettledTitle += failedTail;
  } else if (endedOnFailure) {
    calmSettledTitle = spoken ? `Failed after ${spoken}` : "Failed";
    if (stepCountText) calmSettledTitle += ` · ${stepCountText}`;
  } else {
    if (spoken && stepCountText) calmSettledTitle = `Worked for ${spoken} · ${stepCountText}`;
    else if (spoken) calmSettledTitle = `Worked for ${spoken}`;
    else if (stepCountText) calmSettledTitle = stepCountText;
    else calmSettledTitle = `Used ${toolCount} ${toolCount === 1 ? "tool" : "tools"}`;
    calmSettledTitle += `${routineErrorTail}${interruptedTail}`;
  }

  return {
    steps,
    toolCount,
    categories,
    totalDiff: totalAdded > 0 || totalRemoved > 0 ? { added: totalAdded, removed: totalRemoved } : null,
    summaryLabel: runSummary.label,
    durationMs,
    startedAt: effectiveStart,
    failed: runSummary.failed,
    interrupted: runSummary.interrupted,
    finalFailureId: runSummary.finalFailureId,
    photos: runSummary.photos,
    hasRunningTool,
    inFlight,
    liveTitle,
    settledTitle,
    calmLiveTitle,
    calmSettledTitle,
    latestThoughtText,
  };
}

/** Tern-style command tokenisation: program words, flags, strings, env vars, and shell operators. */
export type CommandTokenKind = "cmd" | "flag" | "str" | "var" | "op" | "plain";
export interface CommandToken {
  kind: CommandTokenKind;
  text: string;
}

const SHELL_OP = /^(&&|\|\||;;|[|&;<>]|2>&1)/;
const QUOTED = /^('[^']*'|"[^"]*")/;
const ENV_VAR = /^(\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]+\})/;
const FLAG = /^(--?[A-Za-z0-9][A-Za-z0-9_.-]*)/;
const WORD = /^([^\s|&;<>'"]+)/;

export function tokenizeCommand(command: string): CommandToken[] {
  const line = command.trim().split("\n", 1)[0] ?? "";
  if (!line) return [];
  const tokens: CommandToken[] = [];
  let i = 0;
  let expectCmd = true;
  while (i < line.length) {
    const rest = line.slice(i);
    const space = rest.match(/^\s+/);
    if (space) {
      tokens.push({ kind: "plain", text: space[0] });
      i += space[0].length;
      continue;
    }
    const op = rest.match(SHELL_OP);
    if (op) {
      tokens.push({ kind: "op", text: op[0] });
      i += op[0].length;
      expectCmd = op[0] === "|" || op[0] === "&&" || op[0] === "||" || op[0] === ";";
      continue;
    }
    const quoted = rest.match(QUOTED);
    if (quoted) {
      tokens.push({ kind: "str", text: quoted[0] });
      i += quoted[0].length;
      expectCmd = false;
      continue;
    }
    const env = rest.match(ENV_VAR);
    if (env) {
      tokens.push({ kind: "var", text: env[0] });
      i += env[0].length;
      expectCmd = false;
      continue;
    }
    const flag = !expectCmd ? rest.match(FLAG) : null;
    if (flag) {
      tokens.push({ kind: "flag", text: flag[0] });
      i += flag[0].length;
      continue;
    }
    const word = rest.match(WORD);
    if (word) {
      const text = word[0];
      if (expectCmd && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
        tokens.push({ kind: "var", text });
      } else {
        tokens.push({ kind: expectCmd ? "cmd" : "plain", text });
        expectCmd = false;
      }
      i += text.length;
      continue;
    }
    tokens.push({ kind: "plain", text: line[i]! });
    i++;
  }
  return tokens;
}

/** Tern-style path split: dim directory, strong filename, quiet `:line` suffix. */
export function splitPathTarget(part: ToolUiPart): { dir: string; name: string; ln: string } | null {
  const paths = filePathsForTool(part);
  if (paths.length !== 1) return null;
  const raw = paths[0]!;
  if (raw.includes("://") && !raw.startsWith("local://")) return null;
  const { basename, parent } = filePathLabel(raw);
  const range = fileRangeFromArgs(part.args);
  return {
    dir: parent ? `${parent}/` : "",
    name: basename,
    ln: range ? `:${range}` : "",
  };
}

/** Primary shell line for a bash/execute tool, for secondary hover/mono display. */
export function commandPreview(part: ToolUiPart): string {
  const cmd = commandFromArgs(part.args) || toolSummary(part.name, part.args);
  return cmd.trim().split("\n", 1)[0] ?? "";
}

/** One-line label for a thought step inside a work fold. */
export function thoughtStepLabel(step: WorkThoughtStep): string {
  return thoughtLabel(step.thought, step.ms);
}

// ---- Bounded per-stretch UI state persistence --------------------------------
// Survives streaming -> committed swaps so user expand/collapse choices are
// never wiped when a message commits, while auto-collapsing cleanly on settle.

export interface StretchUiState {
  /** User's explicit outer open/close choice. Null follows default (`live`). */
  userOpen: boolean | null;
  /** Whether the user expanded earlier hidden steps beyond WORK_VISIBLE_TAIL. */
  showAll: boolean;
  /** Individual step keys currently expanded inline. */
  openSteps: Set<string>;
  /** Last observed `live` flag so `true -> false` resets an untouched/live override to collapse cleanly. */
  wasLive: boolean;
  /** First wall-clock time this device saw the stretch (for honest live elapsed display). */
  firstSeenAt: number;
}

const MAX_STRETCH_STATES = 128;
const stretchStates = new Map<string, StretchUiState>();

export function stretchKeyOf(messages: readonly UiMessage[], explicitKey?: string): string {
  if (explicitKey) return explicitKey;
  const first = messages[0];
  return first ? (first.responseKey ?? slotOf(first)) : "";
}

export function readStretchState(key: string, live: boolean): StretchUiState {
  let state = stretchStates.get(key);
  if (!state) {
    state = {
      userOpen: null,
      showAll: false,
      openSteps: new Set(),
      wasLive: live,
      firstSeenAt: Date.now(),
    };
    if (key) {
      stretchStates.set(key, state);
      if (stretchStates.size > MAX_STRETCH_STATES) {
        const oldest = stretchStates.keys().next().value;
        if (oldest !== undefined) stretchStates.delete(oldest);
      }
    }
  } else if (state.wasLive && !live) {
    // Transitioning live -> settled: smoothly collapse at the end of the turn,
    // UNLESS the reader currently has a step open inline to inspect it.
    state.wasLive = false;
    const inspecting = [...state.openSteps].some((entry) => !entry.startsWith("closed:"));
    if (inspecting) {
      state.userOpen = true;
    } else {
      state.userOpen = null;
      state.showAll = false;
    }
  } else if (!state.wasLive && live) {
    state.wasLive = true;
  }
  return state;
}

export function resetStretchStates(): void {
  stretchStates.clear();
}
