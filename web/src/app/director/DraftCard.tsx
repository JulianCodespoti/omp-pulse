import { ArrowUpIcon, CheckIcon, PencilLineIcon } from "lucide-react";
import { useRef, useState, type JSX } from "react";

import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { getDraftNamespace, recoverDraft } from "../composer/use-draft";
import { showErrorToast, showToast } from "../Notices";
import { openWorkspace } from "../nav/panels";
import { useDirector } from "./DirectorScope";
import { dotButtonStyle } from "./director-state";
import type { UiToolPart } from "./DotActionCard";
import { TextAction } from "./TextAction";
import { refreshDirectorDrafts, useDirectorDrafts, useDirectorMemory, type DraftFate } from "./knowledge";

/** What came of a draft, in the past tense, once it is no longer waiting. */
export const FATE_LABEL: Record<Exclude<DraftFate, "waiting">, string> = {
  sent: "Sent as written",
  reworded: "Sent with changes",
  other: "You sent something else",
  redrafted: "Replaced",
  unused: "Not sent",
};

/**
 * A message Director wrote for a chat. It is the reader's own message, not sent
 * yet, and drawn as one: the outline of their bubble, which fills in when it
 * goes. A correction needs no button: it is the next thing said to Director.
 */
export function DraftCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const director = useDirector();
  const drafts = useDirectorDrafts();
  const memory = useDirectorMemory();
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  // State is a render behind: two quick taps sent the message twice.
  const sending = useRef(false);
  const [whole, setWhole] = useState(false);

  const args = (part.args ?? {}) as { message?: unknown; chatTitle?: unknown; rules?: unknown };
  const id = /as draft (d\d+) for/.exec(part.output ?? "")?.[1];
  const path = /^path: (\S.*\.jsonl)$/m.exec(part.output ?? "")?.[1];
  const known = drafts.data?.drafts.find((draft) => draft.id === id);
  const text = known?.text ?? (typeof args.message === "string" ? args.message : "");
  const title = known?.title || (typeof args.chatTitle === "string" ? args.chatTitle : "") || "chat";
  const fate = known?.outcome?.fate ?? "waiting";
  const failed = part.state === "error";
  const ready = Boolean(path) && fate === "waiting" && state !== "sent" && !failed;
  const followed = (Array.isArray(args.rules) ? args.rules : [])
    .map((rule) => memory.data?.rules.find((known) => known.id === rule && known.state === "active"))
    .filter((rule) => rule !== undefined);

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
  if (!failed && !gone && fate !== "waiting") {
    return (
      <section data-testid="director-draft" data-fate={fate} aria-label={`Draft for ${title}`} className="my-1 flex min-w-0 justify-end">
        <button
          type="button"
          aria-expanded={whole}
          onClick={() => setWhole((is) => !is)}
          className={cn(
            "flex min-h-8 min-w-0 max-w-[85%] items-baseline gap-1.5 rounded-sm text-left text-[13px] leading-5 text-tertiary outline-none focus-visible:ring-2 focus-visible:ring-ring",
            whole && "flex-col gap-0.5",
          )}
        >
          <span className="shrink-0">{FATE_LABEL[fate]}</span>
          <span data-testid="director-draft-text" className={cn("min-w-0 max-w-full opacity-70", whole ? "whitespace-pre-wrap break-words [overflow-wrap:anywhere]" : "truncate")}>{text}</span>
        </button>
      </section>
    );
  }
  return (
    <section
      data-testid="director-draft"
      data-fate={state === "sent" ? "sent" : fate}
      aria-label={`Draft for ${title}`}
      className="my-3 ml-auto flex w-fit min-w-[min(100%,17rem)] max-w-[85%] flex-col gap-1.5"
    >
      <p
        data-testid="director-draft-text"
        className={cn(
          "ml-auto min-w-0 max-w-full select-text whitespace-pre-wrap break-words rounded-[calc(1.25rem*var(--radius-scale,1))] rounded-br-md px-4 py-2.5 text-body text-foreground ring-1 ring-inset [overflow-wrap:anywhere]",
          "transition-[background-color,box-shadow] duration-[var(--dur-slow)] ease-[var(--ease-smooth)] motion-reduce:transition-none",
          gone ? "ring-transparent" : failed ? "ring-danger/40" : "ring-border-strong",
        )}
        style={gone ? { backgroundColor: "var(--dot-user-bubble, var(--user-bubble))" } : undefined}
      >
        {text}
      </p>
      <footer className="flex min-h-8 min-w-0 items-center gap-5 pl-4 text-[13px]">
        {failed ? (
          <p role="status" className="min-w-0 flex-1 text-danger">This draft could not be shown.</p>
        ) : (
          <TextAction data-testid="director-draft-open" aria-label={`Open ${title}`} disabled={!path || !director} className="min-w-0 shrink font-normal disabled:opacity-100" onClick={() => { haptic("light"); if (path) director?.openChat(path); }}>
            <span className="truncate">{live && !part.output ? `Writing for ${title}` : title}</span>
          </TextAction>
        )}
        {followed.length > 0 && !gone ? (
          <TextAction data-testid="director-draft-rules" className="-ml-2 font-normal text-tertiary" onClick={() => openWorkspace("rules")}>
            {followed.length} {followed.length === 1 ? "rule" : "rules"}
          </TextAction>
        ) : null}
        {gone ? (
          <p role="status" className="ml-auto flex shrink-0 items-center gap-1 text-tertiary">
            <CheckIcon aria-hidden className="size-3.5" />
            {FATE_LABEL[fate === "reworded" ? "reworded" : "sent"]}
          </p>
        ) : ready ? (
          <span className="ml-auto flex shrink-0 items-center gap-3">
            <button
              type="button"
              data-testid="director-draft-edit"
              aria-label="Edit in chat"
              onClick={edit}
              className="relative flex size-8 items-center justify-center rounded-full text-muted-foreground outline-none after:absolute after:-inset-1.5 after:content-[''] active:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <PencilLineIcon aria-hidden className="size-4" strokeWidth={1.75} />
            </button>
            <button
              type="button"
              data-testid="director-draft-send"
              aria-label={`Send to ${title}`}
              aria-busy={state === "sending"}
              disabled={state !== "idle"}
              onClick={() => void send()}
              className="pressable relative flex size-8 items-center justify-center rounded-full outline-none after:absolute after:-inset-1.5 after:content-[''] focus-visible:ring-2 focus-visible:ring-ring"
              style={dotButtonStyle(director?.accent)}
            >
              {state === "sending" ? <Spinner size={14} label={null} /> : <ArrowUpIcon aria-hidden className="size-4" strokeWidth={2.25} />}
            </button>
          </span>
        ) : null}
      </footer>
    </section>
  );
}
