"use client";

import { ChevronDownIcon, ChevronUpIcon, MessageSquareQuoteIcon, SearchIcon, WrapTextIcon, XIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";

import { useBackLayer } from "@/app/back-layer";
import { cn } from "@/lib/utils";
import { getAppearance } from "@/platform/appearance";

import { QuoteAction } from "../chat/QuoteSelection";
import { TranscriptActionsContext } from "./TurnNotices";
import { EXTENSION_GRAMMAR, languageName, SyntaxLine, useHighlightedTokens, type SyntaxTokens } from "./SyntaxLine";
import { CopyButton } from "./CopyButton";
import { ChangeCounts, countChanges, parsePatch, type DiffLine } from "./DiffPart";
import { parseBashOutput } from "./tools/bash-output";

const CHUNK_LINES = 200;

export interface CodeReaderDiffFile {
  path: string;
  added: number;
  removed: number;
  patch: string;
  note?: string;
}

export interface CodeReaderPageProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "text" | "diff" | "code";
  /** A source fence can name a starting line within the original file. */
  startLine?: number;
  title: string;
  /** Raw text (stdout/stderr/file content) or unified diff patch. */
  text?: string;
  /** Optional command shown as `$ command` banner above text output. */
  command?: string;
  /** Multi-file diff mode (e.g. from EditSummary). */
  files?: readonly CodeReaderDiffFile[];
  added?: number;
  removed?: number;
  note?: string;
  initialWrap?: boolean;
  copyLabel?: string;
  testId?: string;
}

interface RenderRow {
  kind: "text" | "add" | "del" | "hunk" | "context" | "file-header" | "file-note";
  lineNo?: number;
  oldLine?: number;
  newLine?: number;
  file?: string;
  recordedHunk?: string;
  sign?: string;
  text: string;
  word?: [number, number];
  added?: number;
  removed?: number;
}

interface SearchHit {
  rowIndex: number;
  start: number;
  end: number;
}

function buildRows(
  mode: CodeReaderPageProps["mode"],
  text: string,
  command?: string,
  files?: readonly CodeReaderDiffFile[],
  startLine = 1,
): RenderRow[] {
  if (mode === "diff") {
    const out: RenderRow[] = [];
    const appendDiffLines = (parsed: readonly DiffLine[], file?: CodeReaderDiffFile) => {
      // The displayed rows lose the original signs and context prefixes.
      // Quote the recorded hunk instead: rebuilding one from the view inserts
      // spaces before no-newline markers and can pick up the next Git header.
      const hunks = file?.patch.replace(/\n$/, "").split(/\n(?=@@|diff --git )/).filter(part => part.startsWith("@@"));
      let nextHunk = 0;
      for (const line of parsed) {
        const hunk = line.kind === "hunk" ? hunks?.[nextHunk++] : undefined;
        const lineNo = line.kind === "del"
          ? line.anchor?.oldLine
          : line.kind === "add" || line.kind === "context"
            ? (line.anchor?.newLine ?? line.anchor?.oldLine)
            : undefined;
        out.push({
          kind: line.kind,
          lineNo,
          oldLine: line.anchor?.oldLine,
          newLine: line.anchor?.newLine,
          file: file?.path,
          recordedHunk: hunk?.split("\n", 1)[0] === line.text ? hunk : undefined,
          sign: line.kind === "add" ? "+" : line.kind === "del" ? "−" : "",
          text: line.text,
          word: line.word,
        });
      }
    };

    if (files && files.length > 0) {
      for (const file of files) {
        out.push({
          kind: "file-header",
          text: file.path,
          added: file.added,
          removed: file.removed,
        });
        if (file.patch.trim()) {
          appendDiffLines(parsePatch(file.patch), file);
        } else {
          out.push({ kind: "file-note", text: "No diff was recorded for this change." });
        }
        if (file.note) {
          out.push({ kind: "file-note", text: file.note });
        }
      }
      return out;
    }

    appendDiffLines(parsePatch(text));
    return out;
  }

  // Source text is literal. Terminal escapes and carriage returns do not edit a code sample.
  const rawLines = (mode === "code" ? text : parseBashOutput(text).text).split("\n");
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const out: RenderRow[] = [];
  if (command) {
    out.push({ kind: "hunk", text: `$ ${command}` });
  }
  for (let i = 0; i < rawLines.length; i++) {
    out.push({
      kind: "text",
      lineNo: i + startLine,
      text: rawLines[i]!,
    });
  }
  return out;
}

