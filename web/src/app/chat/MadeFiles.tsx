import { BoxIcon, ChevronRightIcon, FileIcon, FileTextIcon, FilmIcon, GlobeIcon, ImageIcon, SheetIcon, type LucideIcon } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import { usePageOpener } from "@/app/parts/SessionResources";
import { formatBytes } from "@/app/tools/format";
import { mayMakeFiles } from "@/domain/checks";
import { fileExtension, type FileKind } from "@/domain/file-kind";
import { madeFileCandidates, madeFiles, type MadeFile } from "@/domain/made-files";
import { slotOf, type UiMessage } from "@/domain/messages";
import { pageLinkFromHref } from "@/domain/page-link";
import { cn } from "@/lib/utils";
import { readPairingToken } from "@/platform/browser-storage";
import { readFileInfo } from "@/runtime/file-info";
import { fetchRawFile } from "@/runtime/raw-file";
import { DaemonApi } from "@/runtime/rpc-client";
import { isFresh, madeBefore, madeKey, noteMade } from "./made-files-known";
import { useAnswer, useHeld } from "./under-reply";

/** The most rows, "Show all" among them: a reply that wrote forty charts must not push the next one off the screen. */
const ROWS = 4;
/** A full picture stands in for a thumbnail, so only one a phone would load anyway. */
const THUMBNAIL_BYTES = 3 * 1024 * 1024;
/** `MAX_CALLS` in src/server/http/files/changed.rs. The last of a long turn are the likeliest to have made its results. */
const MAX_CALLS = 200;

/** The calls of `turn` that could have made a file no one names. */
const makingCalls = (turn: readonly UiMessage[]): string[] =>
  turn.flatMap(({ parts }) => parts.flatMap((part) => part.kind === "tool" && mayMakeFiles(part) ? part.callId : [])).slice(-MAX_CALLS);

const ICONS: Partial<Record<FileKind, LucideIcon>> = {
  image: ImageIcon, svg: ImageIcon, pdf: FileTextIcon, markdown: FileTextIcon, word: FileTextIcon,
  sheet: SheetIcon, table: SheetIcon, model: BoxIcon, video: FilmIcon, page: GlobeIcon,
};

interface MadeFilesProps {
  session: string;
  reply: UiMessage;
  /** The turn's assistant messages; only the last of them while `waiting` for the rest. */
  turn: readonly UiMessage[];
  waiting: boolean;
  startedAt?: number;
  /** The reply is being read, or close to it: only then is the chat's folder looked through. */
  near: boolean;
  place: RefObject<Element | null>;
  onOpen: (path: string) => void;
}

/**
 * The files this reply's turn produced, each one tap from being read. None is
 * shown until the daemon confirms it: a reply mentions many files it did not make.
 */
