import { ArrowUpRightIcon, CheckIcon, PencilLineIcon, SendIcon } from "lucide-react";
import { useRef, useState, type JSX } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { haptic } from "@/platform/haptic";
import { getDraftNamespace, recoverDraft } from "../composer/use-draft";
import { showErrorToast, showToast } from "../Notices";
import { openWorkspace } from "../nav/panels";
import { useDirector } from "./DirectorScope";
import { dotButtonStyle } from "./director-state";
import type { UiToolPart } from "./DotActionCard";
import { refreshDirectorDrafts, useDirectorDrafts, useDirectorMemory, type DraftFate } from "./knowledge";

/** What came of a draft, in the past tense, once it is no longer waiting. */
export const FATE_LABEL: Record<Exclude<DraftFate, "waiting">, string> = {
  sent: "Sent as written",
  reworded: "Sent with changes",
  other: "You sent something else",
  redrafted: "Replaced by a newer draft",
  unused: "Not sent",
};

/**
 * A message Director wrote for a chat, whole, with the two things to do with
 * it. A correction needs no button: it is the next thing said to Director.
 */
export function DraftCard({ part, live }: { part: UiToolPart; live: boolean }): JSX.Element {
  const director = useDirector();
  const drafts = useDirectorDrafts();
  const memory = useDirectorMemory();
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  // State is a render behind: two quick taps sent the message twice.
  const sending = useRef(false);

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

  const status = failed ? "This draft could not be shown." : state === "sent" ? FATE_LABEL.sent : fate === "waiting" ? null : FATE_LABEL[fate];
  const old = status !== null && !failed;
  return (
    <section
      data-testid="director-draft"
      data-fate={state === "sent" ? "sent" : fate}
      aria-label={`Draft for ${title}`}
      className={cn("my-2 flex min-w-0 flex-col overflow-hidden rounded-xl bg-surface-1 ring-1 ring-inset", failed ? "ring-danger/40" : "ring-border-subtle")}
    >
      <header className="flex min-h-11 items-center gap-2 pl-3.5 pr-1.5">
        <span className="min-w-0 flex-1 truncate text-meta font-medium text-muted-foreground">
          {live && !part.output ? "Writing for" : "For"} <span className="text-foreground">{title}</span>
        </span>
        {path && director ? (
          <button
            type="button"
            data-testid="director-draft-open"
            aria-label={`Open ${title}`}
            onClick={() => { haptic("light"); director.openChat(path); }}
            className="pressable flex size-11 items-center justify-center rounded-full text-muted-foreground active:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ArrowUpRightIcon aria-hidden className="size-4" />
          </button>
        ) : null}
      </header>
      <p
        data-testid="director-draft-text"
        className={cn(
          "select-text whitespace-pre-wrap break-words px-3.5 pb-3 text-body leading-relaxed text-foreground [overflow-wrap:anywhere]",
          old && "line-clamp-3 text-muted-foreground",
        )}
      >
        {text}
      </p>
      {followed.length > 0 && !old ? (
        <button
          type="button"
          data-testid="director-draft-rules"
          onClick={() => openWorkspace("rules")}
          className="pressable border-t border-hairline px-3.5 py-2.5 text-left text-meta text-muted-foreground active:bg-surface-2"
        >
          <span className="line-clamp-2">Following: {followed.map((rule) => rule.text).join(" · ")}</span>
        </button>
      ) : null}
      {status ? (
        <p role="status" className={cn("flex items-center gap-1.5 border-t border-hairline px-3.5 py-2.5 text-meta", failed ? "text-danger" : "text-muted-foreground")}>
          {state === "sent" || fate === "sent" ? <CheckIcon aria-hidden className="size-3.5" strokeWidth={2.2} /> : null}
          {status}
        </p>
      ) : null}
      {ready ? (
        <footer className="flex items-center gap-2 px-3 pb-3">
          <Button
            data-testid="director-draft-send"
            disabled={state !== "idle"}
            onClick={() => void send()}
            className="flex-1"
            style={dotButtonStyle(director?.accent)}
          >
            {state === "sending" ? <Spinner size={16} label={null} /> : <SendIcon aria-hidden className="size-4" />}
            Send
          </Button>
          <Button variant="secondary" data-testid="director-draft-edit" onClick={edit} className="flex-1">
            <PencilLineIcon aria-hidden className="size-4" />
            Edit in chat
          </Button>
        </footer>
      ) : null}
    </section>
  );
}
