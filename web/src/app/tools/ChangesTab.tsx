import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  FileMinusIcon,
  FilePenIcon,
  FilePlusIcon,
  FileQuestionIcon,
  FileSymlinkIcon,
  FileTextIcon,
  FolderGit2Icon,
  GitBranchIcon,
  GitCompareIcon,
  NotebookPenIcon,
  RefreshCwIcon,
  Trash2Icon,
  WrapTextIcon,
} from "lucide-react";

import { closePanels, openSettingsPage, openSwitcher, openWorkspace } from "@/app/nav/panels";
import { ChangeCounts, DiffView } from "@/app/parts/DiffPart";
import { LazyFileViewer } from "@/app/parts/SessionResources";
import { LazyMount } from "@/app/ui/LazyMount";
import { changedFilePath } from "@/domain/workspace-file-path";
import { Chip } from "@/app/ui/Chip";
import { EmptyState } from "@/app/ui/EmptyState";
import { IconAction } from "@/app/ui/IconAction";
import { Notice, NoticeDetails } from "@/app/ui/Notice";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { Row, RowGroup, RowSkeleton } from "@/app/ui/Row";
import { SearchField } from "@/app/ui/SearchField";
import { BottomSheet } from "@/app/ui/Sheet";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { buildAnnotatedReviewPrompt, reviewNoteIsCurrent, type ReviewLineAnchor, type ReviewNote } from "@/domain/review-notes";
import { cn } from "@/lib/utils";
import { getAppearance } from "@/platform/appearance";
import { readPairingToken } from "@/platform/browser-storage";
import { isPhoneMode } from "@/platform/local-mode";
import type { WorkspaceChangedFile, WorkspaceChangeStatus, WorkspaceChanges, WorkspaceUnmergedStatus } from "@/runtime/api-types";
import { getOfflineQueueNamespace } from "@/runtime/offline-queue";
import { readReviewNotes, removeReviewNote, saveReviewNote } from "@/runtime/review-notes";
import { peekResource, resourceKeys, seedResource } from "@/runtime/resource-cache";
import { selectSessionTurn } from "@/runtime/omp-store";
import { DaemonApi, ForbiddenError } from "@/runtime/rpc-client";

import { useWorkspaceHost } from "./workspace-host";

// The ordinary change is white: amber would say on every row that it needs you.
const STATUS: Record<WorkspaceChangeStatus, { Icon: typeof FilePenIcon; tone: string; label: string }> = {
  modified: { Icon: FilePenIcon, tone: "text-foreground", label: "Modified" },
  added: { Icon: FilePlusIcon, tone: "text-success", label: "Added" },
  deleted: { Icon: FileMinusIcon, tone: "text-danger", label: "Deleted" },
  renamed: { Icon: FileSymlinkIcon, tone: "text-running", label: "Renamed" },
  untracked: { Icon: FileQuestionIcon, tone: "text-tertiary", label: "Untracked" },
  conflicted: { Icon: AlertTriangleIcon, tone: "text-danger", label: "Conflict" },
};

const CONFLICT_LABELS: Record<WorkspaceUnmergedStatus, string> = {
  DD: "Both deleted",
  AU: "Added by us",
  UD: "Deleted by them",
  UA: "Added by them",
  DU: "Deleted by us",
  AA: "Both added",
  UU: "Both modified",
};

type Load =
  | { state: "loading" }
  | { state: "ready"; data: WorkspaceChanges }
  | { state: "forbidden" }
  | { state: "unsupported" }
  | { state: "error"; message: string; cause: unknown };