export const MadeFiles = memo(function MadeFiles({ session, reply, turn, waiting, startedAt, near, place, onOpen }: MadeFilesProps) {
  const candidates = useMemo(() => madeFileCandidates(reply.text, turn), [reply.text, turn]);
  const calls = useMemo(() => makingCalls(turn), [turn]);
  // By its row, which a reply keeps when the computer saves it, as well as by its id, which it gets then and has from there on.
  // By the id alone the list went and came back at that moment, 200 px down and up again under a reader at the end.
  const key = madeKey(session, slotOf(reply));
  const saved = madeKey(session, reply.id);
  const { before, fresh } = useMemo(() => ({ before: madeBefore(key) ?? madeBefore(saved), fresh: isFresh(key) || isFresh(saved) }), [key, saved]);
  // An answer from an earlier visit is only asked about again: a file can be gone, but the turn makes no more of them.
  const paths = useMemo(() => before?.map((file) => file.path) ?? [...new Set([...candidates.named, ...candidates.written])], [before, candidates]);
  const asksInfo = !fresh && paths.length > 0 && (!waiting || !!before);
  const info = useAnswer(asksInfo ? `${key}\n${paths.join("\n")}` : null, () => readFileInfo(session, paths));
  const looks = !waiting && !before && calls.length > 0;
  const changed = useAnswer(looks && near && reply.sourceEntryId ? key : null, () => new DaemonApi(readPairingToken()).changedFiles(session, reply.sourceEntryId!, calls));
  const files = useMemo(() => {
    if (!before) return madeFiles(candidates, info ?? [], startedAt, changed ?? []);
    if (!info) return before;
    const now = new Map(info.map((file) => [file.path, file]));
    // A file found by its time alone is no longer this turn's when it has another.
    return before.flatMap((file) => { const is = now.get(file.path); return is && (!file.found || is.mtime === file.mtime) ? { ...file, ...is } : []; });
  }, [before, candidates, info, changed, startedAt]);
  const answered = (asksInfo || looks) && (!asksInfo || !!info) && (!looks || !!changed);
  useEffect(() => {
    if (fresh && before) noteMade(saved, before);
    if (!answered) return;
    noteMade(key, files);
    noteMade(saved, files);
  }, [fresh, before, answered, key, saved, files]);

  const pending = !before && waiting || asksInfo && info === undefined || looks && changed === undefined;
  const held = useHeld(place, pending);
  // The rows there is room for. It stays what it was at first: that is what the reader sees kept.
  const [room, setRoom] = useState(0);
  if (held !== room > 0) setRoom(held ? Math.min(ROWS, Math.max(1, paths.length)) : 0);
  const [all, setAll] = useState(false);
  const openPage = usePageOpener();
  const shown = all || files.length <= (room || ROWS) ? files : files.slice(0, (room || ROWS) - 1);
  const more = files.length > shown.length;
  const spare = all ? 0 : room - shown.length - (more ? 1 : 0);
  return (
    <>
      {files.length ? (
        <div className="overflow-hidden rounded-[var(--radius-lg)] border border-hairline bg-surface-1" data-testid="made-files" aria-label="Files from this reply" role="group">
          {shown.map((file) => {
            const page = file.kind === "page" && openPage ? pageLinkFromHref(file.path) : null;
            return (
              <button
                key={file.path}
                type="button"
                data-testid="made-file"
                aria-label={`Open ${file.name}`}
                onClick={() => (page && openPage ? openPage(page) : onOpen(file.path))}
                className="flex min-h-14 w-full min-w-0 items-center gap-3 border-b border-hairline px-3 py-2 text-left outline-none transition-colors duration-[var(--dur-fast)] last:border-b-0 active:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <FileTile session={session} file={file} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui text-foreground">{file.name}</span>
                  <span className="block truncate text-meta text-muted-foreground tabular-nums">
                    {[...(file.guess ? ["Changed while a command ran"] : [fileExtension(file.name).toUpperCase(), formatBytes(file.size)]), file.folder].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
              </button>
            );
          })}
          {more ? (
            <button type="button" onClick={() => setAll(true)} data-testid="made-files-all"
              className="min-h-14 w-full px-3 text-left text-meta font-medium text-primary-text outline-none active:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              Show {shown.length ? "all " : ""}{files.length} files
            </button>
          ) : null}
        </div>
      ) : null}
      {spare > 0 ? (
        // Rows like the ones above, so that they are as high at every text size.
        <div aria-hidden data-testid="made-files-place" className={cn("invisible", !files.length && "border")}>
          {Array.from({ length: spare }, (_, row) => (
            <div key={row} className="flex min-h-14 flex-col justify-center border-b px-3 py-2 last:border-b-0">
              <span className="text-ui">&nbsp;</span>
              <span className="text-meta">&nbsp;</span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
});

/** A picture shows itself once it is near the screen; anything else, and a picture that cannot load, shows its kind. */
function FileTile({ session, file }: { session: string; file: MadeFile }) {
  const tile = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const pictured = file.kind === "image" && file.size <= THUMBNAIL_BYTES;
  useEffect(() => {
    const element = tile.current;
    if (!pictured || !element || typeof IntersectionObserver === "undefined") return;
    const stop = new AbortController();
    let made: string | null = null;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      fetchRawFile(session, file.path, stop.signal).then((blob) => {
        if (stop.signal.aborted) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      }, () => undefined);
    }, { root: element.closest(".chat-scroll"), rootMargin: "50% 0px" });
    observer.observe(element);
    return () => {
      stop.abort();
      observer.disconnect();
      if (made) URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [pictured, session, file.path]);
  const Icon = ICONS[file.kind] ?? FileIcon;
  return (
    <span ref={tile} className={cn("flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-surface-3/70 text-muted-foreground", url && "bg-surface-2")}>
      {url ? <img src={url} alt="" decoding="async" onError={() => setUrl(null)} className="size-full object-cover" /> : <Icon aria-hidden className="size-5" strokeWidth={1.5} />}
    </span>
  );
}