function findMatches(rows: readonly RenderRow[], query: string): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const hits: SearchHit[] = [];
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]!;
    if (row.kind === "file-header" || row.kind === "file-note") continue;
    const hay = row.text.toLowerCase();
    let pos = 0;
    while (pos < hay.length) {
      const idx = hay.indexOf(needle, pos);
      if (idx < 0) break;
      hits.push({ rowIndex, start: idx, end: idx + needle.length });
      pos = idx + needle.length;
    }
  }
  return hits;
}

function HighlightedText({
  text,
  word,
  wordKind,
  tokens,
  rowHits,
  activeHitIndex,
}: {
  text: string;
  word?: [number, number];
  wordKind?: "add" | "del";
  tokens?: SyntaxTokens;
  rowHits?: ReadonlyArray<{ start: number; end: number; hitIndex: number }>;
  activeHitIndex: number;
}) {
  if (rowHits && rowHits.length > 0) {
    const parts: React.ReactNode[] = [];
    let cursor = 0;
    for (const hit of rowHits) {
      if (hit.start > cursor) parts.push(text.slice(cursor, hit.start));
      const isCurrent = hit.hitIndex === activeHitIndex;
      parts.push(
        <mark
          key={`${hit.hitIndex}:${hit.start}`}
          data-find-hit={hit.hitIndex}
          data-current-match={isCurrent ? "true" : undefined}
          className={cn(
            "rounded-[2px] px-0",
            isCurrent
              ? "bg-primary text-primary-foreground"
              : "bg-surface-3 text-foreground shadow-[inset_0_-2px_var(--primary-text)]",
          )}
        >
          {text.slice(hit.start, hit.end)}
        </mark>,
      );
      cursor = hit.end;
    }
    if (cursor < text.length) parts.push(text.slice(cursor));
    return <>{parts}</>;
  }
  if (tokens && tokens.map(token => token.content).join("") === text) {
    return <SyntaxLine tokens={tokens} change={word} tint={wordKind === "add" ? "bg-success/35" : "bg-danger/30"} />;
  }
  if (word && wordKind) {
    const [start, end] = word;
    return (
      <>
        {text.slice(0, start)}
        <span className={cn("rounded-sm", wordKind === "add" ? "bg-success/35" : "bg-danger/30")}>
          {text.slice(start, end)}
        </span>
        {text.slice(end)}
      </>
    );
  }
  return <>{text || "\u00A0"}</>;
}

const readerButton = "press-bounce flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-surface-2 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-35";

