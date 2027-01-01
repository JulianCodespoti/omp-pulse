import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { DownloadIcon, FileIcon, GlobeIcon, LoaderCircleIcon, PencilIcon, Share2Icon } from "lucide-react";

import { FileSubject } from "@/app/comments/comment-host";
import { PassageComments } from "@/app/comments/PassageComments";
import { showToast } from "@/app/Notices";
import { CopyButton } from "@/app/parts/CopyButton";
import { PROSE } from "@/app/parts/prose";
import { IconAction } from "@/app/ui/IconAction";
import { Notice } from "@/app/ui/Notice";
import { EmptyState } from "@/app/ui/EmptyState";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { readPairingToken } from "@/platform/browser-storage";
import { fileSaveMode, saveBlob } from "@/platform/native-shell";
import { drawnFromBytes, fileExtension, fileKind } from "@/domain/file-kind";
import { editorText, fileText } from "@/domain/file-line-endings";
import { useFileDraft } from "@/runtime/file-draft";
import { DaemonApi, FileConflictError } from "@/runtime/rpc-client";
import type { FileContent } from "@/runtime/api-types";
import { fetchRawFile, RawFileError } from "@/runtime/raw-file";
import type { BundledLanguage } from "shiki";
import { EXTENSION_GRAMMAR, languageName, LINE_BREAK, SyntaxLine, useHighlightedTokens } from "../parts/SyntaxLine";
import { BottomSheet, SheetLoading } from "@/app/ui/Sheet";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { LazyMount } from "@/app/ui/LazyMount";
import { retryableLazy } from "@/app/ui/retryable-lazy";
import { DocumentFolder, isSessionResource, LazyPagePreviewSheet, SessionResources } from "@/app/parts/SessionResources";
import { SvgPreview } from "@/app/parts/SvgPreview";
import { Segmented } from "@/app/ui/Segmented";
import { MessageResponse } from "@/components/ai-elements/message";

import { fileIcon } from "./file-icon";
import { formatBytes } from "./format";
import { RichFileView } from "./viewers/RichFileView";
import { parseCsv } from "./viewers/sheet-data";
import { SheetGrid } from "./viewers/SheetView";

type FileViewerProps = {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  path: string | null;
  sessionPath?: string | null;
};

// One block per line so a soft-wrapped line keeps a hanging indent under its
// number. The number is a CSS counter on ::before: generated content is not
// selectable, not copied and not in textContent, so selecting or copying the
// file never picks up the gutter.
const LINE_CLASS =
  "block pl-[var(--gutter)] [text-indent:calc(var(--gutter)*-1)] [counter-increment:line] before:mr-[2ch] before:inline-block before:w-[calc(var(--gutter)-2ch)] before:select-none before:text-right before:text-tertiary before:tabular-nums before:[text-indent:0] before:content-[counter(line)]";
function FileCode({ content, language }: { content: string; language: BundledLanguage | null }) {
  const tokens = useHighlightedTokens(content, language);
  const lines = useMemo(() => content.split(LINE_BREAK), [content]);
  // A final newline ends the last line; it does not open another numbered one.
  const trailingBreak = lines.length > 1 && lines[lines.length - 1] === "";
  const count = trailingBreak ? lines.length - 1 : lines.length;
  const coloured = tokens && tokens.length === lines.length ? tokens : null;
  return (
    <pre
      data-testid="file-content"
      style={{ "--gutter": `${String(count).length + 2}ch` } as CSSProperties}
      className="whitespace-pre-wrap break-words rounded-xl bg-card px-4 py-3 font-mono text-code text-foreground [counter-reset:line] [overflow-wrap:anywhere]"
    >
      <code>
        {Array.from({ length: count }, (_, index) => (
          <span key={index} className={LINE_CLASS}>
            {coloured
              ? <SyntaxLine tokens={coloured[index]} />
              : lines[index]}
            {index < count - 1 || trailingBreak ? "\n" : ""}
          </span>
        ))}
      </code>
    </pre>
  );
}

const VIEWS = [
  { value: "preview", label: "Preview" },
  { value: "source", label: "Source" },
] as const;

/** A text file that also has a drawn form: that form first, its text one tap away. */
function PreviewOrSource({ label, testId, source, sourceFirst = false, children }: {
  label: string;
  testId: string;
  source: ReactNode;
  sourceFirst?: boolean;
  children: ReactNode;
}) {
  const [view, setView] = useState<"preview" | "source">(sourceFirst ? "source" : "preview");
  return (
    <div className="space-y-3">
      <Segmented size="compact" aria-label={label} options={VIEWS} value={view} onChange={setView} className="w-48" testId={testId} />
      {view === "preview" ? children : source}
    </div>
  );
}

