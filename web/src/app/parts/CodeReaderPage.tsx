"use client";

import { ChevronDownIcon, ChevronUpIcon, SearchIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useBackLayer } from "@/app/back-layer";
import { cn } from "@/lib/utils";
import { getAppearance } from "@/platform/appearance";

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
  mode: "text" | "diff";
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
  mode: "text" | "diff",
  text: string,
  command?: string,
  files?: readonly CodeReaderDiffFile[],
): RenderRow[] {
  if (mode === "diff") {
    const out: RenderRow[] = [];
    const appendDiffLines = (parsed: readonly DiffLine[]) => {
      for (const line of parsed) {
        const lineNo = line.kind === "del"
          ? line.anchor?.oldLine
          : line.kind === "add" || line.kind === "context"
            ? (line.anchor?.newLine ?? line.anchor?.oldLine)
            : undefined;
        out.push({
          kind: line.kind,
          lineNo,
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
          appendDiffLines(parsePatch(file.patch));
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

  const parsed = parseBashOutput(text);
  const rawLines = parsed.text.split("\n");
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") rawLines.pop();
  const out: RenderRow[] = [];
  if (command) {
    out.push({ kind: "hunk", text: `$ ${command}` });
  }
  for (let i = 0; i < rawLines.length; i++) {
    out.push({
      kind: "text",
      lineNo: i + 1,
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
  rowHits,
  activeHitIndex,
}: {
  text: string;
  word?: [number, number];
  wordKind?: "add" | "del";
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
              : "bg-warning/35 text-foreground",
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

/**
 * Verbatim Tern Mobile `.sf-page` full-screen code & diff reader:
 * - 56px header with truncated title, `+N −M` / line count subtitle, Find toggle,
 *   Copy button, rounded-full `Wrap` pill toggle, and `Done` pill button.
 * - Full-height edge-to-edge scrolling body with 44px line-number gutter, 2px
 *   inset green/red gutter bars on diff rows, and chunked `content-visibility`.
 * - Floating translucent bottom Find bar (`16px` input, tabular match counter,
 *   prev/next navigation, and smooth jump-to-match).
 */
export function CodeReaderPage({
  open,
  onOpenChange,
  mode,
  title,
  text = "",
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
  useBackLayer(open, { onBack: close });

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        if (findOpen) {
          setFindOpen(false);
          setQuery("");
        } else {
          close();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, findOpen, close]);

  const rows = useMemo(() => buildRows(mode, text, command, files), [mode, text, command, files]);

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
  }, [open, findOpen, clampedActive, hits.length]);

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

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={testId}
      className="sf-page fixed inset-0 z-50 flex flex-col bg-background text-foreground"
    >
      <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-hairline bg-background/95 pb-1.5 pl-4 pr-3 pt-[max(0.375rem,env(safe-area-inset-top))] backdrop-blur-md">
        <div className="flex min-w-0 flex-1 flex-col">
          <span
            data-testid="code-reader-title"
            className="truncate text-[15px] font-medium leading-5 text-foreground"
            title={title}
          >
            {title}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 truncate text-[12px] leading-4 text-muted-foreground tabular-nums">
            {diffTotals ? (
              <ChangeCounts added={diffTotals.added} removed={diffTotals.removed} />
            ) : null}
            <span>
              {lineCount.toLocaleString()} {lineCount === 1 ? "line" : "lines"}
            </span>
            {note ? <span className="truncate">· {note}</span> : null}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-label="Find in text"
            aria-pressed={findOpen}
            data-testid="code-reader-find-toggle"
            onClick={() => {
              setFindOpen((prev) => {
                const next = !prev;
                if (next) {
                  requestAnimationFrame(() => findInputRef.current?.focus());
                } else {
                  setQuery("");
                }
                return next;
              });
            }}
            className={cn(
              "flex size-9 items-center justify-center rounded-full outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
              findOpen
                ? "bg-primary/15 text-primary-text ring-1 ring-primary/30"
                : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
            )}
          >
            <SearchIcon aria-hidden className="size-4" />
          </button>

          {copyPayload ? (
            <CopyButton
              text={copyPayload}
              label={copyLabel ?? (mode === "diff" ? "Copy diff" : "Copy output")}
              size="icon-sm"
              className="text-muted-foreground"
            />
          ) : null}

          <button
            type="button"
            aria-pressed={wrap}
            data-testid="code-reader-wrap"
            onClick={() => setWrap((prev) => !prev)}
            className={cn(
              "flex h-9 items-center rounded-full px-3 text-[13px] font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
              wrap
                ? "bg-primary/15 text-primary-text ring-1 ring-primary/30"
                : "bg-surface-2 text-muted-foreground hover:text-foreground",
            )}
          >
            Wrap
          </button>

          <button
            type="button"
            data-testid="code-reader-done"
            onClick={close}
            className="flex h-9 items-center rounded-full bg-surface-2 px-3.5 text-[13px] font-semibold text-foreground outline-none transition-colors active:bg-surface-3 focus-visible:ring-2 focus-visible:ring-ring"
          >
            Done
          </button>
        </div>
      </header>

      <div
        ref={bodyRef}
        role="region"
        aria-label={mode === "diff" ? "Code diff" : "Output"}
        tabIndex={0}
        className={cn(
          "flex-1 overflow-auto overscroll-contain py-2 pb-28 font-mono text-[13px] leading-5 tabular-nums outline-none",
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
                        className="sticky top-0 z-[1] flex items-center gap-2 border-y border-hairline bg-surface-1/95 px-4 py-1.5 font-sans text-meta backdrop-blur-sm"
                      >
                        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{row.text}</span>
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
                        className={cn(
                          "w-11 shrink-0 select-none pr-3 text-right text-[11px] leading-5 text-tertiary",
                          row.kind === "add" && "shadow-[inset_2px_0_0_var(--success)]",
                          row.kind === "del" && "shadow-[inset_2px_0_0_var(--danger)]",
                        )}
                      >
                        {row.lineNo ?? ""}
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

      {findOpen ? (
        <div
          data-testid="code-reader-find-bar"
          className="fixed inset-x-3 bottom-[max(10px,env(safe-area-inset-bottom))] z-10 mx-auto flex h-12 max-w-xl items-center gap-1.5 rounded-[22px] bg-surface-2/92 px-3 shadow-[var(--shadow-card)] ring-1 ring-hairline backdrop-blur-xl"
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
            className="min-w-0 flex-1 bg-transparent text-[16px] text-foreground placeholder:text-tertiary outline-none"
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
            className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-surface-3 hover:text-foreground disabled:opacity-35 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronUpIcon aria-hidden className="size-4" />
          </button>
          <button
            type="button"
            aria-label="Next match"
            data-testid="code-reader-find-next"
            disabled={hits.length === 0}
            onClick={() => stepMatch(1)}
            className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-surface-3 hover:text-foreground disabled:opacity-35 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <ChevronDownIcon aria-hidden className="size-4" />
          </button>
          <button
            type="button"
            aria-label="Close find"
            data-testid="code-reader-find-close"
            onClick={() => {
              setFindOpen(false);
              setQuery("");
            }}
            className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-surface-3 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon aria-hidden className="size-4" />
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