// Keep the scroll position and active change out of the tree that renders
// thousands of lines. Only explicit navigation scrolls the reader.
function ChangeNavigator({ body, rows, indices }: {
  body: RefObject<HTMLDivElement | null>;
  rows: readonly RenderRow[];
  indices: readonly number[];
}) {
  const [current, setCurrent] = useState(0);
  const active = Math.min(current, indices.length - 1);
  const path = rows[indices[active]!]!.file;
  const manual = useRef(false);
  useLayoutEffect(() => {
    const root = body.current;
    if (!root) return;
    const headings = root.querySelectorAll<HTMLElement>("[data-change-index]");
    // A jump near the end can clamp to the same scrollTop as the one before
    // it. Keep the chosen change until the reader starts scrolling again.
    const resume = () => { manual.current = false; };
    const update = () => {
      if (manual.current) return;
      if (root.scrollTop <= 0) { setCurrent(0); return; }
      const threshold = root.getBoundingClientRect().top + Math.min(100, root.clientHeight / 3);
      let lo = 0, hi = headings.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (headings[mid]!.getBoundingClientRect().top <= threshold) lo = mid + 1;
        else hi = mid;
      }
      setCurrent(Math.max(0, lo - 1));
    };
    resume();
    update();
    root.addEventListener("scroll", update, { passive: true });
    const events = ["touchstart", "wheel", "pointerdown", "keydown"];
    for (const event of events) root.addEventListener(event, resume, { passive: true });
    return () => {
      root.removeEventListener("scroll", update);
      for (const event of events) root.removeEventListener(event, resume);
    };
  }, [body, indices]);
  const step = (delta: number) => {
    const next = (active + delta + indices.length) % indices.length;
    const root = body.current;
    const heading = root?.querySelector<HTMLElement>(`[data-change-index="${indices[next]}"]`);
    if (!heading || !root) return;
    manual.current = true;
    root.scrollLeft = 0;
    heading.scrollIntoView?.({ block: "start", inline: "nearest" });
    setCurrent(next);
  };
  useLayoutEffect(() => {
    const heading = body.current?.querySelector<HTMLElement>(`[data-change-index="${indices[active]}"]`);
    heading?.setAttribute("aria-current", "step");
    return () => heading?.removeAttribute("aria-current");
  }, [active, body, indices]);
  return (
    <div className="flex items-center gap-1 border-t border-hairline bg-background pl-4 pr-2 pt-1 pb-[max(.25rem,env(safe-area-inset-bottom))]" data-testid="change-nav">
      <div className="flex min-w-0 flex-1 flex-col" role="status">
        {path ? <span className="truncate text-ui font-medium" title={path}>{path}</span> : null}
        <span className="text-meta tabular-nums text-muted-foreground">Change {active + 1} of {indices.length}</span>
      </div>
      <button type="button" aria-label="Previous change" className={readerButton} onClick={() => step(-1)}><ChevronUpIcon aria-hidden className="size-5" /></button>
      <button type="button" aria-label="Next change" className={readerButton} onClick={() => step(1)}><ChevronDownIcon aria-hidden className="size-5" /></button>
    </div>
  );
}

