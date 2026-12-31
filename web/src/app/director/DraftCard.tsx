import { ArrowUpIcon, BookmarkIcon, CheckIcon, MinusIcon, PencilLineIcon, XIcon, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type JSX, type RefObject } from "react";

import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { telemetryOn, track } from "../../platform/telemetry";
import { getDraftNamespace } from "../composer/use-draft";
import { haptic } from "@/platform/haptic";
import { clockTime } from "../clock-time";
import { showErrorToast } from "../Notices";
import { openWorkspace } from "../nav/panels";
import { IconAction } from "../ui/IconAction";
import { useComputerOf } from "./computers";
import { DirectorMark } from "./DirectorMark";
import { useDirector } from "./DirectorScope";
import { draftReceipt } from "./transcript";
import type { UiToolPart } from "./DotActionCard";
import { dismissDraft, exposedDraft, refreshDirectorDrafts, useDirectorDrafts, useDirectorMemory, type DraftFate } from "./knowledge";

/** What came of a draft once it is no longer waiting. */
export const FATE: Record<Exclude<DraftFate, "waiting">, { Icon: LucideIcon; label: string }> = {
  sent: { Icon: CheckIcon, label: "Sent" },
  reworded: { Icon: PencilLineIcon, label: "Edited and sent" },
  other: { Icon: XIcon, label: "Different message sent" },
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
  const { id, path, title } = draftReceipt(part.output);
  return (
    <Draft
      id={id}
      path={path}
      text={typeof args.message === "string" ? args.message : ""}
      title={title || (typeof args.chatTitle === "string" ? args.chatTitle : "")}
      rules={Array.isArray(args.rules) ? args.rules : []}
      failure={part.state === "error" ? part.output?.trim() || "No draft was saved." : undefined}
      pending={live && part.state === "running"}
    />
  );
}

// The drawer and the Director transcript can both hold the same card. A ref
// prevents a double tap but not a second send after a collapse and reopen.
const dispatched = new Set<string>();

