"use client";

import {
  ActivityIcon,
  ArrowRightLeftIcon,
  BotIcon,
  BrainIcon,
  ChevronRightIcon,
  FilePenIcon,
  FilePenLineIcon,
  FilePlusIcon,
  FileTextIcon,
  FlaskConicalIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GlobeIcon,
  HammerIcon,
  HourglassIcon,
  ImageIcon,
  ListChecksIcon,
  PackageIcon,
  ScissorsIcon,
  SearchIcon,
  TerminalIcon,
  Trash2Icon,
  TriangleAlertIcon,
  WrenchIcon,
  type LucideIcon,
} from "lucide-react";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";

import { MessageResponse } from "@/components/ai-elements/message";
import { Spinner } from "@/components/ui/spinner";
import type { UiMessage } from "@/domain/messages";
import { cn } from "@/lib/utils";
import { prefersReducedMotion, useAppearance } from "@/platform/appearance";
import { startVisibleInterval } from "@/runtime/visible-interval";

import { ChangeCounts } from "./DiffPart";
import { ImagePart } from "./ImagePart";
import { QuickReplies } from "./QuickReplies";
import { ShimmerText } from "./ShimmerText";
import { callState, ToolDetail } from "./ToolSheet";
import { NOTABLE_TOOL_MS, spokenDuration, useNow } from "./duration";
import { pendingQuickQuestion, type PendingAsk } from "./run-summary";
import { countLines, firstErrorLine } from "./tool-summary";
import { LiveTail } from "./tools/BashOutput";
import { parseBashOutput } from "./tools/bash-output";
import { commandFromArgs, toolFace, toolKind, type ToolUiPart } from "./tools/describe";
import { actionText, describeShell, presentTense, shellKind, shellSummary, type ShellAction, type ShellActionKind } from "./tools/shell-describe";
import { PluginBackButton, PluginCard, ToolCardsSuppressed, usePluginClaims } from "../plugins/PluginCard";
import { PluginFlowCards } from "../plugins/PluginFlowCards";
import { usePluginKey } from "../plugins/use-plugin-host";
import { DotActionCard, isDirectorToolPart } from "../director/DotActionCard";
import type { PluginRenderContext } from "@/domain/plugins";
import {
  WORK_VISIBLE_TAIL,
  commandPreview,
  hasShownWork,
  planWorkFold,
  readStretchState,
  splitPathTarget,
  stretchKeyOf,
  thoughtStepLabel,
  tokenizeCommand,
  type CommandTokenKind,
  type WorkCategory,
  type WorkStep,
  type WorkThoughtStep,
  type WorkTimingSummary,
  type WorkToolStep,
} from "./work-fold";

export const WORK_CATEGORY_ICON: Record<WorkCategory, LucideIcon> = {
  read: FileTextIcon,
  edit: FilePenLineIcon,
  search: SearchIcon,
  bash: TerminalIcon,
  task: BotIcon,
  todo: ListChecksIcon,
  tool: WrenchIcon,
};

/** What a shell step mostly did, as its icon. */
const SHELL_ACTION_ICON: Record<ShellActionKind, LucideIcon> = {
  read: FileTextIcon,
  search: SearchIcon,
  list: FolderOpenIcon,
  write: FilePlusIcon,
  edit: FilePenIcon,
  delete: Trash2Icon,
  move: ArrowRightLeftIcon,
  test: FlaskConicalIcon,
  build: HammerIcon,
  install: PackageIcon,
  git: GitBranchIcon,
  fetch: GlobeIcon,
  process: ActivityIcon,
  wait: HourglassIcon,
  look: ImageIcon,
  context: ScissorsIcon,
  run: TerminalIcon,
};

