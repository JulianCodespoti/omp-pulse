import { MessageSquarePlusIcon } from "lucide-react";
import { useContext, useMemo, useState } from "react";

import { CommentEditor } from "@/app/comments/CommentEditor";
import { FileSubject, useCommentHost } from "@/app/comments/comment-host";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { columnName, MAX_COLUMNS, MAX_ROWS, type SheetCell, type SheetData } from "./sheet-data";
import type { Workbook } from "./xlsx";

/** Rows drawn at first and per "Show more": a phone lays out a few thousand cells at once, not a hundred thousand. */
const ROWS_STEP = 200;

const HEAD = "bg-surface-2 text-micro font-medium text-muted-foreground tabular-nums";

/**
 * One grid. Scrolls sideways in its own box, with the row numbers held in
 * place; a tapped cell is written out whole above it, since a cell here is
 * clipped to a readable column width. That is also where it is commented on.
 */
export function SheetGrid({ data, sheet }: { data: SheetData; sheet?: string }) {
  const [limit, setLimit] = useState(ROWS_STEP);
  const [picked, setPicked] = useState<{ row: number; column: number } | null>(null);
  const columns = useMemo(() => Array.from({ length: data.columns }, (_, index) => index), [data.columns]);
  const shown = Math.min(limit, data.rows.length);
  const cell = picked ? data.rows[picked.row]?.[picked.column] : null;
  const subject = useContext(FileSubject);
  const host = useCommentHost(subject?.session);
  const [writing, setWriting] = useState(false);
  const commented = useMemo(() => new Map(host && subject ? host.comments.flatMap(({ number, note, subject: { key }, place }) => (
    key === subject.key && place.kind === "cell" && place.sheet === sheet ? [[place.cell, { number, note }] as const] : []
  )) : []), [host, subject, sheet]);
  const pickedName = picked ? `${columnName(picked.column)}${picked.row + 1}` : "";
  const comment = commented.get(pickedName);
  const hasFormulas = useMemo(() => data.rows.some((row) => row.some((each) => each?.formula)), [data.rows]);
  if (!data.columns) return <p className="py-6 text-center text-ui text-muted-foreground">This sheet is empty.</p>;
  return (
    <div className="space-y-3">
      <div className="rounded-md bg-surface-2">
        <div className="flex min-h-11 items-center gap-1">
          <div className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2.5 text-meta" aria-live="polite" data-testid="sheet-cell">
            {picked ? (
              <>
                <span className="shrink-0 font-medium text-muted-foreground tabular-nums">{pickedName}</span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{cell?.text || "Empty"}</span>
              </>
            ) : <span className="text-muted-foreground">Tap a cell to read all of it.</span>}
          </div>
          {picked && host && !writing ? (
            <Button variant="ghost" className="mr-0.5 self-start text-primary-text" data-testid="comment-start" onClick={() => setWriting(true)}>
              <MessageSquarePlusIcon aria-hidden />
              {comment ? "Change comment" : "Comment"}
            </Button>
          ) : null}
        </div>
        {picked && host && subject && writing ? (
          <div className="px-3 pb-3">
            <CommentEditor
              // Another cell takes the words along, unless it has some of its own.
              key={comment?.number ?? "new"}
              note={comment?.note}
              onCancel={() => setWriting(false)}
              onRemove={comment && (() => { host.remove(comment.number); setWriting(false); })}
              onSave={async (note) => {
                const problem = await host.save({
                  number: comment?.number, subject, note,
                  place: { kind: "cell", sheet, cell: pickedName, value: cell?.text ?? "", formula: cell?.formula },
                });
                if (!problem) setWriting(false);
                return problem;
              }}
            />
          </div>
        ) : null}
      </div>
      <div
        className="-mx-4 max-h-[max(12rem,calc(88dvh-18.5rem))] overflow-auto border-y border-hairline [overscroll-behavior-x:contain]"
        role="region"
        aria-label="Sheet"
        tabIndex={0}
        // The sheet's own swipe-down must not take over a scroll inside the grid.
        data-swipe-ignore
      >
        <table className="border-separate border-spacing-0 text-meta" data-testid="sheet-grid">
          <thead>
            <tr>
              <th className={cn(HEAD, "sticky left-0 top-0 z-20 h-7 min-w-10 border-b border-r border-hairline")} />
              {columns.map((column) => (
                <th key={column} scope="col" className={cn(HEAD, "sticky top-0 z-10 h-7 min-w-14 border-b border-r border-hairline px-2 text-center")}>
                  {columnName(column)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.slice(0, shown).map((row, rowIndex) => (
              <tr key={rowIndex}>
                <th scope="row" className={cn(HEAD, "sticky left-0 z-10 border-b border-r border-hairline px-2 text-end")}>{rowIndex + 1}</th>
                {columns.map((column) => {
                  if (data.covered.has(`${rowIndex}:${column}`)) return null;
                  const value: SheetCell | null | undefined = row[column];
                  const on = picked?.row === rowIndex && picked.column === column;
                  return (
                    <td
                      key={column}
                      colSpan={value?.colSpan}
                      // A merge past the last drawn row would add rows of its own.
                      rowSpan={value?.rowSpan ? Math.min(value.rowSpan, shown - rowIndex) : undefined}
                      onClick={() => setPicked({ row: rowIndex, column })}
                      className={cn(
                        "h-9 max-w-60 truncate border-b border-r border-hairline px-2 align-middle",
                        // The corner a spreadsheet marks a commented cell with.
                        commented.size > 0 && commented.has(`${columnName(column)}${rowIndex + 1}`)
                          && "bg-[linear-gradient(225deg,var(--color-red-500)_0.4rem,transparent_0.4rem)]",
                        value?.end && "text-end tabular-nums",
                        value?.bold && "font-medium",
                        value?.formula && "font-mono text-muted-foreground",
                        on && "bg-primary/15 outline outline-1 -outline-offset-1 outline-primary",
                      )}
                    >
                      {value?.text}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {shown < data.rows.length ? (
        <Button variant="secondary" className="w-full tabular-nums" onClick={() => setLimit((rows) => rows + ROWS_STEP)}>
          Show more rows ({shown} of {data.rows.length})
        </Button>
      ) : null}
      {hasFormulas ? (
        <p className="text-meta text-muted-foreground">Cells that start with = were saved without a result. Excel works them out when it opens the file.</p>
      ) : null}
      {data.cut ? (
        <p className="text-meta text-muted-foreground">
          Showing the first {MAX_ROWS.toLocaleString("en-GB")} rows and {MAX_COLUMNS} columns.
        </p>
      ) : null}
    </div>
  );
}

export function WorkbookView({ workbook }: { workbook: Workbook }) {
  const [at, setAt] = useState(0);
  const data = useMemo(() => workbook.sheets[at]!.read(), [workbook, at]);
  return (
    <div className="space-y-3" data-testid="file-sheet">
      {workbook.sheets.length > 1 ? (
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none]" role="tablist" aria-label="Sheets" data-swipe-ignore>
          {workbook.sheets.map((sheet, index) => (
            <button
              key={index}
              type="button"
              role="tab"
              aria-selected={index === at}
              onClick={() => setAt(index)}
              className={cn(
                "press-bounce min-h-11 shrink-0 rounded-full px-4 text-ui outline-none focus-visible:ring-2 focus-visible:ring-ring",
                index === at ? "bg-surface-3 font-medium text-foreground" : "text-muted-foreground",
              )}
            >
              {sheet.name}
            </button>
          ))}
        </div>
      ) : null}
      <SheetGrid key={at} data={data} sheet={workbook.sheets[at]!.name} />
    </div>
  );
}
