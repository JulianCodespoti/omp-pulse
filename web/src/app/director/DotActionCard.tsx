import {
  ArrowUpRightIcon,
  EyeIcon,
  FileTextIcon,
  GitCompareArrowsIcon,
  LayersIcon,
  MessageSquarePlusIcon,
  MessageSquareReplyIcon,
  MonitorIcon,
  RepeatIcon,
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
import { JobCard } from "./DirectorJobs";
import { MemoryCard } from "./MemoryCard";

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

/** The chat a reading tool names in its answer; the call itself only carries a file path. */
function titleFromOutput(output: string): string {
  return /^(?:Chat: (.+)|Changes & subagents for (.+) \(\/.*|Files in (.+?):|File .+? \(in (.+)\)(?: is binary.*|:))$/m.exec(output)?.slice(1).find(Boolean) ?? "";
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
    titleFromOutput(output);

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
        runningLabel: "Chats",
        doneLabel: count !== null ? `${count} ${count === 1 ? "chat" : "chats"}` : "Chats",
        targetTitle: "",
        sessionPath: null,
        preview: asString(args.query) ? `“${asString(args.query)}”` : "",
        delivery: null,
      };
    }
    case "pulse_search_chats": {
      const q = asString(args.query);
      const matches = output ? output.match(/^\s*-\s+/gm) : null;
      const count = matches ? matches.length : null;
      return {
        Icon: SearchIcon,
        runningLabel: q ? `“${q}”` : "Chats",
        doneLabel:
          count !== null
            ? `${q ? `“${q}” · ` : ""}${count}`
            : q ? `“${q}”` : "Chats",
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
        preview: asString(args.path) || (asString(args.search) ? `“${asString(args.search)}”` : ""),
        delivery: null,
      };
    case "pulse_run_command":
      return {
        Icon: TerminalIcon,
        runningLabel: "Running in",
        doneLabel: "Ran in",
        targetTitle: title || "chat",
        sessionPath,
        preview: asString(args.command),
        delivery: null,
      };
    case "pulse_job":
      return {
        Icon: RepeatIcon,
        runningLabel: "Jobs",
        doneLabel: "Jobs",
        targetTitle: "",
        sessionPath: null,
        preview: "",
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
 * What Director did across the chats, in its own transcript. A draft, a rule and a
 * job have their own form; everything else is one quiet line, as a step of an
 * agent's work is, that opens the chat it was about.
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
  if (part.name === "pulse_job" && asRecord(part.args).action !== "list") return <JobCard part={part} live={live} />;
  return <ActivityCard part={part} live={live} />;
});

const LOOKS: ReadonlySet<string> = new Set(["pulse_read_chat", "pulse_check_changes", "pulse_read_file"]);

function ActivityCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const director = useDirector();
  const [expanded, setExpanded] = useState(false);
  const meta = describeDirectorTool(part);

  const running = (live && part.state === "running") || (live && part.output === undefined && part.state !== "error");
  const failed = part.state === "error";
  const Icon = failed ? TriangleAlertIcon : meta.Icon;
  const hasDetails = Boolean(part.output && part.output.trim());
  const verb = running ? meta.runningLabel : meta.doneLabel;
  // Looking changes nothing: the picture and what was looked at say it. What
  // Director did to a chat keeps its word.
  const quiet = LOOKS.has(part.name) && meta.targetTitle !== "";

  return (
    <div data-testid="dot-action-card" data-tool={part.name} data-status={running ? "running" : failed ? "error" : "done"} className="flex min-w-0 flex-col">
      <div className="flex min-h-8 min-w-0 items-center gap-1">
        <button
          type="button"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          onClick={() => setExpanded((is) => !is)}
          className="relative flex min-w-0 items-center gap-2 rounded-sm text-left text-[13.5px] leading-5 text-muted-foreground outline-none after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span aria-hidden className={cn("grid size-3.5 shrink-0 place-items-center", failed ? "text-danger" : "text-tertiary")}>
            {running ? <Spinner size={14} label={null} /> : <Icon className="size-3.5" />}
          </span>
          <span className="min-w-0 truncate">
            {quiet ? <span className="sr-only">{verb} </span> : verb}
            {meta.targetTitle ? <span className="text-foreground/90"> {meta.targetTitle}</span> : null}
            {meta.delivery ? <span className="text-tertiary"> · {meta.delivery}</span> : null}
          </span>
        </button>
        {meta.sessionPath && director ? (
          <button
            type="button"
            data-testid="dot-action-open"
            aria-label={`Open ${meta.targetTitle || "chat"}`}
            onClick={() => {
              haptic("light");
              director.openChat(meta.sessionPath!);
            }}
            className="relative flex size-8 shrink-0 items-center justify-center rounded-full text-tertiary outline-none after:absolute after:-inset-1.5 after:content-[''] active:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowUpRightIcon aria-hidden className="size-3.5" />
          </button>
        ) : null}
      </div>
      {meta.preview ? <p className="line-clamp-2 break-words pb-1.5 pl-[22px] text-[13px] leading-5 text-tertiary">{meta.preview}</p> : null}
      {expanded && hasDetails ? (
        <div
          data-testid="dot-action-output"
          className="mb-2 ml-[22px] max-h-60 overflow-y-auto whitespace-pre-wrap break-words font-mono text-code text-tertiary"
        >
          {part.output}
        </div>
      ) : null}
    </div>
  );
}
