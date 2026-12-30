import {
  ArrowUpRightIcon,
  BookOpenIcon,
  EyeIcon,
  GitCompareArrowsIcon,
  LayersIcon,
  MessageSquarePlusIcon,
  MessageSquareReplyIcon,
  MonitorIcon,
  NotebookPenIcon,
  RepeatIcon,
  SearchIcon,
  SendIcon,
  Settings2Icon,
  SlidersHorizontalIcon,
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
import { useComputerOf } from "./computers";
import { useDirector } from "./DirectorScope";
import { DraftCard } from "./DraftCard";
import { JobCard } from "./DirectorJobs";
import { MemoryCard } from "./MemoryCard";

export type UiToolPart = Extract<UiPart, { kind: "tool" }>;

const PULSE_TOOL_PREFIX = "pulse_";

export { isDirectorToolPart } from "./transcript";

interface ActionMeta {
  Icon: LucideIcon;
  runningLabel: string;
  doneLabel: string;
  targetTitle: string;
  sessionPath: string | null;
  preview: string;
  delivery: string | null;
  /** What the chat runs on. In a line of its own: behind the name of the chat a phone cut it off. */
  runsOn?: string;
}

/** What Director was told that a chat runs on, without whose model it is. */
const toldRunsOn = (said: RegExp, output: string): string | undefined => said.exec(output)?.[1]?.replace(/^[^/\s]+\//, "");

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

function parseSessionFromOutput(output = ""): string | null {
  // A chat started before this was said in the same way stands as "Started new chat in web: <path>".
  return /^(?:path: |Started new chat in [^\n]+?: )(\S.*\.jsonl)$/m.exec(output)?.[1] ?? null;
}

/** The chat a reading tool names in its answer; the call itself only carries its id. */
function titleFromOutput(output: string): string {
  return /^Chat: (.+)$/m.exec(output)?.[1] ?? "";
}

function deliveryNote(output: string): string | null {
  if (output.includes("NOT THERE YET")) return "waits for an agent";
  if (output.includes("NOBODY KNOWS")) return "may not have arrived";
  return null;
}

const LOOKUP_LABEL: Readonly<Record<string, string>> = {
  history: "Searched chat history",
  search: "Searched knowledge",
  read: "Read lesson",
  source: "Checked source",
  evidence: "Read chat excerpt",
};

function describeDirectorTool(part: UiToolPart): ActionMeta {
  const args = asRecord(part.args);
  const output = part.output ?? "";

  // The call names a chat by its id or title as well. Only its file can be opened.
  const named = asString(args.sessionPath);
  const sessionPath = parseSessionFromOutput(output) ?? (named.endsWith(".jsonl") ? named : null);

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
        doneLabel: deliveryNote(output) ? "Message to" : "Sent to",
        targetTitle: title || "chat",
        sessionPath,
        preview: asString(args.message),
        // "Sent" is not "arrived": its agent has to say that it has it.
        delivery: deliveryNote(output) ?? delivery,
      };
    case "pulse_lookup":
      return {
        Icon: BookOpenIcon,
        runningLabel: "Looking up knowledge",
        doneLabel: LOOKUP_LABEL[asString(args.action)] ?? "Looked up knowledge",
        targetTitle: "",
        sessionPath: null,
        preview: asString(args.query) ? `“${asString(args.query)}”` : "",
        delivery: null,
      };
    case "pulse_learn":
      return {
        Icon: NotebookPenIcon,
        runningLabel: "Updating knowledge",
        doneLabel: args.action === "retire" ? "Withdrew lesson" : "Saved lesson",
        targetTitle: asString(args.title),
        sessionPath: null,
        preview: "",
        delivery: null,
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
        delivery: [deliveryNote(output), args.worktree ? "worktree" : ""].filter(Boolean).join(" · ") || null,
        runsOn: toldRunsOn(/^It (?:runs|is empty, and begins) on (.+?)\.(?:$| Show)/m, output) ?? asString(args.model),
      };
    case "pulse_set_chat":
      return {
        Icon: SlidersHorizontalIcon,
        runningLabel: "Changing",
        doneLabel: "Changed",
        targetTitle: title || "chat",
        sessionPath,
        // What its agent says that it runs on now, not what it was asked for.
        preview: "",
        delivery: null,
        runsOn: toldRunsOn(/Now it runs on (.+)\.$/m, output) ?? [args.model, args.thinking, args.speed, args.name].map(asString).filter(Boolean).join(", "),
      };
    case "pulse_settings": {
      const changes = asString(args.key) !== "";
      return {
        Icon: Settings2Icon,
        runningLabel: changes ? "Changing a setting" : "Settings",
        doneLabel: changes ? output.split("\n", 1)[0] || "Settings" : "Settings",
        targetTitle: "",
        sessionPath: null,
        preview: changes ? "" : asString(args.find) && `“${asString(args.find)}”`,
        delivery: null,
      };
    }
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
  // An interrupted call has no result. A success verb, editable draft or a
  // spinner on a settled transcript all misrepresent that state.
  if (!live && part.state === "running") return <ActivityCard part={part} live={false} />;
  if (part.name === "pulse_draft_message") return <DraftCard part={part} live={live} />;
  if (part.name === "pulse_remember") return <MemoryCard part={part} live={live} />;
  if (part.name === "pulse_job" && asRecord(part.args).action !== "list") return <JobCard part={part} live={live} />;
  return <ActivityCard part={part} live={live} />;
});

