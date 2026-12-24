import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  EyeIcon,
  FileTextIcon,
  GitCompareArrowsIcon,
  LayersIcon,
  MessageSquarePlusIcon,
  MessageSquareReplyIcon,
  MonitorIcon,
  SearchIcon,
  SendIcon,
  SquareIcon,
  TerminalIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { memo, useState, type JSX } from "react";

import { Spinner } from "@/components/ui/spinner";
import type { UiPart } from "@/domain/messages";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { useDirector } from "./DirectorScope";
import { DraftCard } from "./DraftCard";
import { MemoryCard } from "./MemoryCard";
import { getDotAccent } from "./director-state";

export type UiToolPart = Extract<UiPart, { kind: "tool" }>;

const PULSE_TOOL_PREFIX = "pulse_";

export function isDirectorToolPart(part: { kind: string; name?: string }): boolean {
  return part.kind === "tool" && typeof part.name === "string" && part.name.startsWith(PULSE_TOOL_PREFIX);
}

interface ActionMeta {
  Icon: LucideIcon;
  runningLabel: string;
  doneLabel: string;
  targetTitle: string;
  sessionPath: string | null;
  preview: string;
  delivery: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
}

function parseSessionFromOutput(output?: string): string | null {
  if (!output) return null;
  const started = /Started new chat in [^\n]+:\s*(\S+\.jsonl)/i.exec(output);
  if (started?.[1]) return started[1];
  const pathLine = /^\s*path:\s*(\S+\.jsonl)/m.exec(output);
  if (pathLine?.[1]) return pathLine[1];
  return null;
}

function describeDirectorTool(part: UiToolPart): ActionMeta {
  const args = asRecord(part.args);
  const output = part.output ?? "";

  const sessionPath =
    asString(args.sessionPath) ||
    parseSessionFromOutput(output) ||
    null;

  const title =
    asString(args.chatTitle) ||
    (asString(args.cwd) ? basename(asString(args.cwd)) : "") ||
    (sessionPath ? basename(sessionPath) : "");

  const delivery = asString(args.delivery) || null;

  switch (part.name) {
    case "pulse_send_message":
      return {
        Icon: SendIcon,
        runningLabel: "Sending to",
        doneLabel: "Sent to",
        targetTitle: title || "chat",
        sessionPath,
        preview: asString(args.message),
        delivery,
      };
    case "pulse_read_chat":
      return {
        Icon: EyeIcon,
        runningLabel: "Reading",
        doneLabel: "Read",
        targetTitle: title || "chat",
        sessionPath,
        preview: "",
        delivery: null,
      };
    case "pulse_list_chats": {
      const matches = output ? output.match(/^\s*-\s+/gm) : null;
      const count = matches ? matches.length : null;
      return {
        Icon: LayersIcon,
        runningLabel: "Checking chats",
        doneLabel: count !== null ? `Checked ${count} ${count === 1 ? "chat" : "chats"}` : "Checked chats",
        targetTitle: "",
        sessionPath: null,
        preview: asString(args.query) ? `Filter: "${asString(args.query)}"` : "",
        delivery: null,
      };
    }
    case "pulse_search_chats": {
      const q = asString(args.query);
      const matches = output ? output.match(/^\s*-\s+/gm) : null;
      const count = matches ? matches.length : null;
      return {
        Icon: SearchIcon,
        runningLabel: q ? `Searching "${q}"` : "Searching chats",
        doneLabel:
          count !== null
            ? `Found ${count} ${count === 1 ? "match" : "matches"}${q ? ` for "${q}"` : ""}`
            : q
              ? `Searched "${q}"`
              : "Searched chats",
        targetTitle: "",
        sessionPath: null,
        preview: "",
        delivery: null,
      };
    }
    case "pulse_start_chat":
      return {
        Icon: MessageSquarePlusIcon,
        runningLabel: "Starting chat in",
        doneLabel: "Started chat in",
        targetTitle: title || "project",
        sessionPath,
        preview: asString(args.initialMessage),
        delivery: args.worktree ? "worktree" : null,
      };
    case "pulse_stop_chat":
      return {
        Icon: SquareIcon,
        runningLabel: "Stopping",
        doneLabel: "Stopped",
        targetTitle: title || "chat",
        sessionPath,
        preview: "",
        delivery: null,
      };
    case "pulse_answer_question":
      return {
        Icon: MessageSquareReplyIcon,
        runningLabel: "Answering",
        doneLabel: "Answered",
        targetTitle: title || "chat",
        sessionPath,
        preview: asString(args.answer),
        delivery: null,
      };
    case "pulse_check_changes":
      return {
        Icon: GitCompareArrowsIcon,
        runningLabel: "Checking changes in",
        doneLabel: "Checked changes in",
        targetTitle: title || "chat",
        sessionPath,
        preview: "",
        delivery: null,
      };
    case "pulse_read_file":
      return {
        Icon: FileTextIcon,
        runningLabel: "Reading file in",
        doneLabel: "Read file in",
        targetTitle: title || "chat",
        sessionPath,
        preview: asString(args.path) || (asString(args.search) ? `Search: ${asString(args.search)}` : ""),
        delivery: null,
      };
    case "pulse_run_command":
      return {
        Icon: TerminalIcon,
        runningLabel: "Running command in",
        doneLabel: "Ran command in",
        targetTitle: title || "chat",
        sessionPath,
        preview: asString(args.command),
        delivery: null,
      };
    case "pulse_open_on_computer":
      return {
        Icon: MonitorIcon,
        runningLabel: "Opening on computer",
        doneLabel: "Opened on computer",
        targetTitle: title,
        sessionPath,
        preview: "",
        delivery: null,
      };
    default:
      return {
        Icon: LayersIcon,
        runningLabel: part.name.replace(PULSE_TOOL_PREFIX, "").replace(/_/g, " "),
        doneLabel: part.name.replace(PULSE_TOOL_PREFIX, "").replace(/_/g, " "),
        targetTitle: title,
        sessionPath,
        preview: "",
        delivery: null,
      };
  }
}

