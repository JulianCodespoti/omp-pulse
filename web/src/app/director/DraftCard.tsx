import { ArrowUpIcon, BookmarkIcon, CheckIcon, MinusIcon, PencilLineIcon, XIcon, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type JSX, type RefObject } from "react";

import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { clockTime } from "../clock-time";
import { showErrorToast } from "../Notices";
import { openWorkspace } from "../nav/panels";
import { IconAction } from "../ui/IconAction";
import { useComputerOf } from "./computers";
import { DirectorMark } from "./DirectorMark";
import { useDirector } from "./DirectorScope";
import type { UiToolPart } from "./DotActionCard";
import { refreshDirectorDrafts, useDirectorDrafts, useDirectorMemory, type DraftFate } from "./knowledge";

/** What came of a draft once it is no longer waiting. `accent`: it was right as written. */
const FATE: Record<Exclude<DraftFate, "waiting">, { Icon: LucideIcon; label: string; accent?: true }> = {
  sent: { Icon: CheckIcon, label: "Sent as written", accent: true },
  reworded: { Icon: PencilLineIcon, label: "Sent with changes" },
  other: { Icon: XIcon, label: "You sent something else" },
  redrafted: { Icon: XIcon, label: "Replaced by a newer draft" },
  unused: { Icon: MinusIcon, label: "Not sent" },
};

/** The same above the draft itself, where the chat and the time can follow. */
const SAYS: Record<Exclude<DraftFate, "waiting">, string> = {
  sent: "Draft sent",
  reworded: "Draft sent with changes",
  other: "Draft not sent, you wrote something else",
  redrafted: "Draft replaced by a newer one",
  unused: "Draft not sent",
};

/** What came of a draft, as a mark. */
export function FateMark({ fate }: { fate: Exclude<DraftFate, "waiting"> }): JSX.Element {
  const { Icon, label, accent } = FATE[fate];
  return (
    <span role="img" aria-label={label} title={label} className={cn("shrink-0", accent ? "text-primary-text" : "text-tertiary")}>
      <Icon aria-hidden className="size-4" strokeWidth={accent ? 2.25 : 1.75} />
    </span>
  );
}

/**
 * Have the agent of the chat at `path` started while the message for it is on screen, as that chat's own message box does
 * when it is tapped. A message sent from here waited for all of it: 3.6 seconds, for a chat with a file of 94 MB.
 */
function useAgentReady(place: RefObject<Element | null>, path: string | undefined): void {
  const warm = useDirector()?.warm;
  useEffect(() => {
    const element = place.current;
    if (!path || !warm || !element || typeof IntersectionObserver === "undefined") return;
    let shown = false;
    const ask = () => {
      if (shown && document.visibilityState === "visible") warm(path);
    };
    const observer = new IntersectionObserver((entries) => {
      shown = entries.at(-1)!.isIntersecting;
      ask();
    });
    observer.observe(element);
    // The agent is stopped again when nobody has looked for a while.
    document.addEventListener("visibilitychange", ask);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", ask);
    };
  }, [place, path, warm]);
}

/**
 * A message Director wrote for a chat. It stands on Director's side and says what it is above the words, before it goes
 * and after: drawn as the reader's own bubble, one that had been sent could not be told from what they wrote themselves.
 * While it can go it is an outline with its Send; then only a quotation of Director is left. A correction needs no
 * button: it is the next thing said to Director.
 */
export function DraftCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const args = (part.args ?? {}) as { message?: unknown; chatTitle?: unknown; rules?: unknown };
  return (
    <Draft
      id={/as draft (d\d+) for/.exec(part.output ?? "")?.[1]}
      path={/^path: (\S.*\.jsonl)$/m.exec(part.output ?? "")?.[1]}
      text={typeof args.message === "string" ? args.message : ""}
      title={typeof args.chatTitle === "string" ? args.chatTitle : ""}
      rules={Array.isArray(args.rules) ? args.rules : []}
      failed={part.state === "error"}
      pending={live && !part.output}
    />
  );
}