/** Inside an opened shell step: each thing the command did, before the raw command and output. */
function ShellStepAccount({ actions, title }: { actions: readonly ShellAction[]; title: boolean }) {
  const list = actions.length > 1 || (title && actions.length === 1);
  if (!list) return null;
  return (
    <div className="mb-2 flex min-w-0 flex-col gap-1.5 pl-[22px]" data-testid="shell-step-account">
      {list ? (
        <ul className="flex min-w-0 flex-col gap-1" data-testid="shell-step-actions">
          {actions.map((action, index) => {
            const Icon = SHELL_ACTION_ICON[action.kind];
            return (
              <li key={index} className="flex min-w-0 items-start gap-2 text-[12.5px] leading-5 text-muted-foreground">
                <Icon aria-hidden className="mt-[3px] size-3 shrink-0 text-tertiary" />
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">{actionText(action)}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Reasoning as Tern draws it: one step per paragraph on a thin rail, the first by a brain and
 * the rest by a dot, each folded to one line. While it streams the newest step shows whole, so
 * it only grows as it is written; `open` shows every step whole.
 */
export function thoughtSteps(text: string): string[] {
  const out: string[] = [];
  let heading = "";
  for (const raw of text.split(/\n\s*\n/)) {
    let para = raw.replace(/\s+/g, " ").trim();
    if (!para) continue;
    // A paragraph that is one bold run titles the paragraph after it.
    const bold = para.match(/^\*\*([^*]+)\*\*$/);
    if (bold) { heading = heading ? `${heading} ${bold[1]}` : bold[1]!; continue; }
    para = para.replace(/^Still ([a-z])/, (_, c: string) => c.toUpperCase());
    para = para.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
    const step = heading ? `${heading}. ${para}` : para;
    heading = "";
    if (out.at(-1) !== step) out.push(step);
  }
  if (heading) out.push(heading);
  return out;
}

function ThoughtRail({ text, live = false, open = false, trailing }: { text: string; live?: boolean; open?: boolean; trailing?: ReactNode }) {
  const steps = thoughtSteps(text);
  if (!steps.length) return null;
  return (
    <span className="flex min-w-0 flex-col" data-testid="thought-rail">
      {steps.map((step, index) => {
        const whole = open || (live && index === steps.length - 1);
        const last = index === steps.length - 1;
        return (
          <span key={index} className="relative flex min-w-0 items-start gap-2">
            <span aria-hidden className="relative grid h-[22px] w-3.5 shrink-0 place-items-center text-tertiary">
              {index === 0 ? (
                <BrainIcon className={cn("size-3.5", live && "animate-pulse")} />
              ) : (
                <span className={cn("rounded-full", whole ? "size-[7px] bg-muted-foreground/60" : "size-[5px] bg-tertiary/70")} />
              )}
            </span>
            {!last ? <span aria-hidden className="absolute bottom-[-7px] left-[7px] top-[15px] w-px bg-tertiary/35" /> : null}
            <span
              className={cn(
                "min-w-0 flex-1 text-[13px] italic leading-[22px] text-muted-foreground/75",
                whole ? "break-words [overflow-wrap:anywhere]" : "truncate",
              )}
            >
              {step}
            </span>
            {index === 0 && trailing ? <span className="flex h-[22px] shrink-0 items-center">{trailing}</span> : null}
          </span>
        );
      })}
    </span>
  );
}

/** Two rows of three: a run's gallery shows this many pictures, and all but the last of them beside a "+N" box. */
const PHOTO_CAP = 6;

const THOUGHT_TEXT =
  "min-w-0 break-words [overflow-wrap:anywhere] italic text-[12.5px] leading-[1.55] text-muted-foreground/75 " +
  "[&_.md-body]:text-[12.5px] [&_.md-body]:leading-[1.55] [&_.md-body]:text-muted-foreground/75 [&_.md-body_p]:my-1.5 [&_.md-body_ul]:my-1.5 [&_.md-body_ol]:my-1.5 [&_.md-body_li]:my-0.5 [&_.md-body_li>p]:my-0.5 " +
  "[&_.md-body_:is(h1,h2,h3,h4)]:mt-2 [&_.md-body_:is(h1,h2,h3,h4)]:mb-1 [&_.md-body_:is(h1,h2,h3,h4)]:text-[12.5px] [&_.md-body_:is(h1,h2,h3,h4)]:leading-5 [&_.md-body_:is(h1,h2,h3,h4)]:font-medium " +
  "[&_.md-body_pre]:my-2 [&_.md-body_pre]:not-italic [&_.md-body_code]:not-italic [&_.md-body>*:first-child]:mt-0 [&_.md-body>*:last-child]:mb-0";

/** A live thought of at most about this many characters, two lines on a phone, has only just begun. */
const ARRIVING_THOUGHT = 120;

/**
 * Fluid inline CSS Grid accordion (`0fr ↔ 1fr` + opacity + subtle vertical lift).
 * Keeps closed content unmounted so collapsed turns cost zero offscreen DOM; in
 * real browsers with CSS transitions enabled, glides smoothly shut before unmounting.
 *
 * Only a fold that opens on the page glides open, or one that `arrives`: its first words have just
 * been written. Any other that is drawn already open was open before, somewhere else. A live turn
 * gives its groups a new host at every step, and a chat catches up on coming back to the app: each
 * time, text that was being read went away and grew back over a quarter of a second.
 */
function FluidCollapse({
  open,
  arrives = false,
  children,
  className,
}: {
  open: boolean;
  arrives?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [rendered, setRendered] = useState(open);
  const [drawnOpen, setDrawnOpen] = useState(open && !arrives);

  if (open && !rendered) {
    setRendered(true);
  }
  if (!open && drawnOpen) {
    setDrawnOpen(false);
  }

  useLayoutEffect(() => {
    if (open || !rendered) return;
    const node = ref.current;
    const hasTransition =
      node !== null &&
      !prefersReducedMotion() &&
      typeof window !== "undefined" &&
      typeof window.getComputedStyle === "function" &&
      parseFloat(window.getComputedStyle(node).transitionDuration || "0") > 0;
    if (!hasTransition) {
      setRendered(false);
      return;
    }
    const fallback = window.setTimeout(() => setRendered(false), 300);
    return () => window.clearTimeout(fallback);
  }, [open, rendered]);

  if (!open && !rendered) return null;

  return (
    <div
      ref={ref}
      className={cn("fluid-collapse", className)}
      data-open={open ? "true" : "false"}
      style={drawnOpen ? { animation: "none" } : undefined}
      onTransitionEnd={(event) => {
        if (!open && event.target === ref.current && event.propertyName === "grid-template-rows") {
          setRendered(false);
        }
      }}
    >
      <div className="fluid-collapse-inner">{children}</div>
    </div>
  );
}

const CMD_TOKEN_CLASS: Record<CommandTokenKind, string> = {
  cmd: "text-foreground/90 font-medium",
  flag: "text-primary-text",
  str: "text-success",
  var: "text-warning",
  op: "text-tertiary",
  plain: "text-muted-foreground",
};

function CommandRuns({ command, expanded }: { command: string; expanded: boolean }) {
  const tokens = useMemo(() => tokenizeCommand(command), [command]);
  if (!tokens.length) return null;
  return (
    <span className={cn("font-mono text-code", expanded ? "whitespace-pre-wrap break-all" : "truncate")}>
      {tokens.map((token, index) => (
        <span key={index} className={CMD_TOKEN_CLASS[token.kind]}>
          {token.text}
        </span>
      ))}
    </span>
  );
}

/** Live elapsed readout (`4s`, `1m 12s`) while a work fold is running; pauses when hidden. */
function useLiveElapsed(active: boolean, since: number | undefined): string | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || since === undefined) return;
    setNow(Date.now());
    return startVisibleInterval(() => setNow(Date.now()), 1_000);
  }, [active, since]);
  if (!active || since === undefined) return null;
  const elapsed = now - since;
  if (elapsed < NOTABLE_TOOL_MS) return null;
  return spokenDuration(elapsed);
}

function LiveStepClock({ startedAt }: { startedAt: number }) {
  const now = useNow(true);
  const ms = now - startedAt;
  if (ms < NOTABLE_TOOL_MS) return null;
  const value = spokenDuration(ms);
  return value ? (
    <span
      className="shrink-0 text-meta tabular-nums text-tertiary"
      aria-label={`Running for ${value}`}
      data-testid="tool-duration"
    >
      {value}
    </span>
  ) : null;
}

/**
 * One Tern-style tool step (`.sf-work-line`): a 1-line scannable row that
 * expands inline beneath itself (`.sf-work-open`) on tap, and while it is the
 * active tail step (`.sf-work-now`) streams its live command output tail right
 * under the row.
 */
/** A finished step with nothing behind its row: no arguments, no result, no picture. A tap on one opened a gap. */
function isBare(part: ToolUiPart): boolean {
  const said = part.output?.trim();
  return (!said || said === "(no output)") && !part.images?.length && !part.edits?.length && !part.todo?.length
    && !part.search && !part.presentation && !part.pruned
    && Object.values((part.args ?? {}) as Record<string, unknown>).every((value) => value === undefined || value === null || value === "");
}

export const WorkToolStepRow = memo(function WorkToolStepRow({
  step,
  open,
  onToggle,
  live,
  isNow = false,
  sessionPath,
  resultUnknown = false,
  showImages = true,
  routineFailure = false,
  shimmer = true,
}: {
  step: WorkToolStep;
  open: boolean;
  onToggle: (stepKey: string) => void;
  live: boolean;
  isNow?: boolean;
  sessionPath?: string | null;
  resultUnknown?: boolean;
  showImages?: boolean;
  routineFailure?: boolean;
  shimmer?: boolean;
}) {
  const { part } = step;
  const { interrupted, state } = callState(part, live, resultUnknown);
  const running = state === "running";
  const failed = state === "error";
  const alarming = failed && !routineFailure;
  const face = useMemo(() => toolFace(part, state !== part.state), [part, state]);
  const kind = toolKind(part.name);
  const pathTarget = useMemo(() => (kind === "file" ? splitPathTarget(part) : null), [kind, part]);
  const raw = part.output ?? "";
  const hasIntent = !!(part.intent?.trim() && state === part.state);
  const cmdLine = useMemo(() => (kind === "bash" ? commandPreview(part) : ""), [kind, part]);
  // A shell step reads as what it did, in words ("Read app.ts lines 10–40"), not as the program it ran.
  const actions = useMemo(() => (kind === "bash" ? describeShell(commandFromArgs(part.args)) : []), [kind, part.args]);
  const actionLine = useMemo(() => shellSummary(actions), [actions]);
  const title = hasIntent ? face.label : "";
  const readable = kind === "bash" && !!(title || actionLine);

  // Stream the 4-line faded output tail while this tool is the active live tail step.
  const tail = useMemo(
    () => (isNow && running && !open && raw && (kind === "bash" || kind === "generic") ? parseBashOutput(raw) : null),
    [isNow, running, open, raw, kind],
  );
  const errorLine = useMemo(() => (failed && !open ? firstErrorLine(raw) : ""), [failed, open, raw]);
  const lines = useMemo(() => {
    if (kind !== "bash" || running || !raw.trim()) return 0;
    return countLines(raw.replace(/\n+$/, ""));
  }, [kind, running, raw]);
  const commands = part.presentation?.kind === "tool-commands" ? part.presentation.commands.length : 0;
  const meta = [
    commands ? `${commands} ${commands === 1 ? "tool command" : "tool commands"}` : "",
    lines > 0 ? `${lines.toLocaleString()} ${lines === 1 ? "line" : "lines"}` : "",
  ].filter(Boolean).join(" · ");
  const took = !running && !interrupted && step.tookMs !== undefined && step.tookMs >= NOTABLE_TOOL_MS
    ? spokenDuration(step.tookMs)
    : null;

  // Outside a work fold (e.g. Fold work OFF), a transcript plugin claiming this tool renders under its row.
  const suppressed = useContext(ToolCardsSuppressed);
  const claimed = usePluginClaims("transcript.tool", suppressed ? null : part.name);
  const [original, setOriginal] = useState(false);
  const pluginContext = useMemo<PluginRenderContext | null>(
    () =>
      claimed
        ? {
            session: null,
            call: {
              id: part.callId,
              name: part.name,
              args: part.args,
              output: raw,
              state: state === "ok" ? "done" : state,
              truncated: false,
            },
          }
        : null,
    [claimed, part.callId, part.name, part.args, raw, state],
  );
  const { views, onAction } = usePluginKey("transcript.tool", claimed ? part.callId : null, pluginContext);
  const pluginEntry = claimed ? views[0] : undefined;
  const showPluginCard = pluginEntry !== undefined && !original;
  const bare = state === "ok" && !interrupted && !pluginEntry && isBare(part);

  const actionKind = readable ? shellKind(actions) : null;
  const Icon = failed ? TriangleAlertIcon : actionKind ? SHELL_ACTION_ICON[actionKind] : face.icon;

  return (
    <div
      className={cn("flex min-w-0 flex-col", open && "sf-work-open", isNow && "sf-work-now")}
      data-testid="work-step"
      data-kind="tool"
      data-category={step.category}
      data-state={interrupted ? "interrupted" : state}
      data-open={open ? "true" : "false"}
      data-now={isNow ? "true" : undefined}
    >
      <button
        type="button"
        disabled={bare}
        onClick={() => onToggle(step.key)}
        aria-expanded={bare ? undefined : open}
        data-testid="tool-row"
        data-state={interrupted ? "interrupted" : state}
        className={cn(
          "group relative flex min-h-8 w-full min-w-0 items-center gap-2 rounded-lg py-0.5 text-left text-[13.5px] leading-5 outline-none transition-colors duration-[var(--dur-fast)] after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring",
          alarming
            ? "text-foreground"
            : open
              ? "text-foreground"
              : bare ? "text-muted-foreground" : "text-muted-foreground hover:text-foreground",
          failed && errorLine && "items-start",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "work-ic relative grid size-3.5 shrink-0 place-items-center",
            failed && errorLine && "mt-1",
            alarming ? "text-danger" : failed ? "text-danger/80" : "text-tertiary",
          )}
          data-access={!failed ? (step.access ?? undefined) : undefined}
        >
          <Icon className="size-3.5" />
        </span>

        <span className="flex min-w-0 flex-1 flex-col">
          {readable ? (
            // One line, as Tern draws a step: what it is for, then what it ran, quieter, in the space left.
            <span className={cn("flex min-w-0 items-baseline gap-2", open ? "flex-wrap" : "overflow-hidden")}>
              <span className={cn("min-w-0", open ? "break-words" : "shrink truncate")} data-testid="tool-title">
                <ShimmerText active={running && shimmer}>{title || (running ? presentTense(actionLine) : actionLine)}</ShimmerText>
              </span>
              {!open && ((title ? actionLine : cmdLine) || meta) ? (
                <span className="min-w-0 flex-1 basis-0 truncate text-[12px] text-tertiary" data-testid="tool-actions">
                  {title ? actionLine : <span className="font-mono text-[11.5px]">{shellPreview(cmdLine)}</span>}
                  {meta ? <span className="whitespace-pre"> · {meta}</span> : null}
                </span>
              ) : null}
            </span>
          ) : (
          <span className={cn("flex min-w-0 items-baseline gap-1.5", open ? "flex-wrap" : "overflow-hidden")}>
            {hasIntent ? (
              <>
                <span className={cn("min-w-0", open ? "break-words" : "truncate")}>
                  <ShimmerText active={running && shimmer}>{face.label}</ShimmerText>
                </span>
                {cmdLine && !open ? (
                  <span className="hidden min-w-0 flex-1 truncate font-mono text-code text-tertiary sm:inline">
                    {cmdLine}
                  </span>
                ) : null}
              </>
            ) : pathTarget ? (
              <span className={cn("min-w-0", open ? "break-all" : "truncate")}>
                <ShimmerText active={running && shimmer}>{face.label}</ShimmerText>{" "}
                {pathTarget.dir ? <span className="text-tertiary">{pathTarget.dir}</span> : null}
                <span className="text-foreground/90">{pathTarget.name}</span>
                {pathTarget.ln ? <span className="font-mono text-code text-tertiary">{pathTarget.ln}</span> : null}
              </span>
            ) : kind === "bash" && cmdLine ? (
              <span className={cn("min-w-0", open ? "break-all" : "truncate")}>
                <ShimmerText active={running && shimmer}>{face.label}</ShimmerText>{" "}
                <CommandRuns command={cmdLine} expanded={open} />
              </span>
            ) : (
              <span className={cn("min-w-0", open ? "break-words" : "truncate")}>
                <ShimmerText active={running && shimmer}>{face.label}</ShimmerText>
                {face.target ? <span className="text-tertiary"> {face.target}</span> : null}
              </span>
            )}
            {meta ? <span className="shrink-0 whitespace-pre text-tertiary"> · {meta}</span> : null}
          </span>
          )}
          {failed && errorLine ? (
            <span
              className={cn("min-w-0 truncate text-meta", alarming ? "text-danger" : "text-tertiary")}
              data-testid="tool-error-line"
            >
              {errorLine}
            </span>
          ) : null}
        </span>

        {step.diffStat ? (
          <ChangeCounts
            added={step.diffStat.added}
            removed={step.diffStat.removed}
            className="shrink-0 text-meta tabular-nums"
          />
        ) : null}

        {failed && face.failure ? (
          <span className={cn("shrink-0 text-meta tabular-nums", alarming ? "text-danger" : "text-tertiary")}>
            {face.failure}
          </span>
        ) : interrupted ? (
          <span className="shrink-0 text-meta text-tertiary">Interrupted</span>
        ) : null}

        {running ? <span className="sr-only">Running</span> : null}

        {running && part.startedAt !== undefined ? (
          <LiveStepClock startedAt={part.startedAt} />
        ) : took ? (
          <span className="shrink-0 text-meta tabular-nums text-tertiary">{took}</span>
        ) : null}

        {running ? (
          <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
            <Spinner size={14} label={null} />
          </span>
        ) : bare ? null : (
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-tertiary transition-transform duration-[var(--dur-disclosure)] motion-reduce:transition-none",
              open && "rotate-90",
              failed && errorLine && "mt-1",
            )}
          />
        )}
      </button>

      {showPluginCard ? (
        <PluginCard
          pluginName={pluginEntry.pluginName}
          view={pluginEntry.view}
          onAction={(action, item) => onAction(pluginEntry.pluginId, action, item)}
          testId="plugin-tool-card"
          dataAttrs={{ "data-plugin": pluginEntry.pluginId, "data-call": part.callId }}
          onShowOriginal={() => setOriginal(true)}
        />
      ) : null}
      {pluginEntry && !showPluginCard ? (
        <PluginBackButton
          pluginName={pluginEntry.pluginName}
          onClick={() => setOriginal(false)}
          className="self-start"
        />
      ) : null}

      {tail && !showPluginCard ? <LiveTail output={tail} /> : null}

      {!open && !suppressed && showImages && part.images?.length ? (
        <div className="flex flex-col gap-2 pt-1">
          {part.images.map((image, index) => (
            <ImagePart key={`${part.callId}:${index}`} src={image.src} mimeType={image.mimeType} />
          ))}
        </div>
      ) : null}

      <FluidCollapse open={open}>
        <div
          className="mt-1.5 min-w-0 pb-1.5"
          data-testid="work-step-detail"
        >
          {kind === "bash" ? (
            <ShellStepAccount actions={actions} title={!!title} />
          ) : null}
          <ToolDetail
            part={part}
            sessionPath={sessionPath}
            live={live}
            resultUnknown={resultUnknown}
            images={showImages}
          />
        </div>
      </FluidCollapse>
    </div>
  );
});

/** A command's first line without the `cd somewhere &&` that starts most agent commands. */
function shellPreview(line: string): string {
  return line.replace(/^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "") || line;
}

/** One thought step inside a work fold: streams unobstructed in full while active/latest live, folds to "Thought for Xs" when settled. */
const WorkThoughtStepRow = memo(function WorkThoughtStepRow({
  step,
  open,
  onToggle,
  live,
  isNow,
  isLatestLive = false,
  showEyebrow = true,
  thinking,
  shimmer,
}: {
  step: WorkThoughtStep;
  open: boolean;
  onToggle: (stepKey: string) => void;
  live: boolean;
  isNow: boolean;
  isLatestLive?: boolean;
  showEyebrow?: boolean;
  thinking: "hidden" | "collapsed" | "latest";
  shimmer: boolean;
}) {
  const text = step.thought.text.trim();
  const streaming = isNow && live && !step.thought.redacted;
  const showFullLive = (streaming || isLatestLive) && live && !step.thought.redacted;

  if (showFullLive) {
    if (thinking === "hidden" || !text) {
      if (!shimmer) return null;
      return (
        <div className="min-w-0" data-testid="thought" data-live="true">
          <ShimmerText className="flex h-7 items-center text-[13.5px]">Thinking…</ShimmerText>
        </div>
      );
    }
    // Tern: the newest step of a streaming thought shows whole, the earlier ones one line each.
    return (
      <div className="sf-work-now min-w-0" data-now={isNow ? "true" : undefined} data-testid="thought" data-live="true" data-kind="thought">
        <div aria-live="off" data-testid="thought-text">
          <ThoughtRail text={text} live />
        </div>
      </div>
    );
  }

  if (thinking === "hidden" || (!text && !step.thought.redacted)) return null;

  const took = step.ms !== undefined && step.ms >= 1000
    ? <span className="text-meta tabular-nums text-tertiary" data-testid="thought-duration">{spokenDuration(step.ms)}</span>
    : null;
  return (
    <div
      className={cn("flex min-w-0 flex-col", open && "sf-work-open")}
      data-testid="thought"
      data-kind="thought"
      data-open={open ? "true" : "false"}
    >
      <button
        type="button"
        disabled={step.thought.redacted}
        aria-expanded={step.thought.redacted ? undefined : open}
        onClick={() => onToggle(step.key)}
        data-testid="thought-toggle"
        className="relative flex w-full min-w-0 rounded-lg py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {step.thought.redacted ? (
          <span className="flex min-h-[22px] min-w-0 items-center gap-2 text-[13px] italic text-tertiary">
            <BrainIcon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{thoughtStepLabel(step)}</span>
          </span>
        ) : (
          // Each paragraph one line on a rail; a tap shows every paragraph whole.
          <span className="min-w-0 flex-1" data-testid={open ? "thought-text" : undefined}>
            <ThoughtRail text={text} open={open} trailing={took} />
          </span>
        )}
      </button>
    </div>
  );
});

const EMPTY_SET: ReadonlySet<string> = new Set();

export interface WorkFoldProps {
  /** The final reply already owns the change counts and the Review action. */
  hasEditSummary?: boolean;
  /** Stable stretch identity (survives streaming -> committed replacements). */
  stretchKey?: string;
  messages: readonly UiMessage[];
  /** True while this stretch is the active live work tail (no answer has started after it). */
  live: boolean;
  /** True while the enclosing turn is still in flight (tools without results may still be running). */
  toolsLive?: boolean;
  /** Message ID whose running calls are genuinely active (defaults to any message in `messages` when null). */
  liveMessageId?: string | null;
  /** True when the agent continued past this stretch (so earlier errors are routine, not terminal). */
  continued?: boolean;
  /** Reply prose following this stretch (screenshots named in it stay visible). */
  reply?: string;
  sessionPath?: string | null;
  pendingAsk?: PendingAsk;
  onOtherQuestion?: () => void;
  onAnswerSent?: () => void;
  /** Passive subagent transcript: missing tool results are unknown, not interrupted. */
  toolResultUnknown?: boolean;
  /** True on the newest turn's stretch for `Thinking → Latest`. */
  latestThought?: boolean;
  /** Optional explicit timing/stop/error summary computed by `foldTurnWork`. */
  summary?: WorkTimingSummary;
  /** Optional terminal failure flag from `foldTurnWork`. */
  failed?: boolean;
}

/**
 * The unified Tern-aligned work fold for both live and settled tool/thought runs.
 *
 * - Fold work ON (default):
 *   - A live tool shows its current step once, with the clock, change counts
 *     and a diagnostic when available. Opening it shows the last five steps,
 *     earlier steps behind +N, and the active step's full output. Live thoughts
 *     retain their own visibility preference.
 *   - On settle: collapses cleanly to the single `"Worked for Xs · Ran N commands"`
 *     header row.
 *   - Tapping the header ALWAYS expands/collapses immediately (live OR settled).
 *   - Tapping any step row expands its full `ToolDetail` or thought Markdown
 *     inline right beneath that row (`.sf-work-open`).
 * - Fold work OFF:
 *   - Renders every step directly inline without the outer work-fold header.
 */
export const WorkFold = memo(function WorkFold({
  stretchKey: explicitKey,
  messages,
  live,
  toolsLive = live,
  liveMessageId,
  hasEditSummary,
  continued = false,
  reply = "",
  sessionPath,
  pendingAsk,
  onOtherQuestion,
  onAnswerSent,
  toolResultUnknown = false,
  latestThought = false,
  summary,
  failed: failedOverride = false,
}: WorkFoldProps) {
  const { foldWork, thinking } = useAppearance();
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  // Stable, or every settled row would redraw on each streamed token.
  const toggleStepRef = useRef<(stepKey: string) => void>(() => undefined);
  const onToggleStep = useCallback((stepKey: string) => toggleStepRef.current(stepKey), []);

  const key = stretchKeyOf(messages, explicitKey);

  const plan = useMemo(
    () =>
      planWorkFold(messages, {
        live: toolsLive,
        continued,
        reply,
        thinking,
        summary,
        failedOverride,
      }),
    [messages, toolsLive, continued, reply, thinking, summary, failedOverride],
  );
  const end = sessionPath && !live ? plan.steps.at(-1) : undefined;
  const uiState = readStretchState(
    sessionPath ? JSON.stringify([sessionPath, key]) : key,
    live,
    end && JSON.stringify([sessionPath, end.messageId, end.key]),
  );

  const inlinePhotos = useMemo(() => plan.photos.filter((photo) => photo.inline), [plan.photos]);
  // A page can prepend six screenshots to the very run being inspected.
  // Keep the first thumbnail in its square: changing it between touch and
  // lift made Chromium open picture 1 instead of the one pressed (7).
  const firstPhoto = uiState.firstPhoto ? Math.max(0, inlinePhotos.findIndex(photo => photo.key === uiState.firstPhoto)) : 0;
  useLayoutEffect(() => {
    uiState.firstPhoto = inlinePhotos[firstPhoto]?.key;
  }, [uiState, inlinePhotos, firstPhoto]);
  const inlineCalls = useMemo(() => {
    const ids = inlinePhotos.flatMap((photo) => (photo.callId === null ? [] : [photo.callId]));
    return ids.length ? new Set(ids) : EMPTY_SET;
  }, [inlinePhotos]);

  const pendingQuestion = useMemo(() => pendingQuickQuestion(messages, pendingAsk), [messages, pendingAsk]);
  const question = sessionPath && onOtherQuestion ? pendingQuestion : null;

  const endedOnFailure = failedOverride || plan.finalFailureId !== null || !!summary?.error;
  const elapsed = useLiveElapsed(live && plan.inFlight, plan.startedAt ?? uiState.firstSeenAt);

  // Filter out empty or hidden thoughts from the visible step list unless they are the live streaming tail.
  const visibleSteps = useMemo(() => {
    const out: WorkStep[] = [];
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i]!;
      if (step.kind === "tool") {
        if (question && step.part.callId === question.callId) continue;
        out.push(step);
      } else {
        const isLast = i === plan.steps.length - 1;
        if (live && isLast) {
          // While thinking is hidden, keep the shimmering header but skip an empty live thought row.
          if (thinking !== "hidden" && step.thought.text.trim()) out.push(step);
        } else if (thinking !== "hidden" && (step.thought.text.trim() || step.thought.redacted)) {
          out.push(step);
        }
      }
    }
    return out;
  }, [plan.steps, question, live, thinking]);

  const lastThoughtKey = useMemo(() => {
    if (!latestThought || thinking !== "latest" || live) return null;
    for (let i = visibleSteps.length - 1; i >= 0; i--) {
      if (visibleSteps[i]!.kind === "thought") return visibleSteps[i]!.key;
    }
    return null;
  }, [visibleSteps, latestThought, thinking, live]);

  // While live, the newest non-empty thought stays unobstructed in full even after
  // a tool starts running underneath it, so thinking is never clipped or hidden mid-turn.
  const latestLiveThoughtKey = useMemo(() => {
    if (!live || thinking === "hidden") return null;
    for (let i = visibleSteps.length - 1; i >= 0; i--) {
      const step = visibleSteps[i]!;
      if (step.kind === "thought" && !step.thought.redacted && step.thought.text.trim()) {
        return step.key;
      }
    }
    return null;
  }, [visibleSteps, live, thinking]);

  const singleThought =
    visibleSteps.length === 1 && visibleSteps[0]!.kind === "thought" ? visibleSteps[0]! : null;
  const singleRedacted =
    singleThought !== null &&
    singleThought.thought.redacted &&
    !singleThought.thought.text.trim();

  // Nothing visible to draw at all (e.g. settled empty thinking or hidden thinking with no tools/photos/questions).
  if (!live && !hasShownWork(messages, thinking) && !inlinePhotos.length && !question) {
    return null;
  }

  // A live tool already names the operation in the fold title. Keep its log
  // behind that title, but never hide a live thought or override a tap.
  const lastStep = visibleSteps.at(-1);
  const liveTool = live && lastStep?.kind === "tool" && lastStep.part.state === "running" ? lastStep.part : null;
  const defaultOpen = live ? !liveTool || latestLiveThoughtKey !== null
    : singleThought !== null && !singleRedacted && latestThought && thinking === "latest";
  if (live && singleThought && messages[0]?.eagerMarkdown && !singleRedacted && thinking !== "hidden") {
    uiState.readInPlace = true;
  }
  // A completed call briefly has no live tool while the answer is still
  // arriving. Don't open its log for that frame, then fold it on agent_end.
  const inlineTool = key.startsWith("work:") && messages[0]?.eagerMarkdown && lastStep?.kind === "tool"
    && !latestLiveThoughtKey && !endedOnFailure;
  const isOpen = uiState.userOpen ?? (uiState.readInPlace || (!inlineTool && defaultOpen));

  const toggleHead = () => {
    if (inlineTool) uiState.readInPlace = true;
    uiState.userOpen = !isOpen;
    if (!live) uiState.firstShown = isOpen ? undefined : visibleSteps[0]?.key;
    redraw();
  };

  const toggleShowAll = () => {
    if (live) uiState.showAll = !uiState.showAll;
    else uiState.firstShown = visibleSteps[0]?.key;
    redraw();
  };

  const isStepOpen = (stepKey: string): boolean => {
    if (uiState.openSteps.has(stepKey)) return true;
    if (stepKey === lastThoughtKey && !uiState.openSteps.has(`closed:${stepKey}`)) return true;
    return false;
  };

  const toggleStep = (stepKey: string) => {
    if (stepKey === lastThoughtKey) {
      const currentlyOpen = isStepOpen(stepKey);
      if (currentlyOpen) {
        uiState.openSteps.delete(stepKey);
        uiState.openSteps.add(`closed:${stepKey}`);
      } else {
        uiState.openSteps.delete(`closed:${stepKey}`);
        uiState.openSteps.add(stepKey);
      }
    } else if (!uiState.openSteps.delete(stepKey)) {
      uiState.openSteps.add(stepKey);
    }
    redraw();
  };
  toggleStepRef.current = toggleStep;

  const callIsLive = (messageId: string) => toolsLive && (!liveMessageId || messageId === liveMessageId);

  const renderStep = (step: WorkStep, index: number, total: number, insideFold: boolean) => {
    const isNow = live && index === total - 1;
    const open = isStepOpen(step.key);
    if (step.kind === "thought") {
      return (
        <WorkThoughtStepRow
          key={step.key}
          step={step}
          open={open}
          onToggle={onToggleStep}
          live={live}
          isNow={isNow}
          isLatestLive={step.key === latestLiveThoughtKey}
          showEyebrow={!insideFold || total > 1}
          thinking={thinking}
          shimmer={!insideFold}
        />
      );
    }
    if (isDirectorToolPart(step.part)) {
      // Already above the fold's thread. Drawn here as well, a draft had two
      // Send buttons, each unaware of the other.
      if (insideFold) return null;
      return (
        <DotActionCard
          key={step.key}
          part={step.part}
          live={callIsLive(step.messageId)}
        />
      );
    }
    return (
      <WorkToolStepRow
        key={step.key}
        step={step}
        open={open}
        onToggle={onToggleStep}
        live={callIsLive(step.messageId)}
        isNow={isNow}
        sessionPath={sessionPath}
        resultUnknown={toolResultUnknown}
        showImages={!!step.part.images?.length && !inlineCalls.has(step.part.callId)}
        routineFailure={step.part.callId !== plan.finalFailureId}
        shimmer={!insideFold}
      />
    );
  };

  // Director's pulse_* cross-chat tools always surface inline as Dot Action
  // Cards (ChatGPT DotsComputerActivityBubble style) so sent messages, chat
  // reads, and jump buttons are immediately visible without opening a fold.
  const directorSteps = visibleSteps.filter(
    (step): step is WorkToolStep => step.kind === "tool" && isDirectorToolPart(step.part),
  );
  const onlyDirectorSteps =
    directorSteps.length > 0 && directorSteps.length === visibleSteps.length;

  // Tern's run gallery: every picture the run looked at, as boxes of one size over its head; the
  // first PHOTO_CAP show and a "+N" box opens the rest. Each opens whole on tap, and the others,
  // hidden ones too, are a swipe away (`PictureSet`). As wide as its picture, a box was narrow
  // until that had loaded, then put its neighbours on another line. Three share the width: at
  // 96 by 80 px nothing in a screenshot could be told, so each had to be opened.
  const cut = uiState.photosOpen || inlinePhotos.length - firstPhoto <= PHOTO_CAP
    ? inlinePhotos.length : firstPhoto + PHOTO_CAP - 1;
  const hiddenPhotos = firstPhoto + inlinePhotos.length - cut;
  // If the row was full, even adding the +N square can shift the whole
  // gallery by a row. The heading has room without moving any pictures.
  const inHeading = foldWork && !onlyDirectorSteps && !singleRedacted && cut === inlinePhotos.length;
  const showPhotos = hiddenPhotos > 0 && (
    <button
      type="button"
      data-testid="work-shots-more"
      aria-label={`Show all ${inlinePhotos.length} pictures`}
      onClick={() => {
        uiState.firstPhoto = inlinePhotos[0]?.key;
        uiState.photosOpen = true;
        redraw();
      }}
      className={inHeading
        ? "relative ml-auto inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg px-1.5 text-meta tabular-nums text-tertiary after:absolute after:inset-x-0 after:-inset-y-1.5 hover:text-foreground"
        : "grid h-36 place-items-center rounded-lg bg-card text-meta tabular-nums text-muted-foreground"}
    >
      {inHeading && <ImageIcon aria-hidden className="size-3.5" />}
      +{hiddenPhotos}
    </button>
  );
  const squares = inlinePhotos.map((photo, index) => (
    <figure
      key={photo.key}
      hidden={index < firstPhoto || index >= cut}
      className="m-0 h-36 overflow-hidden rounded-lg bg-surface-1 [&_button]:my-0 [&_button]:size-full [&_img]:size-full [&_img]:max-h-none [&_img]:object-cover [&_img]:object-top [&_[data-wide]_img]:object-contain [&_[data-wide]_img]:object-center"
      data-testid="run-photo"
      title={photo.caption || undefined}
    >
      <ImagePart thumbnail src={photo.src} mimeType={photo.mimeType} alt={photo.caption || "Agent screenshot"} />
    </figure>
  ));
  // The viewer reads the DOM in order. Keep the earlier pictures before
  // these, in a single slot even when it is empty: the scroll anchor finds
  // its thumbnail by child index. A hidden figure there sent it 405px away.
  const photosStrip = inlinePhotos.length ? (
    <div className="mt-1.5 grid max-w-[27rem] grid-cols-3 gap-1.5" data-testid="work-shots">
      <div hidden>{squares.slice(0, firstPhoto)}</div>
      {squares.slice(firstPhoto)}
      {!inHeading && showPhotos}
    </div>
  ) : null;

  const extras = (
    <>
      <PluginFlowCards messages={messages} live={toolsLive} sessionPath={sessionPath} />
      {question && sessionPath && onOtherQuestion ? (
        <div className="pt-3">
          <QuickReplies
            key={question.callId}
            question={question}
            sessionPath={sessionPath}
            onOther={onOtherQuestion}
            onSent={() => onAnswerSent?.()}
          />
        </div>
      ) : null}
    </>
  );

  // Director turns composed purely of pulse_* actions render directly as
  // inline DotActionCards without wrapping them behind a collapsed fold row.
  if (onlyDirectorSteps) {
    return (
      <>
        <div
          className="flex min-w-0 flex-col"
          data-testid="turn-work"
          data-folded="false"
          data-live={live ? "true" : undefined}
          data-entry-id={messages[0]?.sourceEntryId}
          data-reading-id={messages.at(-1)?.sourceEntryId}
        >
          {directorSteps.map((step) => (
            <DotActionCard
              key={step.key}
              part={step.part}
              live={callIsLive(step.messageId)}
            />
          ))}
          {photosStrip}
        </div>
        {extras}
      </>
    );
  }

  // Fold work OFF: render every step directly inline (no outer "Worked for…" fold).
  if (!foldWork) {
    return (
      <>
        <div
          className="flex min-w-0 flex-col gap-1"
          data-testid="turn-work"
          data-folded="false"
          data-live={live ? "true" : undefined}
          data-entry-id={messages[0]?.sourceEntryId}
          data-reading-id={messages.at(-1)?.sourceEntryId}
        >
          {visibleSteps.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-0.5" data-testid="work-steps">
              {visibleSteps.map((step, index) => renderStep(step, index, visibleSteps.length, false))}
            </div>
          ) : live && plan.liveTitle ? (
            <ShimmerText className="flex h-7 items-center text-meta">{plan.liveTitle}</ShimmerText>
          ) : null}
          {photosStrip}
        </div>
        {extras}
      </>
    );
  }

  // Fold work ON (fluid inline): calm box-free status line + smooth inline thread
  // (`FluidCollapse`) with unobstructed live thinking; auto-collapses smoothly on settle.
  // Single-thought folds are deduplicated so tapping "Thought for Xs" reveals the thought
  // directly in ONE tap instead of nesting a second "Thought for Xs" toggle inside it.
  if (singleRedacted) {
    return (
      <>
        <div
          className="flex min-w-0 flex-col"
          data-testid="turn-work"
          data-folded="true"
          data-open="false"
          data-entry-id={messages[0]?.sourceEntryId}
          data-reading-id={messages.at(-1)?.sourceEntryId}
        >
          <span
            data-testid="turn-work-title"
            className="inline-flex min-h-9 items-center gap-1.5 text-[13.5px] leading-5 text-tertiary"
          >
            <BrainIcon aria-hidden className="size-3.5 shrink-0" />
            <span>Reasoning hidden</span>
          </span>
          {photosStrip}
        {directorSteps.length > 0 ? (
          <div className="mt-1 flex min-w-0 flex-col">
            {directorSteps.map((step) => (
              <DotActionCard
                key={step.key}
                part={step.part}
                live={callIsLive(step.messageId)}
              />
            ))}
          </div>
        ) : null}
        </div>
        {extras}
      </>
    );
  }

  // A reader who opened six commands was looking at the first. When another
  // page brought 29 more, inserting them before it pushed it off the screen.
  // Offer them beside the title: even a new row above the commands moves them.
  const hidden = live
    ? uiState.showAll ? 0 : Math.max(0, visibleSteps.length - WORK_VISIBLE_TAIL)
    : uiState.firstShown ? Math.max(0, visibleSteps.findIndex(step => step.key === uiState.firstShown)) : 0;
  const drawnSteps = hidden ? visibleSteps.slice(hidden) : visibleSteps;
  const hiddenCategories: WorkCategory[] = [];
  if (live && hidden) {
    for (let i = 0; i < hidden && hiddenCategories.length < 4; i++) {
      const step = visibleSteps[i]!;
      if (step.kind === "tool" && !hiddenCategories.includes(step.category)) hiddenCategories.push(step.category);
    }
  }
  const more = hidden > 0 && (
    <button
      type="button"
      data-testid="work-more"
      onClick={toggleShowAll}
      aria-label={`Show ${hidden} earlier ${hidden === 1 ? "step" : "steps"}`}
      className={cn(
        "relative flex min-h-8 items-center gap-1.5 rounded-lg text-left text-[13px] text-tertiary outline-none transition-colors duration-[var(--dur-fast)] after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        live ? "w-full min-w-0" : "ml-auto shrink-0 px-1.5",
      )}
    >
      {hiddenCategories.map((category) => {
        const CatIcon = WORK_CATEGORY_ICON[category];
        return <CatIcon key={category} aria-hidden className="size-3.5 shrink-0" strokeWidth={1.8} />;
      })}
      <span className="tabular-nums">+{hidden} earlier</span>
    </button>
  );

  const headShimmer = live && plan.calmLiveTitle !== null;
  const headText = headShimmer ? plan.calmLiveTitle! : plan.calmSettledTitle;

  return (
    <>
      <div
        className="flex min-w-0 flex-col"
        data-testid="turn-work"
        data-folded="true"
        data-open={isOpen ? "true" : "false"}
        data-live={live ? "true" : undefined}
        data-entry-id={messages[0]?.sourceEntryId}
        data-reading-id={messages.at(-1)?.sourceEntryId}
      >
        <div className="flex min-w-0 items-center">
          <button
            type="button"
            data-testid="turn-work-title"
            aria-expanded={isOpen}
            onClick={toggleHead}
            className={cn(
              "relative inline-flex min-h-9 max-w-full min-w-0 items-center gap-1.5 rounded-lg text-left text-ui outline-none transition-[color,opacity] duration-[var(--dur-fast)] after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
              headShimmer ? "text-foreground/90" : "text-muted-foreground hover:text-foreground active:text-foreground",
            )}
          >
            {singleThought && !headShimmer ? (
              <BrainIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" />
            ) : null}
            <span
              key={headShimmer ? headText : undefined}
              className={cn("min-w-0 truncate", headShimmer && "step-crossfade")}
              aria-live="off"
            >
              {headShimmer ? <ShimmerText>{headText}</ShimmerText> : headText}
            </span>
            {elapsed ? (
              <span
                aria-hidden
                data-testid="work-group-elapsed"
                className="shrink-0 text-meta tabular-nums text-tertiary"
              >
                · {elapsed}
              </span>
            ) : null}
            {!headShimmer && !hasEditSummary && plan.totalDiff ? (
              <ChangeCounts
                added={plan.totalDiff.added}
                removed={plan.totalDiff.removed}
                className="shrink-0 text-[12.5px] tabular-nums"
              />
            ) : null}
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-tertiary transition-transform duration-[var(--dur-disclosure)] motion-reduce:transition-none",
                isOpen && "rotate-90",
              )}
            />
          </button>
          {inHeading && showPhotos}
          {!live && more}
        </div>

        {photosStrip}
        {directorSteps.length > 0 ? (
          <div className="mt-1 flex min-w-0 flex-col">
            {directorSteps.map((step) => (
              <DotActionCard
                key={step.key}
                part={step.part}
                live={callIsLive(step.messageId)}
              />
            ))}
          </div>
        ) : null}

        {singleThought ? (
          <FluidCollapse
            open={isOpen && !!singleThought.thought.text.trim()}
            arrives={live && singleThought.thought.text.length < ARRIVING_THOUGHT}
          >
            <div
              className="mt-1 min-w-0 pb-1 pl-[22px]"
              data-testid="work-steps"
            >
              <div
                className="min-w-0"
                data-testid="thought"
                data-live={live ? "true" : undefined}
                data-kind="thought"
              >
                <div aria-live="off" className={THOUGHT_TEXT} data-testid="thought-text">
                  <MessageResponse isAnimating={live}>{singleThought.thought.text.trim()}</MessageResponse>
                </div>
              </div>
            </div>
          </FluidCollapse>
        ) : (
          <FluidCollapse open={isOpen && visibleSteps.length > 0}>
            <ToolCardsSuppressed.Provider value>
              <div
                className="mt-0.5 flex min-w-0 flex-col pb-1"
                data-testid="work-steps"
              >
                {live && more ? more : live && uiState.showAll && visibleSteps.length > WORK_VISIBLE_TAIL ? (
                  <button
                    type="button"
                    data-testid="work-less"
                    onClick={toggleShowAll}
                    className="relative flex min-h-8 items-center self-start text-[13px] text-tertiary outline-none after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] hover:text-foreground"
                  >
                    Show fewer
                  </button>
                ) : null}

                {drawnSteps.map((step, idx) =>
                  renderStep(step, hidden + idx, visibleSteps.length, true),
                )}
              </div>
            </ToolCardsSuppressed.Provider>
          </FluidCollapse>
        )}
      </div>
      {extras}
    </>
  );
});

