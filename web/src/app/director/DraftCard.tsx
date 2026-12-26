import { ArrowUpIcon, BookmarkIcon, CheckIcon, MinusIcon, PencilLineIcon, XIcon, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type JSX, type RefObject } from "react";

import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { getDraftNamespace, recoverDraft } from "../composer/use-draft";
import { showErrorToast, showToast } from "../Notices";
import { openWorkspace } from "../nav/panels";
import { IconAction } from "../ui/IconAction";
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
 * A message Director wrote for a chat. It is the reader's own message, not sent
 * yet, and drawn as one: the outline of their bubble, which fills in when it
 * goes. A correction needs no button: it is the next thing said to Director.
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
export function Draft({ id, path, text: written, title: called, rules, failed = false, pending = false, named = true }: {
  id?: string;
  path?: string;
  text: string;
  title: string;
  rules: readonly unknown[];
  failed?: boolean;
  /** It is still being written. */
  pending?: boolean;
  /** Say which chat it is for. */
  named?: boolean;
}): JSX.Element {
  const director = useDirector();
  const drafts = useDirectorDrafts();
  const memory = useDirectorMemory();
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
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
      setState("sent");
      showToast(`Sent to ${title}`, "success", { label: "Open", onClick: () => director.openChat(path) });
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
      // Added after anything already typed there, never in its place.
      recoverDraft(path, text, getDraftNamespace());
      director.openChat(path);
    } catch (error) {
      showErrorToast(error);
    }
  };

  const gone = state === "sent" || fate === "sent" || fate === "reworded";
  if (!failed && !gone && !open && fate !== "waiting") {
    return (
      <section data-testid="director-draft" data-fate={fate} aria-label={`Draft for ${title}. ${FATE[fate].label}`} className="my-1 flex min-w-0 justify-end">
        <button
          type="button"
          aria-expanded={whole}
          onClick={() => setWhole((is) => !is)}
          className="-my-1.5 min-h-11 min-w-0 max-w-[85%] rounded-sm text-left text-[13px] leading-5 text-tertiary outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span data-testid="director-draft-text" className={cn("block", whole ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : "truncate line-through")}>{text}</span>
        </button>
      </section>
    );
  }
  return (
    <section
      ref={place}
      data-testid="director-draft"
      data-fate={state === "sent" ? "sent" : fate}
      aria-label={`Draft for ${title}`}
      className="my-3 ml-auto flex w-fit min-w-[min(100%,15rem)] max-w-[85%] flex-col gap-1.5"
    >
      <p
        data-testid="director-draft-text"
        className={cn(
          "ml-auto min-w-0 max-w-full select-text whitespace-pre-wrap break-words rounded-[calc(1.25rem*var(--radius-scale,1))] rounded-br-md px-4 py-2.5 text-body text-foreground ring-1 ring-inset [overflow-wrap:anywhere]",
          "transition-[background-color,box-shadow] duration-[var(--dur-slow)] ease-[var(--ease-smooth)] motion-reduce:transition-none",
          gone ? "bg-user-bubble ring-transparent" : failed ? "ring-danger/40" : "ring-border-strong",
        )}
      >
        {text}
      </p>
      {ready && fate === "other" ? (
        <p data-testid="director-draft-since" className="pl-4 text-[13px] text-tertiary">You’ve written there since</p>
      ) : null}
      <footer className="flex min-h-8 min-w-0 items-center gap-3 pl-4 text-[13px] text-tertiary">
        {failed ? (
          <p role="status" className="min-w-0 flex-1 text-danger">Couldn’t show</p>
        ) : named ? (
          <button
            type="button"
            data-testid="director-draft-open"
            aria-label={`Open ${title}`}
            disabled={!path || !director}
            onClick={() => { haptic("light"); if (path) director?.openChat(path); }}
            className="-my-1.5 min-h-11 min-w-0 truncate rounded-sm outline-none active:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            {title}
          </button>
        ) : null}
        {followed.length > 0 && !gone ? (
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
        {gone ? (
          <span role="status" className="ml-auto flex"><FateMark fate={fate === "reworded" ? "reworded" : "sent"} /></span>
        ) : ready ? (
          <span className="ml-auto flex shrink-0 items-center gap-3">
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
        ) : pending ? <Spinner size={14} label={null} className="ml-auto" /> : null}
      </footer>
    </section>
  );
}