export function CodeReaderPage({
  open,
  onOpenChange,
  mode,
  title,
  text = "",
  startLine,
  command,
  files,
  added,
  removed,
  note,
  initialWrap,
  copyLabel,
  testId = "code-reader-page",
}: CodeReaderPageProps) {
  const [wrap, setWrap] = useState(() => initialWrap ?? getAppearance().wrapCode);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const quote = useContext(TranscriptActionsContext)?.quote;
  const closeFind = useCallback(() => {
    setQuery("");
    setActiveMatch(0);
    setFindOpen(false);
    bodyRef.current?.focus({ preventScroll: true });
  }, []);
  useBackLayer(open, { onBack: findOpen ? closeFind : close });
  useLayoutEffect(() => {
    if (!open) return;
    const previous = document.activeElement;
    const body = bodyRef.current;
    body?.focus({ preventScroll: true });
    return () => {
      // Preparing a follow-up already moved focus into the composer.
      if (previous instanceof HTMLElement && previous.isConnected && body?.closest('[role="dialog"]')?.contains(document.activeElement)) {
        previous.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
        return;
      }
      if (event.key === "Tab") {
        const dialog = bodyRef.current?.closest('[role="dialog"]');
        const targets = dialog?.querySelectorAll<HTMLElement>('button:not(:disabled), input, [tabindex="0"]');
        if (!targets?.length) return;
        const first = targets[0]!;
        const last = targets[targets.length - 1]!;
        if (document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (findOpen) {
          closeFind();
        } else {
          close();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, findOpen, close, closeFind]);

  const rows = useMemo(() => buildRows(mode, text, command, files, startLine), [mode, text, command, files, startLine]);

  const changes = useMemo(() => mode === "diff" ? rows.flatMap((row, i) => row.kind === "hunk" ? [i] : []) : [], [mode, rows]);
  const syntax = useMemo(() => {
    if (rows.length > 500 || rows.some(row => row.text.length > 2048)) return null;
    if (mode === "code") {
      const tag = title.toLowerCase();
      const language = EXTENSION_GRAMMAR.get(tag) ?? Array.from(EXTENSION_GRAMMAR.values()).find(name => name === tag);
      return language ? { language, code: text } : null;
    }
    if (!files?.length) return null;
    const grammars = new Set(files.map(file => EXTENSION_GRAMMAR.get(file.path.split(".").at(-1)?.toLowerCase() ?? "")));
    const [language] = grammars;
    if (!language || grammars.size !== 1) return null;
    return { language, code: rows.map(row => row.lineNo ? row.text : "").join("\n") };
  }, [files, mode, rows, text, title]);
  const tokens = useHighlightedTokens(syntax?.code ?? "", syntax?.language ?? null);
  const gutterDigits = useMemo(() => {
    let max = 0;
    for (const row of rows) max = Math.max(max, row.oldLine ?? 0, row.newLine ?? 0);
    return Math.max(2, String(max).length);
  }, [rows]);
  const diffTotals = useMemo(() => {
    if (mode !== "diff") return null;
    if (added !== undefined && removed !== undefined) return { added, removed };
    if (files && files.length > 0) {
      return files.reduce(
        (acc, file) => ({ added: acc.added + file.added, removed: acc.removed + file.removed }),
        { added: 0, removed: 0 },
      );
    }
    return countChanges(parsePatch(text));
  }, [mode, added, removed, files, text]);

  const copyPayload = useMemo(() => {
    if (files && files.length > 0) {
      return files.map((file) => file.patch).filter(Boolean).join("\n");
    }
    return text || command || "";
  }, [files, text, command]);

  const hits = useMemo(() => (findOpen ? findMatches(rows, query) : []), [findOpen, rows, query]);
  const clampedActive = hits.length > 0 ? ((activeMatch % hits.length) + hits.length) % hits.length : 0;

  const hitsByRow = useMemo(() => {
    const map = new Map<number, Array<{ start: number; end: number; hitIndex: number }>>();
    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i]!;
      let list = map.get(hit.rowIndex);
      if (!list) {
        list = [];
        map.set(hit.rowIndex, list);
      }
      list.push({ start: hit.start, end: hit.end, hitIndex: i });
    }
    return map;
  }, [hits]);

  useEffect(() => {
    if (!open || !findOpen || hits.length === 0) return;
    const container = bodyRef.current;
    if (!container) return;
    const current = container.querySelector<HTMLElement>('[data-current-match="true"]');
    if (current && typeof current.scrollIntoView === "function") {
      current.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }, [open, findOpen, clampedActive, hits]);

  const stepMatch = (delta: number) => {
    if (hits.length === 0) return;
    setActiveMatch((prev) => ((prev + delta) % hits.length + hits.length) % hits.length);
  };

  if (!open || typeof document === "undefined") return null;

  const lineCount = rows.filter((row) => row.kind !== "file-header" && row.kind !== "file-note").length;
  const chunks: Array<{ start: number; rows: RenderRow[] }> = [];
  for (let i = 0; i < rows.length; i += CHUNK_LINES) {
    chunks.push({ start: i, rows: rows.slice(i, i + CHUNK_LINES) });
  }
  const activeRowIndex = hits[clampedActive]?.rowIndex ?? -1;
  const displayTitle = mode === "code" ? languageName(title.toLowerCase()) ?? title : title;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={displayTitle}
      data-testid={testId}
      data-swipe-ignore=""
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      className="sf-page fixed inset-0 z-sheet flex flex-col bg-background text-foreground"
    >
      <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-hairline bg-background pb-1.5 pl-4 pr-2 pt-[max(0.375rem,env(safe-area-inset-top))]">
        <div className="flex min-w-0 flex-1 flex-col">
          <span
            data-testid="code-reader-title"
            className="truncate text-[15px] font-medium leading-5 text-foreground"
            title={title}
          >
            {displayTitle}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
            {diffTotals ? (
              <ChangeCounts added={diffTotals.added} removed={diffTotals.removed} />
            ) : null}
            {!diffTotals ? <span>{lineCount.toLocaleString()} {lineCount === 1 ? "line" : "lines"}</span> : null}
            {note ? <span className="truncate">· {note}</span> : null}
          </span>
        </div>

        <div className="flex shrink-0 items-center">
          <button
            type="button"
            aria-label="Find in text"
            aria-pressed={findOpen}
            data-testid="code-reader-find-toggle"
            onClick={() => {
              if (findOpen) closeFind();
              else {
                setFindOpen(true);
                requestAnimationFrame(() => findInputRef.current?.focus());
              }
            }}
            className={cn(readerButton, findOpen && "text-primary-text")}
          >
            <SearchIcon aria-hidden className="size-5" />
          </button>
          {copyPayload ? (
            <CopyButton
              text={copyPayload}
              label={copyLabel ?? (mode === "diff" ? "Copy diff" : "Copy output")}
              className="mx-0.5 text-muted-foreground"
            />
          ) : null}
          <button
            type="button"
            aria-pressed={wrap}
            aria-label="Wrap lines"
            data-testid="code-reader-wrap"
            onClick={() => setWrap((prev) => !prev)}
            className={cn(readerButton, wrap && "bg-surface-2 text-primary-text")}
          >
            <WrapTextIcon aria-hidden className="size-5" />
          </button>
          <button type="button" aria-label="Close reader" data-testid="code-reader-done" onClick={close} className={readerButton}>
            <XIcon aria-hidden className="size-5" />
          </button>
        </div>
      </header>

      <div
        ref={bodyRef}
        role="region"
        aria-label={mode === "diff" ? "Code diff" : mode === "code" ? "Source code" : "Output"}
        tabIndex={0}
        className={cn(
          "min-h-0 flex-1 overflow-auto overscroll-contain font-mono text-[13px] leading-5 tabular-nums outline-none",
          findOpen || mode === "code" ? "pb-28" : "pb-[max(1rem,env(safe-area-inset-bottom))]",
          mode === "diff" ? "scroll-pl-24" : "scroll-pl-14",
          !wrap && "[overscroll-behavior-x:contain]",
        )}
      >
        <div className={cn(wrap ? "w-full min-w-0" : "min-w-max")}>
          {chunks.map((chunk) => {
            const containsActive = activeRowIndex >= chunk.start && activeRowIndex < chunk.start + chunk.rows.length;
            return (
              <div
                key={chunk.start}
                style={
                  chunks.length > 1 && !containsActive
                    ? { contentVisibility: "auto", containIntrinsicSize: `auto ${chunk.rows.length * 20}px` }
                    : undefined
                }
              >
                {chunk.rows.map((row, offset) => {
                  const rowIndex = chunk.start + offset;
                  if (row.kind === "file-header") {
                    return (
                      <div
                        key={rowIndex}
                        className="sticky left-0 top-0 z-[2] flex min-h-10 w-screen items-center gap-2 border-b border-hairline bg-surface-1 px-4 py-2 font-sans text-meta"
                      >
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={row.text}>{row.text}</span>
                        {row.added !== undefined && row.removed !== undefined ? (
                          <ChangeCounts added={row.added} removed={row.removed} />
                        ) : null}
                      </div>
                    );
                  }
                  if (row.kind === "file-note") {
                    return (
                      <div key={rowIndex} className="px-4 py-2 font-sans text-meta text-muted-foreground">
                        {row.text}
                      </div>
                    );
                  }

                  const isDiff = row.kind === "add" || row.kind === "del" || row.kind === "hunk" || row.kind === "context";
                  const rowHits = hitsByRow.get(rowIndex);

                  if (mode === "diff" && row.kind === "hunk") {
                    return (
                      <div
                        key={rowIndex}
                        data-change-index={rowIndex}
                        data-testid="diff-line"
                        data-kind="hunk"
                        className="group/change sticky left-0 flex min-h-9 w-screen scroll-mt-12 items-center gap-2 bg-surface-1/60 pl-4 pr-2 text-xs text-muted-foreground aria-[current=step]:bg-primary/10 aria-[current=step]:text-primary-text"
                      >
                        <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
                          <HighlightedText text={row.text} rowHits={rowHits} activeHitIndex={clampedActive} />
                        </span>
                        {row.file && row.recordedHunk && quote ? (
                          <button
                            type="button"
                            data-testid="quote-change"
                            className="press-bounce flex h-11 w-28 shrink-0 select-none items-center justify-end gap-1.5 whitespace-nowrap rounded-full px-3 font-sans text-meta font-medium text-muted-foreground outline-none group-aria-[current=step]/change:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label={`Ask omp about this change in ${row.file}`}
                            onClick={() => {
                              if (quote(`${row.file}\n${row.recordedHunk}`, "change")) close();
                            }}
                          >
                            {changes.length === 1 ? "Ask omp" : <span className="hidden group-aria-[current=step]/change:inline">Ask omp</span>}
                            <MessageSquareQuoteIcon className="size-4" aria-hidden />
                          </button>
                        ) : null}
                      </div>
                    );
                  }
                  return (
                    <div
                      key={rowIndex}
                      data-testid={isDiff ? "diff-line" : "reader-line"}
                      data-kind={isDiff ? row.kind : undefined}
                      className={cn(
                        "flex min-h-5",
                        wrap ? "min-w-0 whitespace-pre-wrap" : "whitespace-pre",
                        row.kind === "add" && "bg-success/12",
                        row.kind === "del" && "bg-danger/12",
                        row.kind === "hunk" && "bg-surface-1/80 text-tertiary",
                      )}
                    >
                      <span
                        aria-hidden
                        data-line={mode === "diff" ? undefined : row.lineNo}
                        style={mode === "diff" ? { gridTemplateColumns: `repeat(2, ${gutterDigits}ch)` } : undefined}
                        className={cn(
                          "sticky left-0 z-[1] shrink-0 select-none bg-surface-1 text-right text-xs leading-5 text-muted-foreground",
                          mode === "diff" ? "grid gap-2 px-2" : "mr-2 min-w-11 px-2 before:content-[attr(data-line)]",
                          row.kind === "add" && "shadow-[inset_2px_0_0_var(--success)]",
                          row.kind === "del" && "shadow-[inset_2px_0_0_var(--danger)]",
                        )}
                      >
                        {mode === "diff" ? <><span>{row.oldLine}</span><span>{row.newLine}</span></> : null}
                      </span>
                      {mode === "diff" ? (
                        <span
                          aria-hidden
                          className={cn(
                            "w-3.5 shrink-0 select-none text-center",
                            row.kind === "add" ? "text-success" : row.kind === "del" ? "text-danger" : "text-tertiary",
                          )}
                        >
                          {row.sign ?? ""}
                        </span>
                      ) : null}
                      <span className={cn("flex-1 pr-4", wrap && "min-w-0 [overflow-wrap:anywhere]")}>
                        {row.kind === "add" || row.kind === "del" ? (
                          <span className="sr-only">{row.kind === "add" ? "Added: " : "Removed: "}</span>
                        ) : null}
                        <HighlightedText
                          text={row.text}
                          word={row.word}
                          tokens={tokens?.[rowIndex]}
                          wordKind={row.kind === "add" || row.kind === "del" ? row.kind : undefined}
                          rowHits={rowHits}
                          activeHitIndex={clampedActive}
                        />
                      </span>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      {!findOpen && mode === "code" ? <QuoteAction root={bodyRef} source="code" onQuoted={close} /> : null}
      {!findOpen && changes.length > 1 ? <ChangeNavigator body={bodyRef} rows={rows} indices={changes} /> : null}
      {findOpen ? (
        <div
          data-testid="code-reader-find-bar"
          className="fixed inset-x-2 bottom-[max(10px,env(safe-area-inset-bottom))] z-10 mx-auto flex h-12 max-w-xl items-center rounded-full bg-surface-2 pl-4 pr-1 shadow-[var(--shadow-card)] ring-1 ring-hairline"
        >
          <SearchIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
          <input
            ref={findInputRef}
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveMatch(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                stepMatch(event.shiftKey ? -1 : 1);
              }
            }}
            placeholder="Find…"
            aria-label="Find in text"
            data-testid="code-reader-find-input"
            className="min-w-0 flex-1 bg-transparent px-2 text-[16px] text-foreground placeholder:text-tertiary outline-none"
          />
          <span
            data-testid="code-reader-find-count"
            className="shrink-0 font-mono text-[12px] tabular-nums text-muted-foreground"
          >
            {query.trim() ? (hits.length > 0 ? `${clampedActive + 1}/${hits.length}` : "0/0") : ""}
          </span>
          <button
            type="button"
            aria-label="Previous match"
            data-testid="code-reader-find-prev"
            disabled={hits.length === 0}
            onClick={() => stepMatch(-1)}
            className={readerButton}
          >
            <ChevronUpIcon aria-hidden className="size-4" />
          </button>
          <button
            type="button"
            aria-label="Next match"
            data-testid="code-reader-find-next"
            disabled={hits.length === 0}
            onClick={() => stepMatch(1)}
            className={readerButton}
          >
            <ChevronDownIcon aria-hidden className="size-4" />
          </button>
          <button
            type="button"
            aria-label="Close find"
            data-testid="code-reader-find-close"
            onClick={closeFind}
            className={readerButton}
          >
            <XIcon aria-hidden className="size-4" />
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