/**
 * An .svg file. Always an image (see SvgPreview), never inline markup. A file
 * that cannot be drawn says why and shows the text instead; a truncated one is
 * never drawn from its prefix.
 */
function SvgFileView({ name, content, truncated }: { name: string; content: string; truncated: boolean }) {
  const source = <FileCode content={content} language={EXTENSION_GRAMMAR.get("svg") ?? null} />;
  return (
    <PreviewOrSource label="SVG view" testId="file-svg-toggle" source={source}>
      <SvgPreview
        source={content}
        alt={name}
        truncated={truncated}
        testId="file-svg-preview"
        subject={useContext(FileSubject)}
        fallback={(message) => (
          <>
            <Notice tone="warning" testId="file-svg-unavailable">{message}</Notice>
            {source}
          </>
        )}
      />
    </PreviewOrSource>
  );
}

/** Markdown past this is a log or a data dump; formatting all of it holds the phone's main thread for seconds. */
const MARKDOWN_PREVIEW_CHARS = 256 * 1024;
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * A Markdown file as a page. Its links and pictures are relative to its own
 * folder, not to the chat's, and open over it. Front matter is settings, not
 * prose: parsed as Markdown it became a giant heading.
 */
function MarkdownFileView({ path, content, sessionPath }: { path: string; content: string; sessionPath: string | null }) {
  const settings = FRONT_MATTER.exec(content)?.[0] ?? "";
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  // A plan the chat saved (`local://PLAN.md`) lives in no project folder; its links mean the project's.
  const folder = slash < 0 || isSessionResource(path) ? "" : path.slice(0, slash + 1);
  return (
    <PreviewOrSource
      label="Markdown view"
      testId="file-markdown-toggle"
      sourceFirst={content.length > MARKDOWN_PREVIEW_CHARS}
      source={<FileCode content={content} language={EXTENSION_GRAMMAR.get("md") ?? null} />}
    >
      <PassageComments>
        <div data-testid="file-markdown" className={`${PROSE} select-text`}>
          <DocumentFolder value={folder}>
            <SessionResources sessionPath={sessionPath}>
              <MessageResponse className="max-w-full" eager readableTables>{content.slice(settings.length)}</MessageResponse>
            </SessionResources>
          </DocumentFolder>
        </div>
      </PassageComments>
    </PreviewOrSource>
  );
}

function CsvFileView({ content, truncated }: { content: string; truncated: boolean }) {
  const data = useMemo(() => parseCsv(content, truncated), [content, truncated]);
  return (
    <PreviewOrSource label="Table view" testId="file-table-toggle" source={<FileCode content={content} language={null} />}>
      <SheetGrid data={data} />
    </PreviewOrSource>
  );
}

// Like the other binary readers, load this chunk only for its file kind, not on every visit to Files.
const ModelView = retryableLazy(async () => ({ default: (await import("./viewers/ModelView")).ModelView }));

export function FileViewer(props: FileViewerProps) {
  const { path, sessionPath, open, onOpenChange } = props;
  // The model owns the whole screen. Never start the sheet's text read or restore an ASCII STL as an edit.
  if (path && sessionPath && fileKind(path) === "model") {
    return (
      <LazyMount open={open} onClose={() => onOpenChange(false)}>
        <ModelView key={JSON.stringify([sessionPath, path])} session={sessionPath} path={path} open={open} onOpenChange={onOpenChange} />
      </LazyMount>
    );
  }
  return <FileSheet {...props} />;
}