export interface TurnWorkFoldItem {
  kind: "run" | "edits" | "message-work";
  key: string;
  messages: UiMessage[];
  continued?: boolean;
  reply?: string;
}

export interface TurnWorkFoldInput {
  hasEditSummary?: boolean;
  items: TurnWorkFoldItem[];
  summary?: WorkTimingSummary;
  failed: boolean;
}

/** A settled stretch of a turn's work (from `foldTurnWork`) rendered via the same unified `WorkFold`. */
export const TurnWorkFold = memo(function TurnWorkFold({
  work,
  sessionPath,
  latestThought = false,
  toolResultUnknown = false,
}: {
  work: TurnWorkFoldInput;
  sessionPath?: string | null;
  latestThought?: boolean;
  toolResultUnknown?: boolean;
}) {
  const messages = useMemo(
    () => work.items.flatMap((item) => (item.kind === "edits" ? [] : item.messages)),
    [work.items],
  );
  const lastWork = useMemo(() => {
    for (let i = work.items.length - 1; i >= 0; i--) {
      const item = work.items[i]!;
      if (item.kind !== "edits") return item;
    }
    return null;
  }, [work.items]);
  const key = work.items[0]?.key;
  if (!messages.length) return null;
  return (
    <WorkFold
      stretchKey={key}
      messages={messages}
      live={false}
      toolsLive={false}
      continued={lastWork?.continued ?? false}
      reply={lastWork?.reply ?? ""}
      sessionPath={sessionPath}
      latestThought={latestThought}
      toolResultUnknown={toolResultUnknown}
      hasEditSummary={work.hasEditSummary}
      summary={work.summary}
      failed={work.failed}
    />
  );
});
