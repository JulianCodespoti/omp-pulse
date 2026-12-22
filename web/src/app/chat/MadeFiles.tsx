import { BoxIcon, ChevronRightIcon, FileIcon, FileTextIcon, FilmIcon, GlobeIcon, ImageIcon, SheetIcon, type LucideIcon } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";

import { usePageOpener } from "@/app/parts/SessionResources";
import { formatBytes } from "@/app/tools/format";
import { fileExtension, type FileKind } from "@/domain/file-kind";
import { madeFileCandidates, madeFiles, type MadeFile } from "@/domain/made-files";
import { slotOf, type UiMessage } from "@/domain/messages";
import { pageLinkFromHref } from "@/domain/page-link";
import { cn } from "@/lib/utils";
import { onDaemonReachable } from "@/runtime/daemon-reachability";
import { readFileInfo } from "@/runtime/file-info";
import { fetchRawFile } from "@/runtime/raw-file";
import { isFresh, madeBefore, madeKey, noteMade } from "./made-files-known";

/** Rows before "Show all": a reply that wrote forty charts must not push the next one off the screen. */
const SHOWN = 3;
/** A full picture stands in for a thumbnail, so only one a phone would load anyway. */
const THUMBNAIL_BYTES = 3 * 1024 * 1024;

const ICONS: Partial<Record<FileKind, LucideIcon>> = {
  image: ImageIcon, svg: ImageIcon, pdf: FileTextIcon, markdown: FileTextIcon, word: FileTextIcon,
  sheet: SheetIcon, table: SheetIcon, model: BoxIcon, video: FilmIcon, page: GlobeIcon,
};

interface MadeFilesProps {
  session: string;
  reply: UiMessage;
  /** The turn's messages that saved a file with `write`; empty when none did. */
  writes: readonly UiMessage[];
  startedAt?: number;
  onOpen: (path: string) => void;
}

/**
 * The files this reply's turn produced, each one tap from being read. Empty
 * until the daemon confirms them: a reply mentions many files it did not make.
 */
export const MadeFiles = memo(function MadeFiles({ session, reply, writes, startedAt, onOpen }: MadeFilesProps) {
  const candidates = useMemo(() => madeFileCandidates(reply.text, writes), [reply.text, writes]);
  const paths = useMemo(() => [...new Set([...candidates.named, ...candidates.written])], [candidates]);
  // By its row, which a reply keeps when the computer saves it, as well as by its id, which it gets then and has from there on.
  // By the id alone the list went and came back at that moment, 200 px down and up again under a reader at the end.
  const key = madeKey(session, slotOf(reply), paths.length);
  const saved = madeKey(session, reply.id, paths.length);
  const [files, setFiles] = useState<MadeFile[]>(() => madeBefore(key) ?? madeBefore(saved) ?? []);
  const [all, setAll] = useState(false);
  useEffect(() => {
    const before = madeBefore(key) ?? madeBefore(saved);
    if (before) setFiles(before);
    if (before && (isFresh(key) || isFresh(saved))) {
      noteMade(saved, before);
      return;
    }
    if (!paths.length) return;
    let gone = false;
    let stopWaiting: (() => void) | undefined;
    const read = () => {
      stopWaiting?.();
      stopWaiting = undefined;
      readFileInfo(session, paths).then((info) => {
        const made = madeFiles(candidates, info, startedAt);
        noteMade(key, made);
        noteMade(saved, made);
        if (!gone) setFiles(made);
      }, () => {
        // Offline, or a device that may not read files. Ask again when the computer answers.
        if (!gone) stopWaiting = onDaemonReachable(read);
      });
    };
    read();
    return () => { gone = true; stopWaiting?.(); };
    // The keys hold everything the question depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, saved]);
  const openPage = usePageOpener();
  if (!files.length) return null;
  const shown = all ? files : files.slice(0, SHOWN);
  return (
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
                {[fileExtension(file.name).toUpperCase(), formatBytes(file.size), file.folder].filter(Boolean).join(" · ")}
              </span>
            </span>
            <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-tertiary" />
          </button>
        );
      })}
      {files.length > shown.length ? (
        <button type="button" onClick={() => setAll(true)} data-testid="made-files-all"
          className="min-h-11 w-full px-3 text-left text-meta font-medium text-primary-text outline-none active:bg-surface-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
          Show all {files.length} files
        </button>
      ) : null}
    </div>
  );
}, (was, is) => was.session === is.session && was.reply === is.reply && was.startedAt === is.startedAt && was.onOpen === is.onOpen
  // The turn is summarised again with every streamed update, into a new list of the same messages.
  && was.writes.length === is.writes.length && was.writes.every((message, index) => message === is.writes[index]));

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
