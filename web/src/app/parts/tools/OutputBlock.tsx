"use client";

import { BracesIcon, Maximize2Icon, WrapTextIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import { getAppearance } from "@/platform/appearance";
import { IconAction } from "@/app/ui/IconAction";
import { Row, RowGroup } from "@/app/ui/Row";
import { cn } from "@/lib/utils";

import { CodeReaderPage } from "../CodeReaderPage";
import { CopyButton } from "../CopyButton";
import { truncateOnLineBoundary } from "../tool-summary";
import { BashOutputText } from "./BashOutput";
import { bashChunks, parseBashOutput, type BashOutput } from "./bash-output";
import { searchSourceLinks, type SearchSourceLink } from "./search-output";

// 60 000 chars / 500 lines: on a phone a sheet shows ~40 lines at once, so
// this keeps the first paint cheap while `content-visibility:auto` skips
// offscreen chunks after "Show all". Cut on a newline so a clamped diff stays
// syntactically valid and copy-pasteable.
const CHAR_LIMIT = 60000;
const LINE_LIMIT = 500;
const EXPANDED_CHUNK = 8000;

/**
 * True while `ref` overflows horizontally and is not scrolled to its right
 * end, so a clipped long line can fade out and read as scrollable.
 */
function useRightClip(ref: RefObject<HTMLElement | null>, active: boolean): boolean {
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || !active) {
      setClipped(false);
      return;
    }
    const update = () => setClipped(node.scrollLeft + node.clientWidth < node.scrollWidth - 1);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    node.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", update);
    };
  }, [ref, active]);
  return clipped;
}

/** True while `ref` overflows vertically and is not scrolled to its bottom end. */
function useBottomClip(ref: RefObject<HTMLElement | null>, active: boolean): boolean {
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || !active) {
      setClipped(false);
      return;
    }
    const update = () => setClipped(node.scrollTop + node.clientHeight < node.scrollHeight - 2);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    node.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", update);
    };
  }, [ref, active]);
  return clipped;
}

export const SHOW_ALL =
  "relative mt-1 flex min-h-10 w-full items-center justify-center rounded-lg text-meta font-medium tabular-nums text-primary-text outline-none transition-colors hover:bg-surface-2/70 active:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring";

function ExpandedChunks({ output, wrap, links }: { output: BashOutput; wrap: boolean; links: readonly SearchSourceLink[] }) {
  const chunks = useMemo(() => bashChunks(output.text, EXPANDED_CHUNK), [output]);
  const [progress, setProgress] = useState({ output, visible: output.text.length > 32000 ? 1 : chunks.length });
  // A replacement snapshot starts fresh even when it has the same chunk count.
  const visible = progress.output === output ? progress.visible : (output.text.length > 32000 ? 1 : chunks.length);
  useEffect(() => {
    if (visible >= chunks.length) return;
    const frame = requestAnimationFrame(() => setProgress({ output, visible: Math.min(visible + 2, chunks.length) }));
    return () => cancelAnimationFrame(frame);
  }, [chunks.length, output, visible]);
  return (
    <>
      {chunks.slice(0, visible).map((range) => (
        <div key={range.start} style={{ contentVisibility: "auto", containIntrinsicSize: "auto 400px" }}>
          <BashOutputText output={output} {...range} wrap={wrap} links={links} />
        </div>
      ))}
    </>
  );
}

/** A 32px row above a block: state on the left, Expand, Wrap and Copy on the right. One per block. */
export function DetailToolbar({ children, onExpand, wrap, onWrap, copyText, copyLabel, className }: {
  children?: ReactNode;
  onExpand?: () => void;
  wrap?: boolean;
  onWrap?: () => void;
  copyText?: string;
  copyLabel?: string;
  className?: string;
}) {
  return (
    <div className={cn("flex min-h-9 min-w-0 items-center gap-3 text-meta text-tertiary", className)}>
      <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
      {onExpand ? (
        <IconAction Icon={Maximize2Icon} label="Open full screen" data-testid="open-reader" onClick={onExpand} />
      ) : null}
      {onWrap ? (
        <IconAction Icon={WrapTextIcon} label="Wrap lines" tone={wrap ? "accent" : "quiet"} aria-pressed={wrap} onClick={onWrap} />
      ) : null}
      {copyText ? <CopyButton text={copyText} label={copyLabel} size="icon-sm" className="-mr-1.5 text-tertiary" /> : null}
    </div>
  );
}

/**
 * Command or tool output as ONE mono surface: an optional `$ command` head,
 * then the output, with Wrap/Copy in a single toolbar above it. ANSI colour
 * is kept (never terminal control). Huge output is clamped with "Show all".
 */