/** The draft itself: `id` in the ledger, for the chat at `path`. */
export function Draft({ id, path, text: written, title: called, rules, failure, pending = false, reported = false, inline = false, warning }: {
  id?: string;
  path?: string;
  text: string;
  title: string;
  rules: readonly unknown[];
  failure?: string;
  /** It is still being written. */
  pending?: boolean;
  /** In a job's report, which has named its chat. */
  reported?: boolean;
  inline?: boolean;
  warning?: string;
}): JSX.Element {
  const director = useDirector();
  const drafts = useDirectorDrafts();
  const memory = useDirectorMemory();
  const computer = useComputerOf(path);
  const [state, setState] = useState<"idle" | "sending" | "sent" | "dismissing">("idle");
  /** When it went from here, until the ledger says. */
  const [wentAt, setWentAt] = useState(0);
  // State is a render behind: two quick taps sent the message twice.
  const sending = useRef(false);
  const [whole, setWhole] = useState(false);

  const known = drafts.data?.drafts.find((draft) => draft.id === id);
  const original = known?.text ?? written;
  const [editing, setEditing] = useState<string | null>(null);
  const text = editing ?? original;
  const key = id && JSON.stringify([getDraftNamespace(), id, path, known?.at]);
  const title = known?.title || called || "chat";
  const fate = known?.outcome?.fate ?? "waiting";
  const dismissed = known?.dismissed === true;
  const open = !dismissed && (fate === "waiting" || fate === "other") && (!known || known.open === true);
  const failed = !!failure && !known;
  // A receipt in the transcript outlives the recent ledger. It must not
  // resurrect a dismissed draft while loading or after it ages out.
  const confirmed = id ? known?.session === path : reported;
  const ready = !!path && !!original && confirmed && open && state !== "sent" && !pending && !failed;
  const note = (stage: string) => {
    if (id && /^d\d{1,12}$/.test(id)) track("draft.action", { draft: id, via: inline ? "drawer" : "director", stage, fate, edited: editing !== null && editing !== original });
  };
  const followed = rules
    .map((rule) => memory.data?.rules.find((known) => known.id === rule && known.state === "active"))
    .filter((rule) => rule !== undefined);
  // Only for the newest that can still go: an agent takes about 300 MB, and a job's report can hold a draft for every chat.
  const next = drafts.data?.drafts.find((draft) => draft.open && (draft.outcome?.fate ?? "waiting") === "waiting");
  const place = useRef<HTMLElement | null>(null);
  useAgentReady(place, ready && known && known === next ? path : undefined);

  useEffect(() => {
    const element = place.current;
    if (!telemetryOn() || !element || !ready || !id || typeof IntersectionObserver === "undefined") return;
    let shown = false;
    const expose = () => {
      if (!shown || document.hidden || element.closest("[inert]")) return;
      if (known) exposedDraft(known, inline ? "drawer" : "director");
      note("shown");
      observer.disconnect();
      document.removeEventListener("visibilitychange", expose);
    };
    const observer = new IntersectionObserver(([entry]) => { shown = entry.isIntersecting; expose(); });
    observer.observe(element);
    document.addEventListener("visibilitychange", expose);
    return () => { observer.disconnect(); document.removeEventListener("visibilitychange", expose); };
  }, [id, ready, known?.at]);
  useEffect(() => {
    if (key && known && !open) dispatched.delete(key);
  }, [key, open]);
  const send = async () => {
    if (!director || !path || !ready || !text.trim() || sending.current || (key && dispatched.has(key))) return;
    if (key) dispatched.add(key);
    note("send");
    sending.current = true;
    haptic("light");
    setState("sending");
    try {
      await director.send(path, text);
      note("accepted");
      if (key) window.setTimeout(() => dispatched.delete(key), 60_000);
      setWentAt(Date.now());
      setState("sent");
      refreshDirectorDrafts();
    } catch (error) {
      if (key) dispatched.delete(key);
      note("refused");
      sending.current = false;
      setState("idle");
      showErrorToast(error);
    }
  };
  const dismiss = async () => {
    if (!known || !key || !ready || editing !== null || sending.current || dispatched.has(key)) return;
    dispatched.add(key);
    haptic("light");
    setState("dismissing");
    try {
      await dismissDraft(known);
    } catch (error) {
      showErrorToast(error);
    } finally {
      dispatched.delete(key);
      setState("idle");
    }
  };
  const edit = () => {
    if (!director || !path) return;
    haptic("light");
    try {
      note(editing === null ? "edit" : "cancel");
      if (inline) setEditing(editing === null ? text : null);
      else director.edit(path, text);
    } catch (error) {
      showErrorToast(error);
    }
  };

  const gone = state === "sent" || fate === "sent" || fate === "reworded";
  const over = !gone && !open && (dismissed || fate !== "waiting");
  const settled = gone || over;
  const shown = state === "sent" && fate !== "reworded" ? "sent" : fate;
  const sentAt = known?.outcome?.sentAt ?? wentAt;
  const at = gone && sentAt ? clockTime(sentAt) : "";
  // Don't offer an unsendable second copy of the message on a failed
  // lookup. A confirmed ledger entry wins over a stale tool error.
  if (failed && !gone) {
    return (
      <details data-testid="director-draft-error" className="my-1 text-note text-muted-foreground [overflow-wrap:anywhere]">
        <summary className="cursor-pointer py-2 text-danger">Draft not saved for {title}</summary>
        <p>{failure}</p>
        {text ? <p className="mt-2 select-text whitespace-pre-wrap border-l-2 border-border-strong pl-3">{text}</p> : null}
      </details>
    );
  }
  const says = dismissed && !gone ? "Draft dismissed"
    : settled && shown !== "waiting" ? SAYS[shown]
    : ready || pending ? "Draft" : "Draft unavailable";
  // In a job's report its chat is named above it.
  const named = !reported && (!settled || gone || dismissed || shown === "unused");
  const since = warning ?? (fate === "other" ? "You’ve written there since" : undefined);
  const dismissButton = ready && known && editing === null ? (
    <IconAction Icon={XIcon} label="Dismiss draft" data-testid="director-draft-dismiss"
      disabled={state !== "idle"} onClick={() => void dismiss()} />
  ) : null;
  return (
    <section
      ref={place}
      data-testid="director-draft"
      data-fate={dismissed && !gone ? "dismissed" : shown}
      aria-label={`Director’s draft for ${title}`}
      className={cn("flex min-w-0 flex-col", inline
        ? "mt-3 border-t border-hairline first:mt-0 first:border-0"
        : ["w-fit max-w-[88%] gap-1.5", reported ? "mt-2" : "my-3"])}
    >
      {inline ? (
        <header className="flex min-h-11 items-center justify-between gap-2">
          <button type="button" aria-label="Open Director" data-testid="inline-open-director"
            className="flex min-h-11 min-w-0 items-center gap-2 rounded-sm text-note font-medium text-primary-text outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => director?.open()} disabled={!director}>
            <DirectorMark className="w-5" working={director?.working} />
            {ready ? "Director draft" : says}
          </button>
          {dismissButton}
        </header>
      ) : (
        <button
          type="button"
          data-testid="director-draft-open"
          aria-label={`Open ${title}`}
          disabled={!path || !director}
          onClick={() => { haptic("light"); if (path) director?.openChat(path); }}
          className="relative flex min-w-0 max-w-full items-start gap-2 self-start rounded-sm text-left text-note text-tertiary outline-none after:absolute after:inset-x-0 after:inset-y-[calc((100%-44px)/2)] after:content-[''] active:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <DirectorMark className={cn("mt-[5px] w-[18px]", ready ? "text-primary-text" : "text-tertiary")} />
          <span role={settled ? "status" : undefined} className="min-w-0 break-words">
            {says}
            {named ? <>{gone ? " to " : " for "}<span className="text-foreground">{title}</span></> : null}
            {named && computer ? ` · ${computer}` : null}
            {at ? <span className="whitespace-nowrap tabular-nums">{` · ${at}`}</span> : null}
          </span>
        </button>
      )}
      <div
        className={cn(
          "min-w-0 transition-colors duration-[var(--dur-slow)] ease-[var(--ease-smooth)] motion-reduce:transition-none",
          // The words keep their place when the outline goes.
          settled ? "border-l-2 border-border-strong pl-3.5"
            : !inline && "min-w-[min(100%,15rem)] rounded-[calc(1.125rem*var(--radius-scale,1))] rounded-tl-[calc(0.375rem*var(--radius-scale,1))] px-4 pb-2 pt-2.5 ring-1 ring-inset ring-border-strong",
        )}
      >
        {settled ? (
          <button type="button" aria-expanded={whole} onClick={() => setWhole((is) => !is)} className="relative block max-w-full rounded-sm text-left outline-none after:absolute after:inset-x-0 after:inset-y-[calc((100%-44px)/2)] after:content-[''] focus-visible:ring-2 focus-visible:ring-ring">
            <span data-testid="director-draft-text" className={cn("block whitespace-pre-wrap break-words text-ui [overflow-wrap:anywhere]", gone ? "text-muted-foreground" : "text-tertiary", !whole && (gone ? "line-clamp-3" : "line-clamp-1"))}>{text}</span>
          </button>
        ) : editing !== null ? (
          <textarea autoFocus rows={4} aria-label={`Draft for ${title}`} data-testid="inline-draft-input" disabled={state === "sending"}
            value={editing} onChange={event => setEditing(event.target.value)}
            className="block w-full resize-y rounded-md bg-background/60 p-2 text-base leading-6 outline-none ring-1 ring-ring" />
        ) : (
          <p data-testid="director-draft-text" className={cn("select-text whitespace-pre-wrap break-words text-foreground [overflow-wrap:anywhere]", inline ? "text-ui leading-relaxed" : "text-body")}>{text}</p>
        )}
        {ready || (pending && !settled) ? (
          <footer className={cn("mt-1 flex min-w-0 flex-wrap items-center gap-x-3 text-tertiary", inline ? "min-h-11 text-meta" : "min-h-8 text-note")}>
            {since ? <p data-testid="director-draft-since" className="min-w-0 flex-1 basis-24">{since}</p> : null}
            {pending ? <Spinner size={14} label={null} className="ml-auto" /> : (
              <span className={cn("ml-auto flex min-h-11 shrink-0 items-center gap-3", !inline && "-mr-1.5")}>
                {inline ? null : dismissButton}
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
                <IconAction Icon={editing === null ? PencilLineIcon : XIcon} disabled={state !== "idle"} label={!inline ? "Edit in chat" : editing === null ? "Edit draft" : "Discard changes"} data-testid="director-draft-edit" onClick={edit} />
                <button
                  type="button"
                  data-testid="director-draft-send"
                  aria-label={`Send to ${title}`}
                  title="Send"
                  aria-busy={state === "sending"}
                  disabled={state !== "idle" || !text.trim()}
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