function FileSheet({ open, onOpenChange, path, sessionPath }: FileViewerProps) {
  const resolvedSession = sessionPath ?? null;
  const filePath = path ?? "";
  const readOnly = isSessionResource(filePath);
  const { draft: retainedDraft, update: retainDraft, discard: discardDraft, acknowledge: acknowledgeDraft, acknowledged, acknowledgementKey, beginRead, storageError } = useFileDraft(readOnly ? null : resolvedSession, readOnly ? "" : filePath);
  const retainedDraftRef = useRef(retainedDraft);
  retainedDraftRef.current = retainedDraft;
  const lastAcknowledgement = useRef(acknowledgementKey);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [data, setData] = useState<FileContent | null>(null);
  const [downloading, setDownloading] = useState(false);
  const downloadGeneration = useRef(0);
  const downloadPending = useRef(false);
  useLayoutEffect(() => {
    downloadGeneration.current++;
    downloadPending.current = false;
    setDownloading(false);
    return () => { downloadGeneration.current++; downloadPending.current = false; };
  }, [open, filePath, resolvedSession]);

  // The retained baseline travels with the draft and is enforced by POST.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const visibleDraft = useMemo(() => editorText(draft), [draft]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [saveConflict, setSaveConflict] = useState(false);
  const [saved, setSaved] = useState(false);
  const baselineRef = useRef<string>("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const readGeneration = useRef(0);
  const saveGeneration = useRef(0);
  const savePending = useRef(false);
  const savedTimer = useRef<number | null>(null);
  const draftRef = useRef(draft);
  const viewRef = useRef({ open, filePath, resolvedSession });
  viewRef.current = { open, filePath, resolvedSession };
  draftRef.current = draft;
  const updateDraft = useCallback((value: string) => {
    draftRef.current = value;
    setDraft(value);
  }, []);
  const cancelSave = useCallback(() => {
    saveGeneration.current++;
    savePending.current = false;
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
    savedTimer.current = null;
    setSaving(false);
  }, []);
  useLayoutEffect(() => {
    readGeneration.current++;
    cancelSave();
    setData(null);
    setEditing(false);
    setSaved(false);
    setSaveError(null);
    setSaveConflict(false);
    setError(null);
    setLoading(Boolean(open && filePath && resolvedSession));
    return () => { readGeneration.current++; cancelSave(); };
  }, [open, filePath, resolvedSession, cancelSave]);

  const load = useCallback(async () => {
    if (!open || !filePath || !resolvedSession) return;
    const generation = ++readGeneration.current;
    const finishRead = beginRead();
    const current = () => generation === readGeneration.current && viewRef.current.open && viewRef.current.filePath === filePath && viewRef.current.resolvedSession === resolvedSession;
    cancelSave();
    setLoading(true);
    setError(null);
    setData(null);
    setEditing(false);
    setSaveError(null);
    setSaveConflict(false);
    setSaved(false);
    try {
      const api = new DaemonApi(readPairingToken());
      const res = await api.readFile(resolvedSession, filePath);
      if (!current()) return;
      if (readOnly) {
        setData(res);
      } else {
        const restored = finishRead(res.content ?? "");
        setData({ ...res, content: restored.content });
        // A retained edit owns its original baseline, not the latest disk fetch.
        baselineRef.current = restored.draft?.baseline ?? restored.content;
        updateDraft(restored.draft?.content ?? restored.content);
        setEditing(Boolean(restored.draft && !res.binary && !res.truncated));
        if (restored.draft && restored.draft.baseline !== restored.content) {
          setSaveConflict(true);
          setSaveError(humanizeDaemonError(new FileConflictError()));
        }
      }
    } catch (e) {
      if (current()) setError(e);
    } finally {
      if (current()) setLoading(false);
    }
  }, [open, filePath, resolvedSession, readOnly, cancelSave, updateDraft, beginRead]);

  useEffect(() => {
    if (!open) {
      setError(null);
      setData(null);
      setEditing(false);
      setSaveError(null);
      setSaved(false);
      return;
    }
    void load();
  }, [open, load]);

  useEffect(() => {
    if (retainedDraft && editing) {
      baselineRef.current = retainedDraft.baseline;
      updateDraft(retainedDraft.content);
    }
    if (lastAcknowledgement.current === acknowledgementKey) return;
    lastAcknowledgement.current = acknowledgementKey;
    if (!acknowledged || !open || loading || !data) return;
    baselineRef.current = retainedDraft?.baseline ?? acknowledged.content;
    setData((previous) => previous ? { ...previous, content: acknowledged.content, size: new Blob([acknowledged.content]).size } : previous);
    if (!retainedDraft) {
      updateDraft(acknowledged.content);
      setEditing(false);
    }
  }, [retainedDraft, acknowledgementKey, acknowledged, open, loading, data, editing, updateDraft]);

  // Place the caret before the first tap. A delayed focus moved the rest
  // of a quick edit to the end of the file halfway through typing.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!editing || !el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editing]);

  const fileName = data?.name ?? filePath.split("/").pop() ?? filePath;
  const kind = fileKind(fileName);
  const subject = useMemo(() => (resolvedSession && filePath
    ? { session: resolvedSession, key: filePath, path: filePath, name: fileName }
    : null), [resolvedSession, filePath, fileName]);
  // A PDF can start as text, but its bytes belong to the reader, never to the editor.
  const drawn = drawnFromBytes(kind);
  const isEditable = Boolean(!readOnly && data && !data.readOnly && !data.binary && !data.truncated && !drawn);

  const handleStartEdit = useCallback(() => {
    if (!data || !isEditable) return;
    cancelSave();
    const retained = retainedDraftRef.current;
    baselineRef.current = retained?.baseline ?? data.content ?? "";
    updateDraft(retained?.content ?? data.content ?? "");
    setSaveError(null);
    setSaveConflict(false);
    setSaved(false);
    setEditing(true);
  }, [data, isEditable, cancelSave, updateDraft]);

  const handleCancel = useCallback(() => {
    cancelSave();
    discardDraft();
    setEditing(false);
    updateDraft(baselineRef.current);
    setSaveError(null);
    setSaveConflict(false);
    setSaved(false);
    setSaving(false);
  }, [cancelSave, updateDraft, discardDraft]);

  const handleSave = useCallback(async () => {
    if (!open || !resolvedSession || !filePath || savePending.current) return;
    // binary/truncated must stay read-only — viewer already badges them
    if (!isEditable) {
      setSaveError("This file can’t be edited");
      return;
    }
    const submitted = draftRef.current;
    if (new Blob([submitted]).size > 1_048_576) {
      setSaveError("File is too large. The limit is 1 MB.");
      return;
    }
    const baseline = baselineRef.current;
    const submittedDraft = retainedDraftRef.current;
    const generation = ++saveGeneration.current;
    savePending.current = true;
    const current = () => generation === saveGeneration.current && viewRef.current.open && viewRef.current.filePath === filePath && viewRef.current.resolvedSession === resolvedSession;
    if (savedTimer.current !== null) window.clearTimeout(savedTimer.current);
    savedTimer.current = null;
    setSaving(true);
    setSaveError(null);
    setSaveConflict(false);
    setSaved(false);
    try {
      const api = new DaemonApi(readPairingToken());
      // Early feedback avoids submitting a known conflict, but only the
      // server-side precondition protects the gap between this GET and POST.
      await api.verifyFileBaseline(resolvedSession, filePath, baseline);
      if (!current()) return;
      await api.writeFile(resolvedSession, filePath, submitted, baseline);
      // Acknowledge even after dismissal: cleanup belongs to the submitted
      // draft, not whichever view is mounted when the server replies.
      acknowledgeDraft(submittedDraft ? { ...submittedDraft, content: submitted, baseline } : null);
      if (!current()) return;
      baselineRef.current = submitted;
      setData((prev) => (prev ? { ...prev, content: submitted, size: new Blob([submitted]).size } : prev));
      // The acknowledged snapshot is saved; typing since that snapshot is not.
      if (draftRef.current === submitted) {
        setEditing(false);
        setSaved(true);
        savedTimer.current = window.setTimeout(() => {
          savedTimer.current = null;
          if (current()) setSaved(false);
        }, 2200);
      }
    } catch (e) {
      if (current()) {
        setSaveError(e);
        setSaveConflict(e instanceof FileConflictError);
      }
    } finally {
      if (current()) { savePending.current = false; setSaving(false); }
    }
  }, [open, resolvedSession, filePath, isEditable, acknowledgeDraft]);

  const handleReload = useCallback(() => {
    discardDraft();
    setEditing(false);
    setSaveError(null);
    setSaveConflict(false);
    setSaved(false);
    void load();
  }, [load, discardDraft]);

  // The Android shell cannot save blob: anchors; there the only working save
  // path is the share sheet, and with no file share we offer nothing.
  const saveMode = fileSaveMode(fileName || "download");

  const handleDownload = useCallback(async () => {
    if (!open || !filePath || !resolvedSession || downloadPending.current) return;
    const generation = ++downloadGeneration.current;
    const current = () => generation === downloadGeneration.current;
    downloadPending.current = true;
    setDownloading(true);
    try {
      const blob = await fetchRawFile(resolvedSession, filePath);
      if (!current()) return;
      await saveBlob(blob, fileName || "download");
    } catch (error) {
      if (current()) {
        showToast(
          error instanceof RawFileError && error.status === 413 ? "This file is over 64 MB, too big to send to this device."
          : saveMode === "share"
            ? "Couldn't share this file. Check the connection and try again."
            : "Couldn't download this file. Check the connection and try again.",
          "warn",
        );
      }
    } finally {
      if (current()) {
        downloadPending.current = false;
        setDownloading(false);
      }
    }
  }, [open, filePath, resolvedSession, fileName, saveMode]);

  // Size and kind live in the sheet description, so nothing stacks above the code.
  const ext = fileExtension(fileName);
  const [preview, setPreview] = useState<{ session: string; target: { kind: "file"; path: string; label: string } } | null>(null);
  useLayoutEffect(() => { setPreview(null); }, [open, filePath, resolvedSession]);
  const canPreview = !readOnly && (ext === "html" || ext === "htm")
    && filePath.split("/").every(part => part && !part.startsWith(".") && !/[\\:\0]/.test(part));
  const type = ext ? (languageName(ext) ?? ext.toUpperCase()) : "";
  const description = data
    ? [formatBytes(data.size), readOnly ? "Read-only" : "", drawn || !data.binary ? type : "Binary", data.readOnly && !readOnly ? "Read-only" : ""].filter(Boolean).join(" · ")
    : undefined;
  // The header's Download, offered again where the reader is looking: under a
  // truncated preview and in place of a binary file's body.
  const DownloadActionIcon = saveMode === "share" ? Share2Icon : DownloadIcon;
  const downloadAction = filePath && resolvedSession && saveMode
    ? { label: saveMode === "share" ? "Share" : "Download", onClick: () => void handleDownload() }
    : undefined;
  const KindIcon = fileIcon(fileName);

  const canEdit = Boolean(isEditable && data?.content !== undefined);

  let body: React.ReactNode;
  if (loading) body = <SheetLoading label="Loading…" />;
  else if (error) body = <Notice tone="danger" action={errorRecoveryAction(error) ?? { label: "Retry", onClick: () => void load() }}>{humanizeDaemonError(error)}</Notice>;
  else if (!data) body = <EmptyState icon={<FileIcon />} title="No file selected" />;
  else if (drawn && resolvedSession)
    body = <RichFileView session={resolvedSession} path={filePath} name={fileName} kind={kind} elsewhere={downloadAction} />;
  else if (data.binary)
    body = (
      <EmptyState
        icon={<KindIcon />}
        title="Binary file"
        action={downloadAction}
      />
    );
  else if (editing)
    body = (
      <div className="space-y-3">
        <Textarea
          ref={textareaRef}
          value={visibleDraft}
          onChange={(e) => {
            const previous = draftRef.current;
            const raw = fileText(/[\r\n]/.test(previous) ? previous : baselineRef.current, e.target.value);
            updateDraft(raw);
            retainDraft(raw, baselineRef.current);
            if (saveError && !saveConflict) setSaveError(null);
            if (saved) setSaved(false);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
              // IME Escape belongs to the candidate UI, not this edit or its sheet.
              if (e.key === "Escape") e.stopPropagation();
              return;
            }
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              if (!e.repeat && !saving) void handleSave();
            }
            if (e.key === "Escape") {
              e.preventDefault();
              if (e.repeat) {
                e.stopPropagation();
                return;
              }
              // Escape dismisses the sheet; only the explicit Cancel action discards.
              cancelSave();
              setEditing(false);
            }
          }}
          // The sheet handles touchstart natively, before React can stop it.
          // Keep gestures in the editor even at the top of the sheet.
          data-swipe-ignore
          rows={14}
          spellCheck={false}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          wrap="soft"
          enterKeyHint="enter"
          data-testid="file-editor"
          className="field-sizing-fixed h-[min(45dvh,24rem)] min-h-0 w-full resize-none overflow-y-auto font-mono text-code md:text-code tabular-nums"
          placeholder="Edit file…"
          aria-label="File editor"
        />
        {saveError ? (
          <Notice tone="danger" action={errorRecoveryAction(saveError)}>{humanizeDaemonError(saveError)}</Notice>
        ) : null}
        {saveConflict ? (
          <Button variant="secondary" className="w-full tabular-nums" onClick={handleReload} aria-label="Discard draft and reload">
            Discard draft and reload
          </Button>
        ) : null}
      </div>
    );
  else
    body = (
      <div className="space-y-3">
        {saved || saveError ? (
          <p role={saveError ? "alert" : "status"} className={saveError ? "text-note text-danger" : "text-note text-tertiary"}>
            {saveError ? humanizeDaemonError(saveError) : "Saved"}
          </p>
        ) : null}
        {canPreview && resolvedSession ? (
          <Button variant="secondary" className="w-full" data-testid="file-preview-page"
            onClick={() => setPreview({ session: resolvedSession, target: { kind: "file", path: filePath, label: fileName } })}>
            <GlobeIcon aria-hidden />
            Preview page
          </Button>
        ) : null}
        {ext === "svg"
          ? <SvgFileView name={fileName} content={data.content ?? ""} truncated={data.truncated} />
          : kind === "markdown" ? <MarkdownFileView path={filePath} content={data.content ?? ""} sessionPath={resolvedSession} />
          : kind === "table" ? <CsvFileView content={data.content ?? ""} truncated={data.truncated} />
          // Source is shown as text, never through markdown: a file that contains
          // a ``` fence would otherwise break out and render as prose. Soft-wrapped
          // so nothing is cut off at the right edge of a phone.
          : <FileCode content={data.content ?? ""} language={EXTENSION_GRAMMAR.get(ext) ?? null} />}
        {data.truncated ? (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-note text-tertiary">
            <span>The first 1 MB</span>
            {downloadAction ? (
              <Button variant="secondary" size="sm" onClick={downloadAction.onClick} disabled={downloading}>
                <DownloadActionIcon aria-hidden />
                {downloadAction.label}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    );

  // Keep actions outside the scrolling body so long files cannot push them
  // off-screen. Match the editor body guards; never keep edit actions in a stale view.
  const editorFooter = open && !loading && !error && data && !data.binary && editing ? (
    <div className="flex gap-3">
      <Button variant="secondary" className="flex-1" onClick={handleCancel} disabled={saving} aria-label="Cancel edit" title="Discard changes">
        Cancel
      </Button>
      <Button
        variant="primary"
        className="flex-1"
        onClick={() => void handleSave()}
        disabled={saving}
        aria-label={saving ? "Saving file" : "Save file"}
        data-testid="file-save" title="Save file (⌘/Ctrl+Enter)"
      >
        {saving ? "Saving…" : "Save"}
      </Button>
    </div>
  ) : undefined;

  // Save lives only in the editor footer next to Cancel (sheets-2); Copy and
  // Download (Share in the Android shell, which cannot save blob: anchors; with
  // no file share there is nothing) are icon buttons, once, in the header.
  // Draft copy never changes save state.
  const headerActions =
    open && !loading && data ? (
      <span className="flex items-center gap-3">
        {canEdit && !editing ? <IconAction Icon={PencilIcon} label="Edit file" data-testid="file-edit" onClick={handleStartEdit} /> : null}
        {!data.binary && !drawn ? (
          <CopyButton
            key={JSON.stringify([resolvedSession, filePath, editing])}
            text={editing ? draft : data.content}
            label={editing ? "Copy draft" : data.truncated ? "Copy file preview" : "Copy file content"}
          />
        ) : null}
        {!editing && filePath && resolvedSession && saveMode ? (
          // One button throughout, so that focus stays on it.
          <IconAction
            Icon={downloading ? LoaderCircleIcon : DownloadActionIcon}
            label={saveMode === "share" ? (downloading ? "Sharing file" : "Share file") : downloading ? "Downloading file" : "Download file"}
            aria-busy={downloading}
            disabled={downloading}
            className={downloading ? "motion-safe:[&_svg]:animate-spin" : undefined}
            onClick={handleDownload}
          />
        ) : null}
      </span>
    ) : undefined;

  return (
    // Clearing data on dismissal must not replace the page with "No file
    // selected" while it is sliding out. Release editors and nested pages.
    <BottomSheet open={open} keepRowsOnExit={!editing && !preview} onOpenChange={(value) => {
      if (!value) {
        readGeneration.current++;
        downloadGeneration.current++;
        downloadPending.current = false;
        cancelSave();
      }
      onOpenChange(value);
    }} title={fileName || "File"} description={description} headerActions={headerActions} footer={editorFooter}>
      {storageError ? <Notice tone="warning" className="mb-3">{storageError}</Notice> : null}
      <FileSubject value={subject}>{body}</FileSubject>
      {open && preview && preview.session === resolvedSession && preview.target.path === filePath ? (
        <LazyMount open onClose={() => setPreview(null)}>
          <LazyPagePreviewSheet open target={preview.target} sessionPath={preview.session}
            onOpenChange={(next) => { if (!next) setPreview(null); }} />
        </LazyMount>
      ) : null}
    </BottomSheet>
  );
}