export function OutputBlock({
  text,
  command,
  failed = false,
  status,
  copyLabel = "Copy output",
  actions,
  sourceLinks = false,
}: {
  text: string;
  /** Shown as the block's `$` head. */
  command?: string;
  /** The first output line is the error: it takes the danger colour. */
  failed?: boolean;
  /** Left side of the toolbar, e.g. "exit 1". */
  status?: ReactNode;
  copyLabel?: string;
  /** Extra toolbar controls before Wrap (a Stop button). */
  actions?: ReactNode;
  /** Link only the native web-search source/citation URL lines, never Markdown. */
  sourceLinks?: boolean;
}) {
  const [wrap, setWrap] = useState(() => getAppearance().wrapCode);
  const well = useRef<HTMLDivElement>(null);
  const [showAll, setShowAll] = useState(false);
  const [readerOpen, setReaderOpen] = useState(false);
  const clipped = useRightClip(well, !wrap && !!(text || command));
  const bottomClipped = useBottomClip(well, !showAll && !!(text || command));
  const output = useMemo(() => parseBashOutput(text), [text]);
  const links = useMemo(() => sourceLinks ? searchSourceLinks(output.text) : [], [sourceLinks, output]);
  // The sheet is the full reader; only a pathological output is clamped, with "Show all".
  const clamped = useMemo(() => truncateOnLineBoundary(output.text, CHAR_LIMIT, LINE_LIMIT), [output]);
  const needsClamp = clamped.length < output.text.length;
  const shownEnd = needsClamp && !showAll ? clamped.length : output.text.length;
  const chunked = showAll && needsClamp && output.text.length > EXPANDED_CHUNK * 2;
  const errorEnd = failed ? (output.text.indexOf("\n") + 1 || output.text.length) : 0;
  const hiddenLines = needsClamp && !showAll ? output.text.slice(clamped.length).split("\n").length - 1 : 0;
  const hasContent = Boolean(text || command);
  const readerTitle = command ? `$ ${command}` : "Output";
  return (
    <>
      <div
        className="flex min-w-0 flex-col overflow-hidden rounded-lg bg-card"
        data-testid="tool-output"
      >
        <DetailToolbar
          onExpand={hasContent ? () => setReaderOpen(true) : undefined}
          wrap={wrap}
          onWrap={hasContent ? () => setWrap((value) => !value) : undefined}
          copyText={text || command}
          copyLabel={text ? copyLabel : "Copy command"}
          className="px-3 pt-1"
        >
          {status}
          {actions ? <span className="ml-auto flex items-center gap-1">{actions}</span> : null}
        </DetailToolbar>
        {/* Nothing to read (an empty output): the toolbar alone carries the status. */}
        {!hasContent ? null : (
          <div className="relative min-w-0">
            <div
              ref={well}
              role="region"
              aria-label="Output"
              tabIndex={0}
              className={cn(
                "min-w-0 max-w-full px-3 pb-3 pt-1 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                !showAll && "max-h-[26rem] overflow-y-auto overscroll-contain",
                !wrap && "overflow-x-auto [overscroll-behavior-x:contain]",
                // A line running past the right edge fades out there, so the clip reads as "scroll for more".
                clipped && "[mask-image:linear-gradient(to_right,black_calc(100%-2rem),transparent)]",
              )}
            >
              {command ? (
                <pre className={cn("m-0 font-mono text-code text-foreground", wrap ? "whitespace-pre-wrap break-all" : "min-w-max whitespace-pre", text && "mb-2.5")} data-testid="tool-command">
                  <span aria-hidden className="select-none text-tertiary">$ </span>
                  {command}
                </pre>
              ) : null}
              {!text ? null : chunked ? (
                <ExpandedChunks output={output} wrap={wrap} links={links} />
              ) : failed ? (
                <>
                  <BashOutputText output={output} end={Math.min(errorEnd, shownEnd)} wrap={wrap} className="text-danger" links={links} />
                  {errorEnd < shownEnd ? <BashOutputText output={output} start={errorEnd} end={shownEnd} wrap={wrap} links={links} /> : null}
                </>
              ) : (
                <BashOutputText output={output} end={shownEnd} wrap={wrap} links={links} />
              )}
            </div>
            {bottomClipped ? (
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-card to-transparent"
              />
            ) : null}
          </div>
        )}
        {needsClamp ? (
          <div className="px-2 py-1">
            <button
              type="button"
              data-testid="show-all"
              className={cn(SHOW_ALL, "mt-0")}
              onClick={() => setShowAll((value) => !value)}
            >
              {showAll ? "Show less" : hiddenLines > 0 ? `${hiddenLines.toLocaleString()} more ${hiddenLines === 1 ? "line" : "lines"}` : "Show all"}
            </button>
          </div>
        ) : null}
      </div>
      {readerOpen ? (
        <CodeReaderPage
          open={readerOpen}
          onOpenChange={setReaderOpen}
          mode="text"
          title={readerTitle}
          command={command}
          text={text}
          initialWrap={wrap}
          copyLabel={text ? copyLabel : "Copy command"}
        />
      ) : null}
    </>
  );
}

/** A quiet sentence in a detail view: why something is missing or how it ended. */
export function DetailNote({ children }: { children: ReactNode }) {
  return <p className="py-1 text-meta text-tertiary">{children}</p>;
}

function argValue(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? String(value);
}

/**
 * The call's raw arguments, closed by default: the detail above already says
 * what the call did, so this is the "show me exactly" escape hatch. Each
 * argument is a labelled value, never one JSON dump.
 */
export function ArgsDetails({ args, omit = [] }: { args: unknown; omit?: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const entries = args && typeof args === "object" && !Array.isArray(args)
    ? Object.entries(args as Record<string, unknown>).filter(([key, value]) => !omit.includes(key) && value !== undefined && value !== null && value !== "")
    : [];
  if (entries.length === 0) return null;
  return (
    <div className="min-w-0" data-testid="tool-args">
      <RowGroup>
        <Row
          leading={<BracesIcon aria-hidden />}
          title="Details"
          expanded={open}
          onClick={() => setOpen((value) => !value)}
        />
        {open ? (
          <dl className="disclosure flex min-w-0 flex-col gap-3 px-4 pb-3">
            {entries.map(([key, value]) => (
              <div key={key} className="min-w-0">
                <dt className="text-meta text-tertiary">{key}</dt>
                <dd className="m-0 whitespace-pre-wrap break-words font-mono text-code text-foreground [overflow-wrap:anywhere]">{argValue(value)}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </RowGroup>
    </div>
  );
}