/** What stands in the line when it did not come off: "Sent to" beside a warning sign was read as sent. */
const NOT_DONE: Readonly<Record<string, string>> = {
  pulse_send_message: "Not sent to",
  pulse_read_chat: "Couldn’t read",
  pulse_lookup: "Couldn’t look up knowledge",
  pulse_learn: "Couldn’t update knowledge",
  pulse_list_chats: "Couldn’t list chats",
  pulse_search_chats: "Search failed",
  pulse_check_changes: "Couldn’t check changes in",
  pulse_open_on_computer: "Couldn’t open",
  pulse_job: "Couldn’t load jobs",
  pulse_start_chat: "Not started in",
  pulse_set_chat: "Not changed:",
  pulse_settings: "Setting not changed",
  pulse_stop_chat: "Not stopped:",
  pulse_answer_question: "Not answered:",
  pulse_run_command: "Not run in",
};

const LOOKS: ReadonlySet<string> = new Set(["pulse_read_chat", "pulse_check_changes"]);

function ActivityCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const director = useDirector();
  const [expanded, setExpanded] = useState(false);
  const meta = describeDirectorTool(part);
  const computer = useComputerOf(meta.sessionPath);

  const running = live && part.state === "running";
  const unknown = !live && part.state === "running";
  const failed = part.state === "error";
  const Icon = failed ? TriangleAlertIcon : meta.Icon;
  const hasDetails = Boolean(part.output && part.output.trim());
  const verb = unknown ? `Unconfirmed: ${part.name.slice(PULSE_TOOL_PREFIX.length).replace(/_/g, " ")}`
    : running ? meta.runningLabel : failed ? NOT_DONE[part.name] ?? "Action failed" : meta.doneLabel;
  // Why it was not done matters more than what was to be done.
  const preview = failed ? part.output?.trim().split("\n", 1)[0] : meta.preview;
  // Looking changes nothing: the picture and what was looked at say it. What
  // Director did to a chat keeps its word.
  const quiet = !failed && !unknown && LOOKS.has(part.name) && meta.targetTitle !== "";

  return (
    <div data-testid="dot-action-card" data-tool={part.name} data-status={unknown ? "unknown" : running ? "running" : failed ? "error" : "done"} className="flex min-w-0 flex-col">
      <div className="flex min-h-8 min-w-0 items-center gap-1">
        <button
          type="button"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          onClick={() => setExpanded((is) => !is)}
          className="relative flex min-w-0 items-center gap-2 rounded-sm text-left text-[13.5px] leading-5 text-muted-foreground outline-none after:absolute after:inset-x-0 after:inset-y-[calc((100%-44px)/2)] after:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span aria-hidden className={cn("grid size-3.5 shrink-0 place-items-center", failed ? "text-danger" : "text-tertiary")}>
            {running ? <Spinner size={14} label={null} /> : <Icon className="size-3.5" />}
          </span>
          <span className="min-w-0 truncate">
            {quiet ? <span className="sr-only">{verb} </span> : verb}
            {meta.targetTitle ? <span className="text-foreground/90"> {meta.targetTitle}</span> : null}
            {computer ? <span className="text-tertiary"> · {computer}</span> : null}
            {meta.delivery && part.state === "ok" ? <span className="text-tertiary"> · {meta.delivery}</span> : null}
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
      {meta.runsOn && part.state === "ok" ? <p className="mb-1.5 truncate pl-[22px] text-[13px] leading-5 text-tertiary">{meta.runsOn}</p> : null}
      {/* A margin: in a padding below, the tops of the line that is cut off showed. */}
      {preview ? <p className="mb-1.5 line-clamp-2 break-words pl-[22px] text-[13px] leading-5 text-tertiary">{preview}</p> : null}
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