/** The draft itself: `id` in the ledger, for the chat at `path`. */
export function Draft({ id, path, text: written, title: called, rules, failed = false, pending = false, reported = false }: {
  id?: string;
  path?: string;
  text: string;
  title: string;
  rules: readonly unknown[];
  failed?: boolean;
  /** It is still being written. */
  pending?: boolean;
  /** In a job's report, which has named its chat. */
  reported?: boolean;
}): JSX.Element {
  const director = useDirector();
  const drafts = useDirectorDrafts();
  const memory = useDirectorMemory();
  const computer = useComputerOf(path);
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  /** When it went from here, until the ledger says. */
  const [wentAt, setWentAt] = useState(0);
  // State is a render behind: two quick taps sent the message twice.
  const sending = useRef(false);
  const [whole, setWhole] = useState(false);

  const known = drafts.data?.drafts.find((draft) => draft.id === id);
  const text = known?.text ?? written;
  const title = known?.title || called || "chat";
  const fate = known?.outcome?.fate ?? "waiting";
  const open = known ? known.open === true : true;
  const ready = Boolean(path) && open && state !== "sent" && !failed;
  const followed = rules
    .map((rule) => memory.data?.rules.find((known) => known.id === rule && known.state === "active"))
    .filter((rule) => rule !== undefined);
  // Only for the newest that can still go: an agent takes about 300 MB, and a job's report can hold a draft for every chat.
  const next = drafts.data?.drafts.find((draft) => (draft.outcome?.fate ?? "waiting") === "waiting");
  const place = useRef<HTMLElement | null>(null);
  useAgentReady(place, ready && known && known === next ? path : undefined);

  const send = async () => {
    if (!director || !path || sending.current) return;
    sending.current = true;
    haptic("light");
    setState("sending");
    try {
      await director.send(path, text);
      setWentAt(Date.now());
      setState("sent");
      refreshDirectorDrafts();
    } catch (error) {
      sending.current = false;
      setState("idle");
      showErrorToast(error);
    }
  };
  const edit = () => {
    if (!director || !path) return;
    haptic("light");
    try {
      director.edit(path, text);
    } catch (error) {
      showErrorToast(error);
    }
  };

  const gone = state === "sent" || fate === "sent" || fate === "reworded";
  const over = !failed && !gone && !open && fate !== "waiting";
  const settled = gone || over;
  const shown = state === "sent" && fate !== "reworded" ? "sent" : fate;
  const at = gone ? clockTime(known?.outcome?.sentAt ?? wentAt) : "";
  const says = failed ? "Couldn’t show the draft" : shown === "waiting" || !settled ? "Draft" : SAYS[shown];
  // In a job's report its chat is named above it.
  const named = !reported && !failed && (!settled || gone || shown === "unused");
  return (
    <section
      ref={place}
      data-testid="director-draft"
      data-fate={shown}
      aria-label={`Director’s draft for ${title}`}
      className={cn("flex w-fit max-w-[88%] flex-col gap-1.5", reported ? "mt-2" : "my-3")}
    >
      <button
        type="button"
        data-testid="director-draft-open"
        aria-label={`Open ${title}`}
        disabled={!path || !director}
        onClick={() => { haptic("light"); if (path) director?.openChat(path); }}
        className="relative flex min-w-0 max-w-full items-start gap-2 self-start rounded-sm text-left text-note text-tertiary outline-none after:absolute after:inset-x-0 after:inset-y-[calc((100%-44px)/2)] after:content-[''] active:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <DirectorMark className={cn("mt-[5px] w-[18px]", ready ? "text-primary-text" : "text-tertiary")} />
        <span role={settled || failed ? "status" : undefined} className={cn("min-w-0 break-words", failed && "text-danger")}>
          {says}
          {named ? <>{settled ? " to " : " for "}<span className="text-foreground">{title}</span></> : null}
          {named && computer ? ` · ${computer}` : null}
          {at ? <span className="whitespace-nowrap tabular-nums">{` · ${at}`}</span> : null}
        </span>
      </button>
      <div
        className={cn(
          "min-w-0 transition-colors duration-[var(--dur-slow)] ease-[var(--ease-smooth)] motion-reduce:transition-none",
          // The words keep their place when the outline goes.
          settled ? "border-l-2 border-border-strong pl-3.5"
            : cn("min-w-[min(100%,15rem)] rounded-[calc(1.125rem*var(--radius-scale,1))] rounded-tl-[calc(0.375rem*var(--radius-scale,1))] px-4 pb-2 pt-2.5 ring-1 ring-inset", failed ? "ring-danger/40" : "ring-border-strong"),
        )}
      >
        {settled ? (
          <button type="button" aria-expanded={whole} onClick={() => setWhole((is) => !is)} className="relative block max-w-full rounded-sm text-left outline-none after:absolute after:inset-x-0 after:inset-y-[calc((100%-44px)/2)] after:content-[''] focus-visible:ring-2 focus-visible:ring-ring">
            <span data-testid="director-draft-text" className={cn("block whitespace-pre-wrap break-words text-ui [overflow-wrap:anywhere]", gone ? "text-muted-foreground" : "text-tertiary", !whole && (gone ? "line-clamp-3" : "line-clamp-1"))}>{text}</span>
          </button>
        ) : (
          <p data-testid="director-draft-text" className="select-text whitespace-pre-wrap break-words text-body text-foreground [overflow-wrap:anywhere]">{text}</p>
        )}
        {ready || pending ? (
          <footer className="mt-1 flex min-h-8 min-w-0 items-center gap-3 text-note text-tertiary">
            {fate === "other" ? <p data-testid="director-draft-since" className="min-w-0">You’ve written there since</p> : null}
            {pending ? <Spinner size={14} label={null} className="ml-auto" /> : (
              <span className="-mr-1.5 ml-auto flex shrink-0 items-center gap-3">
                {followed.length > 0 ? (
                  <button
                    type="button"
                    data-testid="director-draft-rules"
                    aria-label={`Follows ${followed.length} ${followed.length === 1 ? "rule" : "rules"}`}
                    onClick={() => openWorkspace("rules")}
                    className="relative flex min-h-8 min-w-8 shrink-0 items-center justify-center gap-1 rounded-sm tabular-nums outline-none after:absolute after:-inset-1.5 after:content-[''] active:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <BookmarkIcon aria-hidden className="size-3.5" strokeWidth={1.75} />
                    {followed.length}
                  </button>
                ) : null}
                <IconAction Icon={PencilLineIcon} label="Edit in chat" data-testid="director-draft-edit" onClick={edit} />
                <button
                  type="button"
                  data-testid="director-draft-send"
                  aria-label={`Send to ${title}`}
                  title="Send"
                  aria-busy={state === "sending"}
                  disabled={state !== "idle"}
                  onClick={() => void send()}
                  className="pressable relative flex size-8 items-center justify-center rounded-full bg-primary text-primary-foreground outline-none after:absolute after:-inset-1.5 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {state === "sending" ? <Spinner size={14} label={null} /> : <ArrowUpIcon aria-hidden className="size-4" strokeWidth={2.25} />}
                </button>
              </span>
            )}
          </footer>
        ) : null}
      </div>
    </section>
  );
}
