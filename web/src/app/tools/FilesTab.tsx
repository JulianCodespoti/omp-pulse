import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { ArrowLeftIcon, ChevronRightIcon, FileIcon, FolderIcon } from "lucide-react";

import { fetchWithDeadline } from "@/runtime/request";
import { useBackLayer } from "@/app/back-layer";
import { relativeTime } from "@/app/session-format";
import { EmptyState } from "@/app/ui/EmptyState";
import { IconAction } from "@/app/ui/IconAction";
import { Notice } from "@/app/ui/Notice";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { Row, RowGroup, RowSkeleton } from "@/app/ui/Row";
import { SheetLoading } from "@/app/ui/Sheet";
import { SearchField } from "@/app/ui/SearchField";
import { useProjectFiles } from "@/app/composer/MentionPicker";
import { ScrollArea } from "@/components/ui/scroll-area";
import { readPairingToken } from "@/platform/browser-storage";
import type { BrowseDirEntry, FileEntry } from "@/runtime/api-types";
import { peekResource, resourceKeys, seedResource } from "@/runtime/resource-cache";
import { DaemonApi } from "@/runtime/rpc-client";

import { FileViewer } from "./FileViewer";
import { fileIcon } from "./file-icon";
import { formatBytes } from "./format";

function basename(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

function parentOf(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i === -1 ? "" : rel.slice(0, i);
}

/**
 * The session folder as a list. `sessionPath` is the SESSION file, not a
 * working directory: `/api/files` takes `?session=` and derives the cwd
 * itself. (It used to be passed `summary.cwd`, which the daemon could not
 * resolve, so every request came back "invalid session path".)
 */
export function FilesTab({ sessionPath, active, focused }: { sessionPath: string; active: boolean; focused: boolean }): JSX.Element {
  const initialCached = peekResource<{ cwd: string; entries: FileEntry[] }>(
    readPairingToken(),
    resourceKeys.files(sessionPath, ""),
  )?.data;
  const [rel, setRel] = useState("");
  const [entries, setEntries] = useState<FileEntry[] | null>(initialCached?.entries ?? null);
  const [cwdLabel, setCwdLabel] = useState(initialCached?.cwd ?? "");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // The read that failed, so Retry repeats it rather than the folder on screen.
  const [failed, setFailed] = useState<{ rel: string; browse: string | null; quiet: boolean } | null>(null);
  const [missingProject, setMissingProject] = useState(false);
  const [fallbackBrowsePath, setFallbackBrowsePath] = useState<string | null>(null);
  const [viewerPath, setViewerPath] = useState<string | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [search, setSearch] = useState("");
  const token = readPairingToken();
  const api = useMemo(() => new DaemonApi(token ?? ""), [token]);
  const canSearch = fallbackBrowsePath === null && !missingProject;
  const query = canSearch ? search.trim() : "";
  const results = useProjectFiles(api, sessionPath, active && query ? query : null);
  const readGeneration = useRef(0);
  const listed = useRef(false);
  const location = useRef({ rel, fallbackBrowsePath });
  location.current = { rel, fallbackBrowsePath };

  const crumbs = useMemo(() => {
    const rootName = basename(fallbackBrowsePath ?? cwdLabel) || "Project";
    const list: { name: string; rel: string }[] = [{ name: rootName, rel: "" }];
    let acc = "";
    for (const seg of rel.split("/")) {
      if (!seg) continue;
      acc = acc ? `${acc}/${seg}` : seg;
      list.push({ name: seg, rel: acc });
    }
    return list;
  }, [cwdLabel, rel, fallbackBrowsePath]);

  const canGoUp = rel !== "" || fallbackBrowsePath !== null;

  // Browse targets are explicit, so entering HOME never retriggers the reset effect.
  const load = useCallback(
    async (nextRel: string, browsePath: string | null = null, quiet = false) => {
      const generation = ++readGeneration.current;
      const current = () => generation === readGeneration.current;
      if (!quiet) setLoading(true);
      setError(null);
      setFailed(null);
      setMissingProject(false);
      try {
        if (browsePath !== null) {
          const res = await new DaemonApi(readPairingToken()).browse(browsePath || undefined);
          if (!current()) return;
          setCwdLabel(res.path);
          setFallbackBrowsePath(res.path);
          // Browse returns absolute paths; they are not session-relative breadcrumbs.
          setRel("");
          setEntries(
            res.dirs.map((d: BrowseDirEntry) => ({ name: d.name, path: d.path, type: "dir" as const, size: 0, mtime: 0 })),
          );
        } else {
          const token = readPairingToken();
          const qs = new URLSearchParams({ session: sessionPath });
          if (nextRel) qs.set("path", nextRel);
          const res = await fetchWithDeadline(`/api/files?${qs}`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.status === 401 || res.status === 403) throw new Error("Authentication failed");
          const body = (await res.json()) as { ok: boolean; cwd?: string; entries?: FileEntry[]; code?: string; error?: string };
          if (!current()) return;
          if (body.code === "project_folder_unavailable") setMissingProject(true);
          if (!res.ok || body.ok === false) throw new Error(body.error || `HTTP ${res.status}`);
          const nextCwd = typeof body.cwd === "string" && body.cwd ? body.cwd : cwdLabel;
          const nextEntries = Array.isArray(body.entries) ? body.entries : [];
          if (typeof body.cwd === "string" && body.cwd) setCwdLabel(body.cwd);
          setEntries(nextEntries);
          setRel(nextRel);
          seedResource(token, resourceKeys.files(sessionPath, nextRel), { cwd: nextCwd, entries: nextEntries });
        }
      } catch (e) {
        if (current()) {
          setError(e);
          setFailed({ rel: nextRel, browse: browsePath, quiet });
        }
      } finally {
        if (current()) setLoading(false);
      }
    },
    [sessionPath],
  );

  const navigate = (nextRel: string) => {
    setSearch("");
    if (fallbackBrowsePath === null) {
      const cached = peekResource<{ cwd: string; entries: FileEntry[] }>(
        readPairingToken(),
        resourceKeys.files(sessionPath, nextRel),
      )?.data;
      if (cached) {
        setRel(nextRel);
        if (cached.cwd) setCwdLabel(cached.cwd);
        setEntries(cached.entries);
        return load(nextRel, null, true);
      }
    }
    return load(nextRel, fallbackBrowsePath === null ? null : nextRel || fallbackBrowsePath);
  };

  // A different chat starts at its own folder root (painting cached entries at 0 ms when warm).
  useEffect(() => {
    readGeneration.current++;
    location.current = { rel: "", fallbackBrowsePath: null };
    const cached = peekResource<{ cwd: string; entries: FileEntry[] }>(
      readPairingToken(),
      resourceKeys.files(sessionPath, ""),
    )?.data;
    listed.current = Boolean(cached);
    setRel("");
    setSearch("");
    setEntries(cached?.entries ?? null);
    setError(null);
    setFailed(null);
    setMissingProject(false);
    setCwdLabel(cached?.cwd ?? "");
    setFallbackBrowsePath(null);
    setViewerOpen(false);
    setViewerPath(null);
    setLoading(false);
    return () => {
      readGeneration.current++;
    };
  }, [sessionPath]);

  // Each visit re-reads where the user left off, without blanking the list:
  // the agent may have added files since.
  listed.current = entries !== null;
  useEffect(() => {
    if (!active) return;
    const { rel: here, fallbackBrowsePath: browse } = location.current;
    void load(here, browse === null ? null : here || browse, listed.current);
  }, [active, load]);

  const goUp = () => {
    if (fallbackBrowsePath !== null && rel === "") {
      void navigate(fallbackBrowsePath.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/");
    } else {
      void navigate(parentOf(rel));
    }
  };
  // Back closes the viewer, search, then the folder, in that order.
  useBackLayer(focused && Boolean(search || canGoUp) && !viewerOpen, { onBack: search ? () => setSearch("") : goUp });

  let body: JSX.Element;
  const listLoading = loading || (entries === null && !error);
  // A quiet re-read that failed leaves the rows it was refreshing on screen:
  // the error branch used to replace a good list with a bare error notice.
  const refreshFailed = Boolean(error && failed?.quiet && entries && entries.length > 0);
  // Retry the read that failed, not the folder on screen: after a failed tap
  // into a subfolder `rel` is still the old folder.
  const retryAction = errorRecoveryAction(error) ?? { label: "Retry", onClick: () => void (failed ? load(failed.rel, failed.browse, failed.quiet) : navigate(rel)) };
  if (query) {
    if (results.error) body = <Notice tone="danger" action={errorRecoveryAction(results.error)}>{results.error}</Notice>;
    else if (!results.entries) body = <SheetLoading label="Searching" />;
    else body = (
      <div data-testid="project-file-results">
        <p role="status" className="sr-only">
          {results.entries.length}{results.truncated ? "+" : ""} {results.entries.length === 1 ? "result" : "results"}
        </p>
        {results.entries.length ? <RowGroup plain>{results.entries.map((file) => {
          const Icon = fileIcon(file.name);
          return (
            <Row key={file.path} leading={<Icon />} title={file.name}
              subtitle={parentOf(file.path) || undefined} onClick={() => { setViewerPath(file.path); setViewerOpen(true); }} />
          );
        })}</RowGroup> : <EmptyState title="No results" icon={<FileIcon />} />}
      </div>
    );
  } else if (listLoading) {
    body = (
      <div aria-busy className="-mx-4 flex flex-col" data-testid="files-loading">
        <RowSkeleton leading subtitle />
        <RowSkeleton leading subtitle />
        <RowSkeleton leading subtitle />
      </div>
    );
  } else if (!refreshFailed && (missingProject || (error instanceof Error ? error.message : error) === "invalid session path")) {
    body = (
      <EmptyState
        title={missingProject ? "Project folder unavailable" : "No folder for this chat"}
        description={missingProject && error ? humanizeDaemonError(error) : undefined}
        icon={<FolderIcon />}
        action={{ label: "Browse home", onClick: () => void load("", "") }}
      />
    );
  } else if (!refreshFailed && error) {
    // A failed tap into a folder: say which one, since the list on screen is still the old one.
    const target = failed && failed.rel !== rel ? basename(failed.rel) : "";
    body = (
      <Notice tone="danger" action={retryAction}>
        {target ? `Couldn’t open ${target}. ` : ""}{humanizeDaemonError(error)}
      </Notice>
    );
  } else if (!entries || entries.length === 0) {
    body = <EmptyState title="Empty folder" icon={<FolderIcon />} />;
  } else {
    body = (
      <>
        {refreshFailed ? (
          <Notice tone="warning" className="mb-3" testId="files-refresh-failed" action={retryAction}>
            Couldn’t refresh
          </Notice>
        ) : null}
        <RowGroup plain>
          {[...entries]
            .sort((a, b) => {
              if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
              return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
            })
            .map((e) => {
              const isDir = e.type === "dir";
              // A bare "30m" under a folder name reads as a size; say it is an age.
              const ago = e.mtime ? relativeTime(e.mtime) : "";
              const age = ago && ago !== "now" ? `${ago} ago` : ago;
              const size = !isDir ? formatBytes(e.size) : "";
              const Icon = isDir ? FolderIcon : fileIcon(e.name);
              return (
                <Row
                  key={e.path}
                  leading={<Icon />}
                  title={<span className="block min-w-0 truncate">{e.name}</span>}
                  trailing={
                    size || age ? (
                      <span className="flex shrink-0 flex-col items-end text-meta">
                        {size ? <span>{size}</span> : null}
                        {age ? <span>{age}</span> : null}
                      </span>
                    ) : undefined
                  }
                  chevron={isDir}
                  onClick={() => {
                    if (isDir) {
                      void navigate(e.path);
                    } else {
                      setViewerPath(e.path);
                      setViewerOpen(true);
                    }
                  }}
                />
              );
            })}
        </RowGroup>
      </>
    );
  }

  return (
    <div data-testid="files-tab" className="flex min-h-0 flex-1 flex-col">
      <nav aria-label="File location" className="flex shrink-0 items-center gap-3 px-4 pt-3 text-note">
        {canGoUp ? (
          <IconAction Icon={ArrowLeftIcon} label="Parent folder" className="bg-card text-foreground" onClick={goUp} />
        ) : null}
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1">
          {crumbs.map((c, i) => (
            <span key={`${c.rel}-${i}`} className="inline-flex min-w-0 max-w-full items-center gap-1">
              {i > 0 ? <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" /> : null}
              {/* Pills that wrap, not `Chip`s, which cut a long name short: this is the one place it is written out. */}
              {i === crumbs.length - 1 ? (
                <span aria-current="location" title={c.name} className="flex min-w-0 max-w-full items-center gap-1.5 rounded-lg bg-card px-3 py-1.5 text-foreground [overflow-wrap:anywhere]">
                  <FolderIcon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
                  <span className="min-w-0">{c.name}</span>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => void navigate(c.rel)}
                  title={c.name}
                  className="press-bounce inline-flex min-h-11 max-w-full items-center text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                >
                  <span className="min-w-0 break-words rounded-lg bg-card px-3 py-1.5 text-tertiary">{c.name}</span>
                </button>
              )}
            </span>
          ))}
        </span>
      </nav>
      {canSearch && <SearchField value={search} onChange={setSearch} testId="project-file-search" placeholder="Search" className="mx-4 mt-3 shrink-0" />}
      <ScrollArea className="min-h-0 flex-1">
        {/* Keyed on loading, so content that replaces the skeleton fades in
            while a quiet re-read of the same folder swaps rows in place. */}
        <div key={listLoading ? "loading" : "ready"} className="px-4 pb-6 pt-3 motion-safe:animate-fade-in">
          {fallbackBrowsePath !== null ? (
            <Notice tone="warning" className="mb-3" testId="files-browse-location">
              This is {fallbackBrowsePath}, not the chat’s folder.
            </Notice>
          ) : null}
          {body}
        </div>
      </ScrollArea>
      <FileViewer open={viewerOpen} onOpenChange={setViewerOpen} path={viewerPath} sessionPath={sessionPath} />
    </div>
  );
}
