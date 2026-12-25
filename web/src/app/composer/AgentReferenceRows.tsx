import { BotIcon, ChevronRightIcon, FileTextIcon, MessageSquareQuoteIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DraftReference } from "../../domain/agent-draft-projection";
import { DiffView } from "../parts/DiffPart";
import { Button } from "@/components/ui/button";
import { BottomSheet } from "../ui/Sheet";

type ReferenceVisit = {
  opener: HTMLButtonElement;
  open: boolean;
  mounted: boolean;
  relinquished: boolean;
};

/** Presentation only: the Composer owns proof that these bytes are in its draft. */
export function AgentReferenceRows({ references, onRemove, onEditFullDraft, getEditor }: {
  references: readonly DraftReference[];
  onRemove: (identity: string) => void;
  onEditFullDraft: () => void;
  getEditor: () => HTMLTextAreaElement | null;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const visitRef = useRef<ReferenceVisit | null>(null);
  const visit = visitRef.current;
  const reference = references.find((item) => item.identity === selected);
  const open = !!reference;
  const change = reference?.excerpt === "change" ? reference.selection : undefined;
  const changePath = change?.split("\n", 1)[0];
  const hasExcerpt = references.some(item => item.excerpt);
  const label = `${references.length} ${hasExcerpt ? "" : "agent "}${references.length === 1 ? "reference" : "references"}`;
  useEffect(() => {
    if (!reference) setSelected(null);
  }, [reference]);
  useLayoutEffect(() => {
    if (!visit) return;
    visit.open = open;
    visit.mounted = true;
    // A closing visit must remember a successor even if it immediately blurs.
    // Checking only document.activeElement at the end would revive this sheet.
    const onFocus = (event: FocusEvent) => {
      const next = event.target;
      const target = visit.opener.isConnected ? visit.opener : getEditor();
      if (!visit.open && next instanceof HTMLElement && next !== document.body
        && next !== target && !next.closest('[data-testid="compact-reference-sheet"]')) {
        visit.relinquished = true;
      }
    };
    const onNavigation = () => { visit.relinquished = true; };
    document.addEventListener("focusin", onFocus, true);
    window.addEventListener("popstate", onNavigation);
    window.addEventListener("hashchange", onNavigation);
    return () => {
      visit.mounted = false;
      document.removeEventListener("focusin", onFocus, true);
      window.removeEventListener("popstate", onNavigation);
      window.removeEventListener("hashchange", onNavigation);
    };
  }, [getEditor, open, visit]);
  const returnFocus = useCallback(
    () => {
      if (!visit || visitRef.current !== visit || !visit.mounted || visit.open || visit.relinquished) return false;
      const editor = getEditor();
      return editor ? (visit.opener.isConnected ? visit.opener : editor) : false;
    },
    [getEditor, visit],
  );
  const closeDetails = useCallback(() => {
    // Close intent precedes React's commit. A successor can focus and blur in
    // this same event, before the closing layout effect has a chance to run.
    if (visitRef.current) visitRef.current.open = false;
    setSelected(null);
  }, []);

  return <>
    {references.length ? <div className="px-3 pt-3">
      {references.length > 2 ? <p className="mb-1 text-meta text-muted-foreground" aria-hidden="true">
        {label}
      </p> : null}
      <div
        aria-label={label}
        className="flex max-h-24 min-w-0 flex-col gap-1 overflow-y-auto overscroll-contain"
        data-testid="compact-reference-list"
        role="group"
      >
        {references.map((item) => <div
          className="flex h-11 min-w-0 shrink-0 items-center rounded-xl bg-surface-2"
          data-testid="compact-reference-row"
          key={item.identity}
        >
          <button
            aria-label={`Details for ${item.name}`}
            className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-l-lg px-3 text-left text-ui active:bg-surface-3 focus-visible:outline-2 focus-visible:outline-ring"
            data-testid="compact-reference-details"
            onClick={(event) => {
              if (visitRef.current) visitRef.current.relinquished = true;
              visitRef.current = { opener: event.currentTarget, open: true, mounted: true, relinquished: false };
              setSelected(item.identity);
            }}
            type="button"
          >
            {item.excerpt === "file" ? <FileTextIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" /> : item.excerpt ? <MessageSquareQuoteIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" /> : <>
              <BotIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <span className="shrink-0 text-muted-foreground">About</span>
            </>}
            <span className="min-w-0 flex-1 truncate">{item.name}</span>
            <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
          </button>
          <button
            onMouseDown={event => event.preventDefault()}
            aria-label={`Remove reference to ${item.name}`}
            className="flex size-11 shrink-0 items-center justify-center rounded-r-lg text-muted-foreground active:bg-surface-3 focus-visible:outline-2 focus-visible:outline-ring"
            data-testid="compact-reference-remove"
            onClick={() => {
              if (selected === item.identity) closeDetails();
              onRemove(item.identity);
            }}
            type="button"
          ><XIcon aria-hidden="true" className="size-5" /></button>
        </div>)}
      </div>
    </div> : null}
    <BottomSheet
      open={open}
      onOpenChange={(open) => { if (!open) closeDetails(); }}
      returnFocus={returnFocus}
      testId="compact-reference-sheet"
      title={reference?.excerpt === "reply" ? "Quoted reply" : reference?.excerpt === "change" ? "Quoted change" : reference?.excerpt === "file" ? "Attached file" : "Agent reference"}
      footer={<Button
        className="w-full"
        data-testid="compact-reference-edit-full-draft"
        onClick={() => { closeDetails(); onEditFullDraft(); }}
      >Edit as text</Button>}
    >
      {!reference?.excerpt ? <p className="mb-2 break-words px-4 text-ui font-medium text-muted-foreground [overflow-wrap:anywhere]">{reference?.name}</p> : null}
      {change ? (
        <div data-testid="compact-reference-text" className="mb-4 min-w-0">
          <p className="mb-2 break-all px-4 font-mono text-code text-tertiary">{changePath}</p>
          <div className="overflow-hidden rounded-xl bg-card">
            <DiffView path={changePath} patch={change.slice(change.indexOf("\n") + 1)} wrap />
          </div>
        </div>
      ) : reference?.excerpt === "file" ? (
        <p className="mb-4 flex min-h-[52px] items-center gap-3.5 rounded-xl bg-card px-4 py-2.5 text-row [overflow-wrap:anywhere]" data-testid="compact-reference-text">
          <FileTextIcon aria-hidden className="size-[22px] shrink-0" strokeWidth={1.75} />
          <span className="min-w-0">{reference.name}</span>
        </p>
      ) : (
        <div className="mb-4 whitespace-pre-wrap break-words rounded-xl bg-card px-4 py-3.5 text-ui [overflow-wrap:anywhere]" data-testid="compact-reference-text">{reference?.selection ?? reference?.text}</div>
      )}
    </BottomSheet>
  </>;
}