function FilePath({ path, stacked }: { path: string; stacked: boolean }): JSX.Element {
  // An untracked nested repository is listed as `dir/`; its name is the dir.
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  const cut = trimmed.lastIndexOf("/");
  const dir = cut === -1 ? "" : trimmed.slice(0, cut + 1);
  const name = cut === -1 ? trimmed : trimmed.slice(cut + 1);
  // Collapsed: the name is the title and the directory its one muted line, so
  // a long path never crowds the name. Expanded (a pinned header) both
  // share a line, the directory giving way first.
  if (stacked) {
    return (
      <span className="flex min-w-0 flex-1 flex-col" title={path}>
        <span className="truncate text-foreground">{name}</span>
        {dir ? <span className="truncate text-note text-tertiary">{dir}</span> : null}
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-1 items-baseline" title={path}>
      {dir ? <span className="min-w-0 truncate text-tertiary">{dir}</span> : null}
      <span className="min-w-0 shrink-0 truncate text-foreground">{name}</span>
    </span>
  );
}

function FileBody({ file, wrap, onAnnotate }: { file: WorkspaceChangedFile; wrap: boolean; onAnnotate?: (line: ReviewLineAnchor) => void }): JSX.Element {
  if (file.binary) return <p className="px-4 py-3 text-note text-tertiary">Binary file</p>;
  if (!file.patch) {
    return (
      <p className="px-4 py-3 text-note text-tertiary">
        {file.patchTruncated ? "Too large to show" : "Nothing to show"}
      </p>
    );
  }
  return (
    <div className="min-w-0">
      <DiffView path={file.path} patch={file.patch} wrap={wrap} onAnnotate={onAnnotate} />
      {file.patchTruncated ? (
        <p className="px-4 py-3 text-note text-tertiary">Cut short</p>
      ) : null}
    </div>
  );
}

function ChangedFile({
  file,
  expanded,
  wrap,
  onToggle,
  onOpenFile,
  onFileNote,
  onLineNote,
}: {
  file: WorkspaceChangedFile;
  expanded: boolean;
  wrap: boolean;
  onToggle: () => void;
  onOpenFile?: () => void;
  onFileNote?: () => void;
  onLineNote?: (line: ReviewLineAnchor) => void;
}): JSX.Element {
  const status = STATUS[file.status];
  const conflictLabel = file.status === "conflicted"
    ? `Conflict${file.unmerged ? ` · ${CONFLICT_LABELS[file.unmerged]}` : ""}`
    : null;
  return (
    <section data-testid="changes-file" data-status={file.status} className="min-w-0">
      <button
        type="button"
        aria-expanded={expanded}
        aria-label={`${conflictLabel ?? status.label} ${file.path}, ${file.additions} added, ${file.deletions} removed`}
        onClick={onToggle}
        className={cn(
          "relative flex min-w-0 items-center text-left outline-none pressable focus-visible:bg-surface-2",
          // A real 44px target does not cover the first line of the diff.
          expanded
            ? "sticky top-0 z-sticky min-h-11 w-full gap-3 bg-background px-4 text-note"
            : "mx-1 min-h-[52px] w-[calc(100%-0.5rem)] gap-3.5 rounded-xl px-3 py-2 text-row",
        )}
      >
        <status.Icon aria-hidden strokeWidth={1.75} className={cn("shrink-0", expanded ? "size-4" : "size-[22px]", status.tone)} />
        <span className="flex min-w-0 flex-1 flex-col">
          <FilePath path={file.path} stacked={!expanded} />
          {!expanded && file.status === "renamed" && file.oldPath ? (
            <span className="truncate text-note text-tertiary">Renamed from {file.oldPath}</span>
          ) : null}
          {conflictLabel ? <span className="text-note text-danger">{conflictLabel}</span> : null}
        </span>
        <span className="text-meta">
          <ChangeCounts added={file.additions} removed={file.deletions} />
        </span>
        <ChevronDownIcon aria-hidden className={cn("size-[18px] shrink-0 text-tertiary transition-transform duration-[var(--dur-fast)] motion-reduce:transition-none", expanded && "rotate-180")} />
      </button>
      {expanded ? (
        <>
          {conflictLabel ? <p className="px-4 py-2 text-note text-tertiary">Run git add once you’ve fixed it.</p> : null}
          {onOpenFile || onFileNote ? (
            <div className="flex flex-wrap gap-3 px-4 pb-3">
              {onOpenFile ? <Button type="button" size="sm" data-testid="changes-open-file" onClick={onOpenFile}><FileTextIcon aria-hidden />Open file</Button> : null}
              {onFileNote ? <Button type="button" size="sm" aria-label="Add note to the file" onClick={onFileNote}><NotebookPenIcon aria-hidden />Add note</Button> : null}
            </div>
          ) : null}
          <FileBody file={file} wrap={wrap} onAnnotate={onLineNote} />
        </>
      ) : null}
    </section>
  );
}

export function ChangesTab({ sessionPath, active }: { sessionPath: string; active: boolean }): JSX.Element {
  const host = useWorkspaceHost();
  const token = readPairingToken();
  const [load, setLoad] = useState<Load>(() => {
    const cached = peekResource<WorkspaceChanges>(token, resourceKeys.changes(sessionPath))?.data;
    return cached ? { state: "ready", data: cached } : { state: "loading" };
  });
  const [refreshing, setRefreshing] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [viewer, setViewer] = useState<{ key: string; path: string } | null>(null);
  const [filter, setFilter] = useState("");
  const [wrap, setWrap] = useState(() => getAppearance().wrapCode);
  const request = useRef<AbortController | null>(null);
  const namespace = getOfflineQueueNamespace();
  const scopeKey = JSON.stringify([namespace, sessionPath]);
  const [saved, setSaved] = useState<{ key: string; notes: ReviewNote[] }>({ key: scopeKey, notes: [] });
  const notes = saved.key === scopeKey ? saved.notes : [];
  const [notesMode, setNotesMode] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ note: ReviewNote; text: string; saved: boolean } | null>(null);
  const [preparing, setPreparing] = useState(false);
  const view = useRef({ sessionPath, namespace, token, host, active });
  view.current = { sessionPath, namespace, token, host, active };
  const current = useCallback(() => {
    const now = view.current;
    return now.sessionPath === sessionPath && now.namespace === namespace && now.token === token
      && now.host === host && now.active && getOfflineQueueNamespace() === namespace && readPairingToken() === token;
  }, [sessionPath, namespace, token, host]);

  useEffect(() => {
    setEditor(null);
    setViewer(null);
    setNoteError(null);
    try { setSaved({ key: scopeKey, notes: readReviewNotes({ namespace, sessionPath }) }); }
    catch (error) { setSaved({ key: scopeKey, notes: [] }); setNoteError(error instanceof Error ? error.message : String(error)); }
  }, [scopeKey, namespace, sessionPath, active, token]);

  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPreparing(false);
    setRefreshing(true);
    try {
      const data = await new DaemonApi(token).getChanges(sessionPath, controller.signal);
      if (request.current !== controller || !current()) return;
      seedResource(token, resourceKeys.changes(sessionPath), data);
      setLoad({ state: "ready", data });
    } catch (error) {
      if (request.current !== controller || !current()) return;
      // A refresh that fails keeps the list it had; only a first read shows
      // the failure in place of the list.
      setLoad((previous) => {
        if (error instanceof ForbiddenError) return { state: "forbidden" };
        // A 404 for anything but the session file is a computer whose
        // omp-pulse predates /api/changes: an upgrade, not a failure.
        const status = (error as { status?: unknown } | null)?.status;
        if (status === 404 && !/session file not found/i.test(String((error as Error).message))) return { state: "unsupported" };
        return previous.state === "ready" ? previous : { state: "error", message: humanizeDaemonError(error), cause: error };
      });
    } finally {
      if (request.current === controller) {
        request.current = null;
        setRefreshing(false);
      }
    }
  }, [sessionPath, token, current]);

  useEffect(() => {
    const cached = peekResource<WorkspaceChanges>(token, resourceKeys.changes(sessionPath))?.data;
    setLoad(cached ? { state: "ready", data: cached } : { state: "loading" });
    setExpanded(new Set());
    setFilter("");
    setRefreshing(false);
    setPreparing(false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [sessionPath, namespace, token]);

  // Every visit re-reads: the agent edits files between looks.
  useEffect(() => {
    if (active) void refresh();
    return () => {
      request.current?.abort();
      request.current = null;
      setRefreshing(false);
      setPreparing(false);
    };
  }, [active, refresh]);

  // A finished turn is when the working tree settles; re-read then if shown.
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    if (!host) return;
    const store = host.controller.getStore();
    let running = selectSessionTurn(store.getState(), sessionPath) === "running";
    return store.subscribe(() => {
      const now = selectSessionTurn(store.getState(), sessionPath) === "running";
      if (running && !now && activeRef.current) void refresh();
      running = now;
    });
  }, [host, sessionPath, refresh]);

  const toggle = (path: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  const openNote = (file: WorkspaceChangedFile, line?: ReviewLineAnchor) => {
    if (!current() || load.state !== "ready" || !load.data.repoRoot) return;
    setNoteError(null);
    setEditor({
      note: {
        id: crypto.randomUUID(), text: "", scope: line ? "line" : "file",
        file: { ...file }, repoRoot: load.data.repoRoot, branch: load.data.branch,
        ...(line ? { line: { ...line } } : {}),
      },
      text: "", saved: false,
    });
  };

  const saveNote = () => {
    if (!editor || !current()) return;
    try {
      const updated = saveReviewNote({ namespace, sessionPath }, { ...editor.note, text: editor.text });
      setSaved({ key: scopeKey, notes: updated });
      setEditor(null);
      setNoteError(null);
    } catch (error) { setNoteError(error instanceof Error ? error.message : String(error)); }
  };

  const removeNote = () => {
    if (!editor || !current()) return;
    try {
      setSaved({ key: scopeKey, notes: removeReviewNote({ namespace, sessionPath }, editor.note.id) });
      setEditor(null);
      setNoteError(null);
    } catch (error) { setNoteError(error instanceof Error ? error.message : String(error)); }
  };

  const prepareReview = async () => {
    if (!host || !current() || preparing || !notes.length) return;
    const receiptScope = host.controller.getReceiptScope();
    const ownsSession = () => current() && receiptScope !== "" && host.controller.getReceiptScope() === receiptScope
      && host.controller.getStore().getState().sessionPath === sessionPath && !host.controller.getStore().getState().authRejected;
    if (!ownsSession()) { setNoteError("Open this chat in Chat before preparing its review."); return; }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPreparing(true);
    setRefreshing(true);
    setNoteError(null);
    try {
      const changes = await new DaemonApi(token).getChanges(sessionPath, controller.signal);
      if (request.current !== controller || !ownsSession()) return;
      setLoad({ state: "ready", data: changes });
      // Read persisted notes again: another view may have changed them.
      const persisted = readReviewNotes({ namespace, sessionPath });
      setSaved({ key: scopeKey, notes: persisted });
      if (!persisted.length) throw new Error("Add a note before preparing a review.");
      const prompt = buildAnnotatedReviewPrompt(persisted, changes);
      if (!ownsSession()) return;
      if (!host.controller.prepareEditorDraft(sessionPath, prompt)) throw new Error("Another chat is open now. Your notes are saved.");
      closePanels();
    } catch (error) {
      if (request.current === controller && ownsSession()) setNoteError(error instanceof Error ? error.message : String(error));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPreparing(false);
        setRefreshing(false);
      }
    }
  };

  let body: JSX.Element;
  if (load.state === "loading") {
    body = (
      <div aria-busy className="-mx-4 flex flex-col" data-testid="changes-loading">
        <RowSkeleton leading />
        <RowSkeleton leading />
        <RowSkeleton leading />
      </div>
    );
  } else if (load.state === "forbidden") {
    body = <Notice tone="warning" action={{ label: "Device access", onClick: () => openSettingsPage("computer") }}>This device can’t view changes.</Notice>;
  } else if (load.state === "unsupported") {
    body = (
      <EmptyState
        icon={<GitCompareIcon />}
        title="Update Pulse to see changes"
        action={{ label: "Update guide", onClick: () => { window.open(isPhoneMode() ? "https://github.com/JulianCodespoti/omp-pulse/blob/main/docs/user/phone-mode.md#getting-the-app-and-updates" : "https://github.com/JulianCodespoti/omp-pulse#on-your-computer", "_blank", "noopener,noreferrer"); } }}
      />
    );
  } else if (load.state === "error") {
    body = (
      <Notice tone="danger" title="Couldn’t load changes" action={errorRecoveryAction(load.cause) ?? (/safe.directory|dubious ownership/i.test(load.cause instanceof Error ? load.cause.message : String(load.cause)) ? { label: "Open terminal", onClick: () => openWorkspace("terminal") } : { label: "Retry", onClick: () => void refresh() })}>
        {load.message}
      </Notice>
    );
  } else if (load.data.notRepo) {
    body = (
      <EmptyState
        icon={<FolderGit2Icon />}
        title="Not a git repository"
      />
    );
  } else if (load.data.files.length === 0) {
    body = <EmptyState icon={<GitCompareIcon />} title="No changes" />;
  } else {
    const { files, repoRoot, cwd } = load.data;
    const needle = filter.trim().toLowerCase();
    const matches = needle ? files.filter(file => file.path.toLowerCase().includes(needle)) : files;
    body = (
      <div className="-mx-4 flex min-w-0 flex-col" data-testid="changes-list">
        {(files.length > 1 || filter) && <SearchField testId="changes-filter" placeholder="Search" className="mx-4 mb-2" value={filter} onChange={setFilter} />}
        {needle && <p role="status" className="px-4 py-2 text-note text-tertiary">{matches.length ? matches.length + " of " + files.length : "No results"}</p>}
        {matches.map((file) => {
          const path = expanded.has(file.path) && active ? changedFilePath(repoRoot, cwd, file) : null;
          return (
            <ChangedFile
              key={file.path} file={file} expanded={expanded.has(file.path)} wrap={wrap} onToggle={() => toggle(file.path)}
              onOpenFile={path ? () => { if (current()) setViewer({ key: scopeKey, path }); } : undefined}
              onFileNote={notesMode && active ? () => openNote(file) : undefined}
              onLineNote={notesMode && active ? (line) => openNote(file, line) : undefined}
            />
          );
        })}
        {load.data.truncated && files.length >= 1000 ? (
          <p className="px-4 py-3 text-note text-tertiary">First 1,000 files</p>
        ) : null}
      </div>
    );
  }

  const ready = load.state === "ready" && !load.data.notRepo ? load.data : null;
  const totals = ready?.files.reduce(
    (sum, file) => ({ additions: sum.additions + file.additions, deletions: sum.deletions + file.deletions }),
    { additions: 0, deletions: 0 },
  );

  const toolbar = (
    <span className="flex items-center gap-3">
      <span className="relative">
        <IconAction
          Icon={NotebookPenIcon}
          label={notes.length ? `Notes (${notes.length})` : "Notes"}
          tone={notesMode ? "accent" : "quiet"}
          aria-pressed={notesMode}
          disabled={!active}
          onClick={() => setNotesMode((value) => !value)}
        />
        {notes.length ? <span aria-hidden className="pointer-events-none absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[0.6875rem] font-medium leading-none tabular-nums text-primary-foreground">{notes.length}</span> : null}
      </span>
      {ready && ready.files.some((file) => !file.binary && file.patch) ? (
        <IconAction Icon={WrapTextIcon} label="Wrap lines" tone={wrap ? "accent" : "quiet"} aria-pressed={wrap} onClick={() => setWrap((value) => !value)} />
      ) : null}
      {refreshing
        ? <span className="flex size-8 items-center justify-center"><Spinner size={16} label="Refreshing changes" /></span>
        : <IconAction Icon={RefreshCwIcon} label="Refresh changes" disabled={!active} onClick={() => void refresh()} />}
    </span>
  );

  return (
    <div data-testid="changes-tab" className="flex min-h-0 flex-1 flex-col">
      <ScrollArea className="min-h-0 flex-1">
        {/* Keyed on the first read only: a refresh keeps the list in place. */}
        <div key={load.state === "loading" ? "loading" : "ready"} className="px-4 pb-6 pt-3 motion-safe:animate-fade-in">
          {ready ? null : <div className="mb-3 flex items-center justify-end gap-1">{toolbar}</div>}
          {ready ? (
            <div data-testid="changes-summary" className="mb-3 flex flex-col gap-2">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-row font-medium text-foreground">
                  {ready.files.length === 0 ? "No changes" : ready.files.length === 1 ? "1 file" : `${ready.files.length} files`}
                </span>
                {toolbar}
              </div>
              <div className="flex min-w-0 items-center gap-3 text-meta">
                <Chip className="shrink" leading={<GitBranchIcon aria-hidden />}>{ready.branch ?? "Detached HEAD"}</Chip>
                {totals && ready.files.length > 1 ? <ChangeCounts added={totals.additions} removed={totals.deletions} /> : null}
              </div>
            </div>
          ) : null}
          {noteError && !editor ? <Notice tone="danger" className="mb-3" action={/open.*(?:session|chat)|reopen this session/i.test(noteError) ? { label: host?.controller.getStore().getState().sessionPath === sessionPath ? "Open chat" : "Choose chat", onClick: () => { if (host?.controller.getStore().getState().sessionPath === sessionPath) closePanels(); else openSwitcher(); } } : errorRecoveryAction(noteError)}>{noteError}</Notice> : null}
          {notesMode ? <p className="pb-3 text-note text-tertiary">Open a file, then tap a line to note it.</p> : null}
          {notes.length ? (
            <RowGroup aria-label="Saved review notes" className="mb-6">
              {notes.map((note) => (
                <Row
                  key={note.id}
                  disabled={!active}
                  leading={<NotebookPenIcon aria-hidden />}
                  title={`${note.file.path} · ${note.scope === "file" ? "File" : `Line ${note.line?.newLine ?? note.line?.oldLine ?? "—"}`}`}
                  subtitle={note.text}
                  trailing={load.state === "ready" && !reviewNoteIsCurrent(note, load.data) ? <Chip tone="warning">Out of date</Chip> : undefined}
                  chevron
                  onClick={() => { setNoteError(null); setEditor({ note, text: note.text, saved: true }); }}
                />
              ))}
            </RowGroup>
          ) : null}
          {body}
        </div>
      </ScrollArea>
      {notes.length ? (
        <div className="shrink-0 px-4 py-3">
          <Button type="button" variant="primary" size="lg" className="w-full" disabled={!active || !host || preparing || refreshing || !ready || notes.some((note) => !reviewNoteIsCurrent(note, ready))} onClick={() => void prepareReview()}>
            {preparing ? "Preparing" : "Prepare review"}
          </Button>
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-2 pt-3 text-note text-tertiary empty:hidden">
            {!host ? "Open a chat first" : ready && notes.some((note) => !reviewNoteIsCurrent(note, ready)) ? "A note’s file has changed" : null}
            {!host ? <Button type="button" size="sm" onClick={openSwitcher}>Choose chat</Button> : ready && notes.some((note) => !reviewNoteIsCurrent(note, ready)) ? <Button type="button" size="sm" onClick={() => { const note = notes.find((note) => !reviewNoteIsCurrent(note, ready)); if (note) setEditor({ note, text: note.text, saved: true }); }}>Open it</Button> : null}
          </div>
        </div>
      ) : null}
      {active && viewer?.key === scopeKey ? (
        <LazyMount open onClose={() => setViewer(null)}>
          <LazyFileViewer open path={viewer.path} sessionPath={sessionPath} onOpenChange={(open) => {
            if (open || !current()) return;
            setViewer(null);
            void refresh();
          }} />
        </LazyMount>
      ) : null}
      <BottomSheet
        open={active && editor !== null}
        onOpenChange={(open) => { if (!open) { setEditor(null); setNoteError(null); } }}
        title={editor?.saved ? "Edit note" : "Add note"}
        description={editor?.note.file.path}
        testId="review-note-editor"
        footer={(
          <div className="flex items-center gap-3">
            {editor?.saved ? <IconAction Icon={Trash2Icon} label="Remove note" onClick={removeNote} /> : null}
            <Button type="button" variant="primary" className="flex-1" disabled={!editor?.text.trim()} onClick={saveNote}>Save</Button>
          </div>
        )}
      >
        {editor ? (
          <div className="space-y-3 pb-4">
            {load.state === "ready" && !reviewNoteIsCurrent(editor.note, load.data) ? <Notice tone="warning">The file has changed since. Remove this note and write it again.</Notice> : null}
            {editor.note.line ? (
              <div className="overflow-x-auto rounded-xl bg-card px-4 py-3 font-mono text-code text-muted-foreground">
                <pre className="whitespace-pre">{editor.note.line.hunkHeader}{"\n"}{editor.note.line.lineText}</pre>
              </div>
            ) : null}
            <NoticeDetails summary="Diff"><FileBody file={editor.note.file} wrap={wrap} /></NoticeDetails>
            <Textarea aria-label="Note" placeholder="Note" value={editor.text} onChange={(event) => setEditor({ ...editor, text: event.target.value })} className="min-h-32" />
            {noteError ? <Notice tone="danger">{noteError}</Notice> : null}
          </div>
        ) : null}
      </BottomSheet>
    </div>
  );
}