/**
 * ChatGPT Dot-style inline activity / action card (modeled on
 * DotsComputerActivityBubble / RoomActionBubbleImpl) for Director's cross-chat
 * tools. Shows the action, target chat, preview, live status, and a one-tap
 * "Open" button to jump straight into that conversation.
 */
export const DotActionCard = memo(function DotActionCard({
  part,
  live = false,
}: {
  part: UiToolPart;
  live?: boolean;
}): JSX.Element {
  if (part.name === "pulse_draft_message") return <DraftCard part={part} live={live} />;
  if (part.name === "pulse_remember" || part.name === "pulse_forget") return <MemoryCard part={part} live={live} />;
  return <ActivityCard part={part} live={live} />;
});

function ActivityCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const director = useDirector();
  const [expanded, setExpanded] = useState(false);
  const accent = getDotAccent(director?.accent ?? "blue");
  const meta = describeDirectorTool(part);

  const running = (live && part.state === "running") || (live && part.output === undefined && part.state !== "error");
  const failed = part.state === "error";
  const Icon = meta.Icon;
  const hasDetails = Boolean(part.output && part.output.trim());

  const headline = meta.targetTitle
    ? `${running ? meta.runningLabel : meta.doneLabel} ${meta.targetTitle}`
    : running
      ? meta.runningLabel
      : meta.doneLabel;

  return (
    <div
      data-testid="dot-action-card"
      data-tool={part.name}
      data-status={running ? "running" : failed ? "error" : "done"}
      className={cn(
        "my-1.5 flex min-w-0 flex-col overflow-hidden rounded-lg bg-surface-1/85 ring-1 ring-inset transition-colors duration-[var(--dur-fast)]",
        failed ? "ring-danger/40" : "ring-border-subtle",
      )}
    >
      <div className="flex min-h-[44px] items-center gap-2.5 px-3 py-2">
        <span
          aria-hidden
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-full",
            failed ? "bg-danger/15 text-danger" : "bg-surface-2 text-foreground",
          )}
          style={
            !failed && !running
              ? {
                  backgroundColor: `color-mix(in oklch, ${accent.accent} 16%, transparent)`,
                  color: accent.accent,
                }
              : undefined
          }
        >
          {running ? (
            <Spinner size={14} label={null} />
          ) : failed ? (
            <TriangleAlertIcon className="size-3.5" />
          ) : (
            <Icon className="size-3.5" strokeWidth={2} />
          )}
        </span>

        <button
          type="button"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          onClick={() => hasDetails && setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 flex-col text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[0.875rem] font-medium text-foreground">
              {headline}
            </span>
            {!running && !failed ? (
              <CheckIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={2.2} />
            ) : null}
            {meta.delivery ? (
              <span className="shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">
                {meta.delivery}
              </span>
            ) : null}
          </span>
          {meta.preview ? (
            <span className="mt-0.5 line-clamp-2 text-[0.8125rem] leading-snug text-muted-foreground">
              {meta.preview}
            </span>
          ) : null}
        </button>

        <div className="flex shrink-0 items-center gap-1">
          {meta.sessionPath && director ? (
            <button
              type="button"
              data-testid="dot-action-open"
              onClick={() => {
                haptic("light");
                director.openChat(meta.sessionPath!);
              }}
              className="pressable inline-flex h-8 items-center gap-1 rounded-full bg-surface-2 px-2.5 text-[0.75rem] font-medium text-foreground ring-1 ring-inset ring-border-subtle transition-colors active:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span>Open</span>
              <ArrowUpRightIcon aria-hidden className="size-3.5" />
            </button>
          ) : null}
          {hasDetails ? (
            <button
              type="button"
              aria-label={expanded ? "Hide details" : "Show details"}
              onClick={() => setExpanded((v) => !v)}
              className="flex size-8 items-center justify-center rounded-full text-muted-foreground active:bg-surface-2"
            >
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  "size-4 transition-transform duration-[var(--dur-fast)]",
                  expanded && "rotate-180",
                )}
              />
            </button>
          ) : null}
        </div>
      </div>

      {expanded && hasDetails ? (
        <div
          data-testid="dot-action-output"
          className="border-t border-hairline bg-surface-2/40 px-3 py-2 font-mono text-[12px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words max-h-60 overflow-y-auto"
        >
          {part.output}
        </div>
      ) : null}
    </div>
  );
}
