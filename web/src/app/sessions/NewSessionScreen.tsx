import {
  ArrowUpIcon,
  CheckIcon,
  ChevronRightIcon,
  FileTextIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderOpenIcon,
  MenuIcon,
  MessageSquareTextIcon,
  MonitorIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { Fragment, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent, type KeyboardEvent, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

import { DIRP_HOME_KEY, DIRP_LAST_KEY, readPairingToken, readBrowserPreference as readStorage, writeBrowserPreference as writeStorage } from "../../platform/browser-storage";
import { haptic } from "../../platform/haptic";
import { onReturn, readShared, share } from "../../platform/shared";
import { projectName, recentProjects, type RecentProject } from "../../domain/recent-projects";
import type { OmpSessionSummary } from "../../domain/protocol";
import { insertSkill } from "../../domain/skill-insertion";
import { leadsWithCommand, routeComposerText, slashCommandName } from "../../domain/composer-route";
import type { BrowseResult } from "../../runtime/api-types";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import { DaemonApi, startSession, StartSessionError } from "../../runtime/rpc-client";
import { getImages, getQueued, sameDraftAttachments } from "../../runtime/offline-queue";
import { acknowledgeNativeSave, NativeOutboxError } from "../../runtime/native-outbox";
import { newChatName, type NewChatStart } from "../../runtime/new-chat-name";
import { startVisibleInterval } from "../../runtime/visible-interval";
import { getAttachmentDraft } from "../../runtime/attachment-draft";
import { draftSpeedForCatalogue, getNewSessionDraft, NEW_SESSION_DRAFT_PATH, readLastSessionChoice, rememberLastSessionChoice, type DraftModelChoice } from "../../runtime/new-session-draft";
import { useBackLayer } from "../back-layer";
import { CommandPalette } from "../commands/CommandPalette";
import { buildComposerCommands, LIVE_COMMAND, normalizeRawCommands, type OmpCommand } from "../commands/command-registry";
import type { CommandSelection } from "../commands/palette";
import { AttachmentStrip } from "../composer/AttachmentStrip";
import { COMPOSER_CARD_CLASS } from "../composer/composer-card";
import { useDeviceContext } from "../composer/DeviceContext";
import { withDeviceContext } from "../../platform/device-context";
import { ComposerPlusMenu } from "../composer/ComposerPlusMenu";
import { DictationBar } from "../composer/DictationBar";
import { HistorySheet } from "../composer/HistorySheet";
import { recordPromptHistory } from "../composer/prompt-history-store";
import { SkillPicker } from "../composer/SkillPicker";
import { voiceReviewReason } from "../../domain/composer-route";
import { dictatedText } from "../../domain/voice-intent";
import { saveVoiceRecovery, VoiceRecovery } from "../composer/VoiceRecovery";
import { getDraftNamespace, restoredDraftText } from "../composer/use-draft";
import { VoiceButton } from "../composer/VoiceButton";
import { useDictation } from "../composer/use-dictation";
import { isPdfFile, isTextAttachableFile, pdfProblem, readTextFiles } from "../composer/file-intake";
import { intakeFiles, MAX_IMAGES } from "../composer/image-intake";
import { RunOnSwitcher } from "../RunOnSwitcher";
import { activeTime, relativeTime, sessionTitle } from "../session-format";
import { sessionStatus } from "../session-status";
import { useStoreValue } from "../store-hooks";
import { Chip } from "../ui/Chip";
import { EmptyState } from "../ui/EmptyState";
import { LinkBanner } from "../ui/LinkBanner";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { errorRecoveryAction } from "../ui/error-recovery";
import { DictationNotice } from "../composer/DictationNotice";
import { Row, RowGroup, RowSkeleton } from "../ui/Row";
import { StatusDot, StatusRing } from "../ui/Status";
import { SUGGESTIONS, SuggestionPill } from "../chat/EmptyChatHero";
import { compareWorking } from "../nav/other-chats";
import { openSwitcher } from "../nav/panels";
import { ScreenActivityContext } from "../nav/screen-activity";
import { NeedsYouDot } from "./NeedsYouDot";
import { BottomSheet, SheetBack, SheetSearch } from "../ui/Sheet";
import { ModelPicker, modelKey, rememberRecentModel, useModelCatalogue } from "./ModelPicker";
import { HeaderModelButton } from "../composer/ComposerChips";
import { levelAfterModelSwitch } from "./thinking-levels";


/** Windows daemons answer with backslash paths; everything else uses `/`. */
function separatorOf(path: string): string {
  return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

function baseName(path: string): string {
  const sep = separatorOf(path);
  const trimmed = path.length > 1 ? path.replace(sep === "/" ? /\/+$/ : /\\+$/, "") : path;
  return trimmed.slice(trimmed.lastIndexOf(sep) + 1) || trimmed;
}

/** The menu that the chip triggers has the tap. */
const noop = () => {};

/** The last three segments of a project path, for telling equally named projects apart. */
function pathTail(path: string): string {
  const sep = separatorOf(path);
  const segments = path.split(sep).filter(Boolean);
  return segments.length > 3 ? `…${sep}${segments.slice(-3).join(sep)}` : path;
}

type Crumb = { label: string; path: string };

/**
 * Breadcrumbs from the home folder down to `path`. The daemon only browses
 * under home, so ancestors above it are never offered. Before home is known
 * (an old install that remembered a deep folder) the parent the daemon
 * reported is the one safe step up.
 */
function crumbsFor(path: string, home: string | null, parent: string | null): Crumb[] {
  const sep = separatorOf(path);
  if (home && (path === home || path.startsWith(home.endsWith(sep) ? home : home + sep))) {
    const crumbs: Crumb[] = [{ label: "Home", path: home }];
    let at = home;
    for (const segment of path.slice(home.length).split(sep).filter(Boolean)) {
      at = at.endsWith(sep) ? at + segment : at + sep + segment;
      crumbs.push({ label: segment, path: at });
    }
    return crumbs;
  }
  const own = { label: baseName(path), path };
  return parent ? [{ label: baseName(parent), path: parent }, own] : [own];
}

function folderError(e: unknown): string {
  // The breadcrumbs already say which folder; drop a trailing path from the
  // daemon wording instead of repeating it.
  return humanizeDaemonError(e).replace(/\s+(?:reading\s+)?[\\/]\S*$/, "").replace(/([^.])$/, "$1.");
}

/**
 * Folder browser: the "Other folder…" step of the project sheet, as the parts
 * the sheet slots into its header, body and footer. Every browse bumps a
 * generation so a slower answer can never replace a newer folder, the
 * remembered destination, or the "Use this folder" state; closing and
 * unmounting bump it too.
 */
function useFolderBrowser({ active, onUse, onBack }: { active: boolean; onUse: (path: string) => void; onBack: (() => void) | null }) {
  const [data, setData] = useState<BrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // The folder that failed to list, so the error state can still retry it and
  // offer its breadcrumbs.
  const [failedPath, setFailedPath] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [home, setHome] = useState<string | null>(() => readStorage(DIRP_HOME_KEY));
  const generation = useRef(0);
  const crumbRail = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    generation.current++;
    return () => { generation.current++; };
  }, [active]);

  const load = useCallback(async (path: string | null, isRememberedFallback: boolean) => {
    const current = ++generation.current;
    const isCurrent = () => current === generation.current;
    const accept = (res: BrowseResult) => {
      writeStorage(DIRP_LAST_KEY, res.path || null);
      if (res.parent === null && res.path) {
        writeStorage(DIRP_HOME_KEY, res.path);
        setHome(res.path);
      }
      setData(res);
      setFilter("");
    };
    setLoading(true);
    setError(null);
    setFailedPath(null);
    const api = new DaemonApi(readPairingToken());
    try {
      const res = await api.browse(path ?? undefined);
      if (isCurrent()) accept(res);
    } catch (e: unknown) {
      if (!isCurrent()) return;
      if (!isRememberedFallback) {
        setError(e);
        setFailedPath(path);
        return;
      }
      // The remembered folder is gone or unreadable: start over at home.
      writeStorage(DIRP_LAST_KEY, null);
      try {
        const res = await api.browse(undefined);
        if (isCurrent()) accept(res);
      } catch (e2: unknown) {
        if (isCurrent()) setError(e2);
      }
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    setData(null);
    setError(null);
    setFilter("");
    const stored = readStorage(DIRP_LAST_KEY);
    void load(stored, !!stored);
  }, [active, load]);

  useEffect(() => {
    // Keep the current folder (the last crumb) in view on deep paths.
    const rail = crumbRail.current;
    if (rail) rail.scrollLeft = rail.scrollWidth;
  }, [data?.path, failedPath]);

  const dirs = useMemo(() => {
    const all = data?.dirs ?? [];
    const query = filter.trim().toLowerCase();
    return query ? all.filter((dir) => dir.name.toLowerCase().includes(query)) : all;
  }, [data?.dirs, filter]);

  const shownPath = failedPath ?? data?.path ?? null;
  const crumbs = shownPath ? crumbsFor(shownPath, home, failedPath ? null : data?.parent ?? null) : [];

  // The crumb rail and filter keep their place while a folder loads (a
  // skeleton crumb, a disabled field), so the rows never jump when it lands.
  const subHeader = (
    <div className="space-y-2 px-4 pb-3">
      <div ref={crumbRail} className="no-scrollbar -mx-2 flex items-center overflow-x-auto" aria-label="Folder path">
        {crumbs.length === 0 ? (
          <span aria-hidden className="flex min-h-11 items-center px-2"><span className="h-3 w-24 rounded-sm bg-surface-2" /></span>
        ) : null}
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1;
          return (
            <Fragment key={crumb.path}>
              {index > 0 ? <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" /> : null}
              {last ? (
                <span data-testid="folder-crumb-current" aria-current="location" className="flex min-h-11 shrink-0 items-center px-2 text-ui font-medium text-foreground">{crumb.label}</span>
              ) : (
                <button
                  type="button"
                  data-testid="folder-crumb"
                  aria-label={`Open ${crumb.path}`}
                  onClick={() => void load(crumb.path, false)}
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md px-2 text-ui text-muted-foreground outline-none pressable focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {crumb.label}
                </button>
              )}
            </Fragment>
          );
        })}
      </div>
      {failedPath === null ? (
        <fieldset disabled={!data || loading || (data.dirs.length === 0 && !filter)} className="min-w-0 disabled:opacity-50">
          <SheetSearch value={filter} onChange={setFilter} placeholder="Search" testId="folder-filter" />
        </fieldset>
      ) : null}
    </div>
  );

  let body: ReactNode;
  if (error && (failedPath !== null || !data)) {
    body = (
      <Notice tone="danger" title="Couldn’t open this folder" action={errorRecoveryAction(error) ?? { label: "Retry", onClick: () => void load(failedPath, false) }}>
        {folderError(error)}
      </Notice>
    );
  } else if (!data) {
    body = <RowGroup plain>{[0, 1, 2, 3].map((index) => <RowSkeleton key={index} leading />)}</RowGroup>;
  } else if (dirs.length > 0) {
    body = (
      <RowGroup plain>
        {dirs.map((dir) => (
          <Row
            key={dir.path}
            testId="dir-row"
            onClick={() => void load(dir.path, false)}
            leading={<FolderIcon />}
            title={dir.name}
            aria-label={`Open ${dir.path}`}
            chevron
          />
        ))}
      </RowGroup>
    );
  } else if (filter.trim()) {
    body = (
      <EmptyState
        icon={<SearchIcon />}
        title="No results"
      />
    );
  } else {
    body = <EmptyState icon={<FolderIcon />} title="No folders here" />;
  }

  return {
    title: "Folder",
    leading: onBack ? (
      <SheetBack label="Back to projects" onClick={onBack} />
    ) : undefined,
    subHeader,
    body,
    footer: (
      <Button
        variant="primary"
        className="w-full"
        data-testid="folder-use"
        disabled={!data || loading || failedPath !== null}
        onClick={() => {
          if (!data) return;
          writeStorage(DIRP_LAST_KEY, data.path);
          onUse(data.path);
        }}
      >
        Use this folder
      </Button>
    ),
  };
}

/**
 * Where the new session runs: recent projects first, then any folder under
 * home. Opens straight into the folder browser when there is no history.
 */
export function ProjectSheet({
  open,
  onOpenChange,
  projects,
  selected,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: readonly RecentProject[];
  selected: string | null;
  onSelect: (cwd: string) => void;
}) {
  const hasRecent = projects.length > 0 || selected !== null;
  const hasRecentRef = useRef(hasRecent);
  hasRecentRef.current = hasRecent;
  const [browsing, setBrowsing] = useState(!hasRecent);
  // A sheet lifetime starts on open; history arriving later must not flip the view.
  useEffect(() => { if (open) setBrowsing(!hasRecentRef.current); }, [open]);
  // Back from the browser returns to the recent list before it closes the sheet.
  useBackLayer(open && browsing && hasRecent, { onBack: () => setBrowsing(false) });
  const choose = (cwd: string) => {
    onSelect(cwd);
    onOpenChange(false);
  };
  const browser = useFolderBrowser({ active: open && browsing, onUse: choose, onBack: hasRecent ? () => setBrowsing(false) : null });

  const now = Date.now();
  const rows: RecentProject[] = selected && !projects.some((project) => project.cwd === selected)
    ? [{ cwd: selected, label: baseName(selected), lastActiveAt: 0, sessionCount: 0 }, ...projects]
    : [...projects];

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={browsing ? browser.title : "Project"}
      leading={browsing ? browser.leading : undefined}
      subHeader={browsing ? browser.subHeader : undefined}
      footer={browsing ? browser.footer : undefined}
      testId="project-sheet"
    >
      {browsing ? browser.body : (
        <div className="space-y-6">
          <RowGroup plain aria-label="Recent" testId="project-recent">
            {rows.map((project) => {
              const isSelected = project.cwd === selected;
              const time = project.lastActiveAt ? relativeTime(project.lastActiveAt, now) : "";
              return (
                <Row
                  key={project.cwd}
                  testId="project-row"
                  data-cwd={project.cwd}
                  aria-pressed={isSelected}
                  onClick={() => choose(project.cwd)}
                  leading={<FolderIcon />}
                  title={project.label}
                  subtitle={pathTail(project.cwd)}
                  trailing={
                    isSelected ? (
                      <CheckIcon aria-label="Selected" className="size-5 text-primary-text" />
                    ) : time ? (
                      <span className="text-ui">{time}</span>
                    ) : null
                  }
                />
              );
            })}
          </RowGroup>
          <RowGroup>
            <Row
              testId="project-other-folder"
              onClick={() => setBrowsing(true)}
              leading={<FolderOpenIcon />}
              title="Other folder…"
              chevron
            />
          </RowGroup>
        </div>
      )}
    </BottomSheet>
  );
}

/** An agent kept ready for a new chat goes after a minute that nobody asks for it. */
const WRITING_PING_MS = 30_000;
/** A page left open with the cursor in the box is nobody writing. */
const WRITING_PAUSE_MS = 180_000;

const DRAFT_COMMAND_LIVE = { agentWorking: false };
const NO_COMMANDS: OmpCommand[] = [];
const OMIT_DRAFT_PICKERS: readonly OmpCommand["picker"][] = ["agents", "export", "new-session", "timeline"];
// A PDF cannot be saved before the conversation it belongs to exists. Until
// then it waits here, so a visit to another screen does not drop it.
let heldDocuments: { namespace: string; files: readonly File[] } = { namespace: "", files: [] };
const TRANSCRIPT_COMMANDS = ["compact", "snapcompact", "shake", "branch", "fork", "next"];

type DraftPicker = "commands" | "skills";
type DraftCatalogue = { cwd: string; commands: OmpCommand[] } | { cwd: string; error: unknown };

/**
 * The app's home: a new chat, ChatGPT-style. Floating ≡ and project pill over
 * a hero with starting points, and the chat composer's card at the bottom. The
 * project and model default to what was used last, so the common case is type
 * and send.
 */
export function NewSessionScreen({
  controller,
  tabs,
  onStarted,
  onOpenSession,
}: {
  controller: OmpSessionController;
  onStarted: (sessionPath: string, selection?: CommandSelection) => void;
  /** An existing chat, from the "Continue" suggestion. */
  onOpenSession: (sessionPath: string) => void;
  tabs?: ReactNode;
}) {
  const store = controller.getStore();
  const needsYouHint = useId();
  const sessions = useStoreValue(store, (state) => state.sessions);
  const projects = useMemo(() => recentProjects(sessions), [sessions]);
  const [draft] = useState(() => getNewSessionDraft());
  const draftState = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const [attachments] = useState(() => getAttachmentDraft(draft.namespace, NEW_SESSION_DRAFT_PATH));
  const attachmentState = useSyncExternalStore(attachments.subscribe, attachments.getSnapshot);
  const { project: chosenProject, choice, text, createdSessionPath, savingCommandId, transferredSessionPath } = draftState.value;
  const setChosenProject = (project: string) => draft.update({ project });
  const setChoice = (choice: DraftModelChoice) => draft.update({ choice });
  const setText = (text: string) => draft.update({ text });
  const [home, setHome] = useState<string | null>(() => readStorage(DIRP_HOME_KEY));
  const choiceTouched = useRef(choice !== null);
  const textRef = useRef(text);
  textRef.current = text;
  // What was typed on the page of another computer before this one was chosen.
  useEffect(() => {
    if (savingCommandId || transferredSessionPath) return;
    const take = () => {
      const typed = readShared("new-chat");
      if (!typed || document.visibilityState === "hidden") return;
      share("new-chat", "");
      setText(textRef.current.trim() ? `${textRef.current}\n${typed}` : typed);
    };
    take();
    return onReturn(take);
  }, [draft, savingCommandId, transferredSessionPath]);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const images = attachmentState.images;
  const [readingFiles, setReadingFiles] = useState(false);
  const intakePending = attachmentState.loading || attachmentState.pending > 0 || readingFiles;
  // The view transition takes its picture *after* cleanup. Clearing the
  // editor in that picture shrank it by five lines and flashed suggestions
  // over the departing page. Keep only the presentation until it unmounts;
  // the next visit must read the cleared draft, including after a crash.
  const [outgoing, setOutgoing] = useState<{ text: string; images: typeof images } | null>(null);
  const sending = attachmentState.sending || !!savingCommandId || outgoing !== null;
  const attachError = attachmentState.error;
  const [error, setError] = useState<unknown>(null);
  const [projectOpen, setProjectOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const documentRef = useRef<HTMLInputElement>(null);
  const [documents, setDocuments] = useState<readonly File[]>(() => heldDocuments.namespace === draft.namespace ? heldDocuments.files : []);
  useEffect(() => { heldDocuments = { namespace: draft.namespace, files: documents }; }, [documents, draft.namespace]);
  const cameraRef = useRef<HTMLInputElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [picker, setPicker] = useState<DraftPicker | null>(null);
  const [commandList, setCommandList] = useState<DraftCatalogue | null>(null);
  const [commandAttempt, setCommandAttempt] = useState(0);
  const api = useMemo(() => new DaemonApi(readPairingToken() ?? ""), [draft]);
  const skillCaret = useRef<{ node: HTMLTextAreaElement; text: string; caret: number } | null>(null);
  const pickerCaret = useRef<{ node: HTMLTextAreaElement; text: string; caret: number } | null>(null);
  const generation = useRef(0);
  const pending = useRef(false);
  const lastStart = useRef<{ empty: boolean; selection?: CommandSelection }>({ empty: false });

  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current++; };
  }, []);

  // Default project: the reader's pick, else the most recently used project,
  // else home (a fresh install, where starting there is what "new session"
  // always did).
  const project = chosenProject ?? projects[0]?.cwd ?? home;
  const device = useDeviceContext(draft.namespace, project, text, sending || transferredSessionPath !== null);
  // This is the only interval in which the outbox and Home can both own
  // the first message. Never guess from the words: another chat or a later
  // tap can say exactly the same thing. A terminal row may have expired.
  const [checkFailed, setCheckFailed] = useState(false);
  useEffect(() => {
    if (!savingCommandId || !createdSessionPath || !project || checkFailed || attachmentState.sending || !attachmentState.restored) return;
    const { revision } = draft.getSnapshot().value;
    const intent = { commandId: savingCommandId, sessionPath: createdSessionPath };
    let left = false;
    const check = async () => {
      const kept = await getQueued(savingCommandId, draft.namespace);
      const saved = kept?.sessionPath === createdSessionPath || await api.getReceipt(intent);
      const photos = saved && images.length ? await getImages(savingCommandId, draft.namespace) : [];
      if (left || draft.getSnapshot().value.revision !== revision) return;
      if (!saved) {
        draft.rememberCreated(revision, createdSessionPath, project);
        return;
      }
      device.clear();
      if (documents.length) setDocuments([]);
      // Another window may have replaced the tray without changing the text.
      if (!sameDraftAttachments(photos, images)) {
        if (!draft.clearConsumed(revision)) return setCheckFailed(true);
      } else {
        const lease = attachments.beginSend(() => draft.clearConsumed(revision));
        if (!lease) return setCheckFailed(true);
        draft.markTransferred(revision, createdSessionPath);
        if (!await lease.commit()) return;
      }
      acknowledgeNativeSave(intent, draft.namespace);
    };
    void check().catch(() => { if (!left) setCheckFailed(true); });
    return () => { left = true; };
  }, [api, attachments, attachmentState.restored, attachmentState.sending, checkFailed, createdSessionPath, device.clear, documents.length, draft, images, project, savingCommandId]);

  const needHome = project === null;
  useEffect(() => {
    if (project !== null && draft.getSnapshot().value.project === null) draft.update({ project });
  }, [project, draft]);
  useEffect(() => {
    if (!needHome) return;
    let cancelled = false;
    new DaemonApi(readPairingToken()).browse(undefined).then((res) => {
      if (cancelled || !res.path) return;
      writeStorage(DIRP_HOME_KEY, res.path);
      setHome(res.path);
    }, () => { /* The chip then reads "Choose project" and the sheet offers folders. */ });
    return () => { cancelled = true; };
  }, [needHome]);

  const catalogueOpen = picker !== null;
  useEffect(() => {
    if (!catalogueOpen || project === null) return;
    const abort = new AbortController();
    setCommandList(null);
    void api.getProjectCommands(project, abort.signal).then(
      (raw) => {
        if (!abort.signal.aborted) setCommandList({
          cwd: project,
          commands: buildComposerCommands(normalizeRawCommands(raw), false).filter(command =>
            command.source !== "builtin" || (!OMIT_DRAFT_PICKERS.includes(command.picker) && !TRANSCRIPT_COMMANDS.includes(command.name.toLowerCase()))),
        });
      },
      (error: unknown) => {
        if (!abort.signal.aborted) setCommandList({ cwd: project, error });
      },
    );
    return () => abort.abort();
  }, [api, catalogueOpen, commandAttempt, project]);
  const projectCommands = commandList?.cwd === project && "commands" in commandList ? commandList.commands : NO_COMMANDS;
  const commandFailure = commandList?.cwd === project && "error" in commandList ? commandList.error : null;

  useLayoutEffect(() => {
    const selection = pickerCaret.current;
    if (!selection) return;
    pickerCaret.current = null;
    if (selection.node !== inputRef.current || selection.text !== text) return;
    selection.node.focus();
    selection.node.setSelectionRange(selection.caret, selection.caret);
  }, [text]);

  const insertFromPicker = (node: HTMLTextAreaElement, next: string, caret: number) => {
    pickerCaret.current = { node, text: next, caret };
    textRef.current = next;
    setText(next);
  };
  const prepareHistoryInsert = () => {
    const node = inputRef.current;
    if (!node) return null;
    const expected = textRef.current;
    return (payload: string) => {
      if (!mounted.current || node !== inputRef.current || draft.namespace !== getDraftNamespace() || textRef.current !== expected) return false;
      insertFromPicker(node, restoredDraftText(payload, expected), payload.length);
      return true;
    };
  };
  const openSkills = () => {
    const node = inputRef.current;
    if (!node) return;
    skillCaret.current = { node, text: node.value, caret: node.selectionStart };
    setPicker("skills");
  };
  const pickSkill = (command: OmpCommand) => {
    const target = skillCaret.current;
    if (target && target.node === inputRef.current && draft.namespace === getDraftNamespace() && target.text === textRef.current) {
      const next = insertSkill(target.text, target.caret, command.name);
      insertFromPicker(target.node, next.text, next.caret);
    }
    setPicker(null);
  };

  // Use the project's own catalogue without creating a conversation to browse.
  const catalogue = useModelCatalogue(null, project !== null, { cwd: project ?? undefined });
  const { loaded, models } = catalogue;
  useEffect(() => {
    if (!loaded || pending.current || sending) return;
    const current = draft.getSnapshot().value.choice;
    if (current?.speed === undefined) return;
    if (draftSpeedForCatalogue(current, models) === undefined) draft.update({ choice: { ...current, speed: undefined } });
  }, [draft, loaded, models, sending]);

  // Default model: the one the last new session used, else omp's most
  // recently used. Without either the computer's default applies.
  useEffect(() => {
    if (choiceTouched.current || pending.current || sending || catalogue.models.length === 0) return;
    const stored = readLastSessionChoice(draft.namespace);
    const find = (key: string) => catalogue.models.find((model) => modelKey(model) === key);
    const model = (stored ? find(stored.key) : undefined) ?? catalogue.recent.map(find).find((match) => match !== undefined);
    if (!model) return;
    const level = levelAfterModelSwitch(model, stored?.key === modelKey(model) ? stored.thinkingLevel : undefined);
    setChoice({ model, thinkingLevel: level });
    choiceTouched.current = true;
  }, [catalogue, sending]);

  const [worktree, setWorktree] = useState(false);
  const [voiceReview, setVoiceReview] = useState<string | null>(null);
  const dictation = useDictation({
    scope: NEW_SESSION_DRAFT_PATH,
    readPrefix: () => draft.getSnapshot().value.text,
    onTranscribed: (words, _scope, quality, prefix) => {
      if (draft.namespace !== getDraftNamespace()) return;
      const original = draft.getSnapshot().value;
      const message = dictatedText(prefix ?? original.text, words);
      if (original.transferredSessionPath || (prefix !== undefined && original.text !== prefix)) {
        saveVoiceRecovery(NEW_SESSION_DRAFT_PATH, draft.namespace, message);
        return;
      }
      textRef.current = message;
      setText(message);
      if (mounted.current) setVoiceReview(voiceReviewReason(message, quality));
    },
  });
  const dictating = dictation.status === "requesting" || dictation.status === "recording" || dictation.status === "transcribing";
  const interim = dictation.interimText ?? "";
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (input && interim && document.activeElement !== input) input.scrollTop = input.scrollHeight;
  }, [interim]);
  const [dismissedDictationError, setDismissedDictationError] = useState<string | null>(null);
  useEffect(() => {
    if (dictating) setDismissedDictationError(null);
  }, [dictating]);
  const dictationError = (dictation.status === "error" || dictation.status === "denied") &&
    dictation.lastError !== dismissedDictationError ? dictation.lastError : null;
  const dictationNotice = dictationError ??
    (dictation.status === "idle" && dictation.canRetry ? "Transcription cancelled." : null);

  const prompt = text.trim();
  const needsConversation = slashCommandName(prompt) === "next";
  const route = routeComposerText(prompt, projectCommands, images.length > 0);
  const refusal = route.kind === "terminal-only" || route.kind === "invalid-call" ? route.message : null;
  const start = useMemo<NewChatStart>(() => {
    if (!choice) return {};
    const speed = draftSpeedForCatalogue(choice, loaded ? models : undefined);
    return {
      model: { provider: choice.model.provider, id: choice.model.id },
      ...(choice.thinkingLevel ? { thinkingLevel: choice.thinkingLevel } : {}),
      ...(speed === undefined ? {} : { speed }),
    };
  }, [choice, loaded, models]);
  // While somebody writes, the computer names the chat and starts an agent for it. Both are there by the time of Send.
  const active = useContext(ScreenActivityContext);
  const [focused, setFocused] = useState(false);
  const writing = active && (focused || dictating || attachmentState.pending > 0 || readingFiles) &&
    !sending && !worktree && createdSessionPath === null && transferredSessionPath === null;
  const wroteAt = useRef(0);
  useEffect(() => { wroteAt.current = Date.now(); }, [writing, text]);
  useEffect(() => {
    if (!writing || project === null) return;
    const prepare = () => {
      if (dictating || Date.now() - wroteAt.current < WRITING_PAUSE_MS) newChatName(draft.namespace).prepare(api, project, start);
    };
    prepare();
    return startVisibleInterval(prepare, WRITING_PING_MS, { tickOnShow: true });
  }, [writing, dictating, project, start, api, draft]);

  const canSend = project !== null && attachmentState.restored && !sending && !transferredSessionPath && !dictating && !intakePending && !needsConversation && !refusal && !device.conflict && (prompt.length > 0 || images.length > 0 || documents.length > 0);

  const begin = async (empty: boolean, selection?: CommandSelection) => {
    if (project === null || !attachmentState.restored || pending.current || intakePending || dictating) return;
    const current = ++generation.current;
    const isCurrent = () => current === generation.current && mounted.current && draft.namespace === getDraftNamespace();
    const submitted = draft.getSnapshot().value;
    if (submitted.savingCommandId) return;
    if (submitted.transferredSessionPath) {
      pending.current = true;
      try {
        const retry = attachments.retryCleanup();
        let cleanup = retry;
        if (!cleanup) {
          const cleanupLease = attachments.beginSend(() => draft.clearConsumed(submitted.revision));
          if (!cleanupLease) return;
          const committed = cleanupLease.commit();
          cleanup = attachments.retryCleanup() ?? committed;
        }
        const cleared = await cleanup;
        if (cleared && isCurrent()) onStarted(submitted.transferredSessionPath);
      } finally { pending.current = false; }
      return;
    }
    if (!empty && slashCommandName(textRef.current) === "next") return;
    if (!empty && device.snapshot && (leadsWithCommand(textRef.current) || draft.namespace !== getDraftNamespace())) return;
    const lease = attachments.beginSend(() => draft.clearConsumed(submitted.revision));
    if (!lease) return;
    const message = empty ? "" : textRef.current.trim();
    if (!empty) setOutgoing({ text: submitted.text, images: lease.images });
    pending.current = true;
    // The next chat's name and agent are asked for when somebody writes again.
    setFocused(false);
    lastStart.current = selection ? { empty, selection } : { empty };
    setError(null);
    dictation.discardRetry();
    haptic("light");
    let sliding = false;
    const transfer = async (path: string) => {
      if (selection || (empty && (submitted.text || lease.images.length))) {
        // Empty chats and commands do not consume the draft left on Home.
        lease.fail("");
        if (submitted.createdSessionPath && draft.getSnapshot().value.revision === submitted.revision) {
          draft.update({ createdSessionPath: null });
        }
      } else {
        if (!empty) {
          device.clear();
          heldDocuments = { namespace: draft.namespace, files: [] };
        }
        draft.markTransferred(submitted.revision, path);
        const committed = lease.commit();
        // commit's lifetime promise survives failed cleanup. Await this attempt
        // instead, so a storage failure releases the guard for cleanup-only Retry.
        if (!await (attachments.retryCleanup() ?? committed)) return;
      }
      if (isCurrent()) {
        onStarted(path, selection);
        sliding = document.documentElement.dataset.nav === "push";
      }
    };
    try {
      // Only this branch creates/enqueues. A transferred draft retries cleanup
      // above, including after reload, without duplicating its prompt.
      const selected = submitted.choice;
      const path = await startSession({
        cwd: project,
        worktree: worktree || undefined,
        sessionPath: submitted.createdSessionPath ?? undefined,
        beforeSave: (path, id) => draft.rememberSaving(submitted.revision, path, id),
        start,
        prompt: empty || selection ? "" : withDeviceContext(message, device.snapshot),
        documents: empty ? [] : documents,
        attachments: (empty ? [] : lease.images).map(({ data, mimeType }) => ({ data, mimeType })),
      });
      if (message && !selection && draft.namespace === getDraftNamespace()) recordPromptHistory(message, draft.namespace);
      if (selected) {
        rememberLastSessionChoice(draft.namespace, modelKey(selected.model), selected.thinkingLevel);
        rememberRecentModel(modelKey(selected.model));
      }
      await transfer(path);
    } catch (e: unknown) {
      lease.fail("");
      if (e instanceof StartSessionError) {
        if (e.cause instanceof NativeOutboxError && e.cause.code === "unconfirmed" && draft.getSnapshot().value.savingCommandId) return;
        // The recovery target must survive Back/reload too, even when the
        // asynchronous failure belongs to an unmounted screen.
        draft.rememberCreated(submitted.revision, e.sessionPath, project);
      }
      if (isCurrent()) {
        haptic("error");
        setError(e);
      }
    } finally {
      if (!sliding) setOutgoing(null);
      pending.current = false;
    }
  };

  const submit = () => {
    if (route.kind !== "call") { void begin(false); return; }
    // The call opens in the new chat, so `/live` must not stay behind as this screen's draft.
    textRef.current = "";
    setText("");
    void begin(true, { command: LIVE_COMMAND });
  };

  const selectCommand = (command: OmpCommand, subcommand?: string) => {
    if (command.picker === "model") setModelOpen(true);
    else if (command.picker === "recent") openSwitcher();
    else void begin(true, { command, subcommand });
  };
  const catalogueNotice = !catalogueOpen ? undefined : project === null ? (
    <Notice testId="draft-command-project" tone="warning" action={{ label: "Choose project", onClick: () => { setPicker(null); setProjectOpen(true); } }}>
      Choose a project to see its commands.
    </Notice>
  ) : commandFailure !== null ? (
    <Notice testId="draft-command-error" tone="danger" title="Couldn’t load commands." action={{ label: "Retry", onClick: () => setCommandAttempt(attempt => attempt + 1) }}>
      {humanizeDaemonError(commandFailure)}
    </Notice>
  ) : picker === "commands" && (!attachmentState.restored || intakePending) ? (
    <Notice tone="warning">{attachError ?? "Your draft is still loading."}</Notice>
  ) : commandList?.cwd !== project ? (
    <div role="status" className="flex justify-center py-6">
      <Spinner size={16} label="Loading commands" />
    </div>
  ) : undefined;

  const addFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    if (!files.length || pending.current) return;
    const pdfs = files.filter(isPdfFile);
    const texts = files.filter((file) => !isPdfFile(file) && !file.type.startsWith("image/") && isTextAttachableFile(file));
    const photos = files.filter((file) => !pdfs.includes(file) && !texts.includes(file));
    const problem = pdfs.map(pdfProblem).find((reason) => reason !== null);
    setDocuments((current) => [...current, ...pdfs.filter((file) => pdfProblem(file) === null)]);
    if (texts.length) {
      setReadingFiles(true);
      const { blocks, skipped } = await readTextFiles(texts).finally(() => setReadingFiles(false));
      if (blocks.length) setText([draft.getSnapshot().value.text.trimEnd(), ...blocks].filter(Boolean).join("\n\n"));
      if (skipped.length) attachments.setError(`Could not attach ${skipped.join("; ")}.`);
    }
    if (photos.length) await attachments.addFiles(photos, intakeFiles, MAX_IMAGES);
    if (problem) attachments.setError(problem);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter is a newline on a phone keyboard; Ctrl/Cmd+Enter sends.
    if (!event.nativeEvent.isComposing && event.key === "Enter" && (event.ctrlKey || event.metaKey) && canSend) {
      event.preventDefault();
      submit();
    }
  };

  const { liveFleet, continueChat } = useMemo(() => {
    // A step in an older turn swapped the buttons under a finger and
    // changed Continue too. Use the same turn order as Chats and Director.
    const needs: OmpSessionSummary[] = [];
    const working: OmpSessionSummary[] = [];
    let latest: OmpSessionSummary | null = null;
    for (const session of sessions) {
      const status = sessionStatus(session);
      if (status === "working") {
        working.push(session);
        continue;
      }
      if (status === "needs-you") needs.push(session);
      if (!latest || activeTime(session) > activeTime(latest)) latest = session;
    }
    needs.sort((a, b) => activeTime(b) - activeTime(a));
    working.sort(compareWorking);
    const first = working[0];
    if (first && (!latest || (first.now?.turnStartedAt ?? activeTime(first)) > activeTime(latest))) latest = first;
    return { liveFleet: needs.concat(working).slice(0, 2), continueChat: latest };
  }, [sessions]);

  const projectLabel = project !== null ? baseName(project) : "Choose project";
  // Photos stay, and their caption with them.
  const carried = images.length === 0 ? text.trim() : "";
  const shownImages = outgoing?.images ?? images;
  const startingPoints = !outgoing && prompt === "" && images.length === 0 && documents.length === 0;
  const cleanupFailed = transferredSessionPath !== null && !sending;
  return (
    <div data-testid="new-session-screen" className="flex h-full min-h-0 flex-col bg-background">
      <header className="box-content flex h-14 shrink-0 items-center gap-2 px-3 pt-[env(safe-area-inset-top)]">
        <Button
          aria-label="Open chats"
          aria-describedby={needsYouHint}
          data-testid="new-session-menu"
          className="relative size-11 shrink-0 rounded-full text-foreground transition-transform duration-[var(--dur-fast)] active:scale-[0.94] motion-reduce:transition-none"
          onClick={openSwitcher}
          size="icon"
          type="button"
          variant="ghost"
        >
          <MenuIcon className="size-[22px]" strokeWidth={1.75} aria-hidden />
          <NeedsYouDot controller={controller} currentPath={null} hintId={needsYouHint} />
        </Button>
        <div className="flex min-w-0 flex-1 justify-center">
          <HeaderModelButton
            model={choice ? choice.model.name || choice.model.id : "Default"}
            level={choice?.thinkingLevel}
            disabled={sending || transferredSessionPath !== null}
            onOpen={() => setModelOpen(true)}
          />
        </div>
        <Button
          variant="ghost"
          size="sm"
          data-testid="new-session-start-empty"
          aria-label="Start without a message"
          className="text-primary-text"
          disabled={project === null || !attachmentState.restored || sending || transferredSessionPath !== null || dictating || intakePending}
          onClick={() => void begin(true)}
        >
          Empty chat
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col items-center justify-center-safe gap-5 overflow-y-auto px-6 text-center">
        {/* In the scrolling part, not above the card: a cold start with the
            computer unreachable said nothing, and a banner beside the composer
            would move it (and the keyboard layout) when the link drops. */}
        <LinkBanner className="w-full shrink-0 text-left" onRetry={() => void controller.loadSessions().catch(() => undefined)} />
        <h1 className="max-w-[16ch] text-balance text-large-title font-semibold text-foreground">What should we work on?</h1>
        {startingPoints && liveFleet.length > 0 ? (
          <RowGroup testId="home-live-fleet" className="w-full max-w-sm text-left">
            {liveFleet.map((session) => {
              const needs = sessionStatus(session) === "needs-you";
              const proj = session.cwd ? projectName(session.cwd) : null;
              return (
                <Row
                  key={session.path}
                  onClick={() => onOpenSession(session.path)}
                  leading={needs ? <StatusDot tone="warning" size={8} /> : <StatusRing />}
                  title={sessionTitle(session)}
                  subtitle={
                    <span className={needs ? "text-warning" : undefined}>
                      {[proj, needs ? (session.sessionState?.pendingApproval ? "Needs approval" : "Waiting for answer") : "Working"].filter(Boolean).join(" · ")}
                    </span>
                  }
                />
              );
            })}
          </RowGroup>
        ) : null}
        {/* Typing replaces the starting points, as in ChatGPT; a chip never
            has to merge with a draft. When live agents are running, keep focus on them. */}
        {!dictating && startingPoints && (liveFleet.length === 0 || continueChat) ? (
          <div className="flex w-full flex-wrap justify-center gap-2" role="group" aria-label="Suggestions">
            {continueChat ? (
              <SuggestionPill Icon={MessageSquareTextIcon} testId="new-session-continue" onClick={() => onOpenSession(continueChat.path)}>
                Continue {sessionTitle(continueChat)}
              </SuggestionPill>
            ) : null}
            {liveFleet.length === 0 ? SUGGESTIONS.slice(0, continueChat ? 3 : 4).map(({ text: suggestion, Icon }) => (
              <SuggestionPill
                key={suggestion}
                Icon={Icon}
                testId="new-session-suggestion"
                onClick={() => {
                  haptic("light");
                  textRef.current = suggestion;
                  setText(suggestion);
                  inputRef.current?.focus();
                }}
              >
                {suggestion}
              </SuggestionPill>
            )) : null}
          </div>
        ) : null}
      </div>

      {/* Notices float above the card instead of joining the flow, so an error
          never shoves the centred hint up the screen. */}
      <div className="composer-dock relative shrink-0 px-3 pt-1">
        {!dictating && !sending && !transferredSessionPath ? (
          <VoiceRecovery path={NEW_SESSION_DRAFT_PATH} namespace={draft.namespace} reason={voiceReview} onDismiss={() => setVoiceReview(null)}
            onInsert={words => setText(restoredDraftText(words, draft.getSnapshot().value.text))} />
        ) : null}
        {needsConversation || refusal || error || attachError || draftState.error || checkFailed || cleanupFailed || dictationNotice ? (
          // Opaque page fill behind the tinted notices: the hint may sit under them.
          <div className="absolute inset-x-3 bottom-full z-raised space-y-2 bg-background pb-2">
            {needsConversation ? <Notice tone="warning">Open a chat to ask /next.</Notice> : null}
            {refusal ? <Notice tone="warning" testId="new-session-command-refused">{refusal}</Notice> : null}
            {error ? (
              <Notice
                tone="danger"
                title={createdSessionPath ? "Couldn’t finish starting the chat" : "Couldn’t start the chat"}
                testId="new-session-error"
                action={errorRecoveryAction(error, () => setModelOpen(true)) ?? { label: "Retry", onClick: () => void begin(lastStart.current.empty, lastStart.current.selection) }}
                onDismiss={() => setError(null)}
              >
                {humanizeDaemonError(error)}
              </Notice>
            ) : null}
            {checkFailed ? (
              <Notice tone="warning" testId="new-session-check-error" action={{ label: "Retry", onClick: () => setCheckFailed(false) }}>
                Could not check whether your message was saved. Retry checks without sending it again.
              </Notice>
            ) : null}
            {draftState.error ? (
              <Notice tone="danger" testId="new-session-storage-error" action={{ label: "Retry", onClick: () => { draft.retry(); } }}>
                {draftState.error}
              </Notice>
            ) : null}
            {cleanupFailed ? (
              <Notice tone="warning" testId="new-session-cleanup-error" action={{ label: "Retry", onClick: () => void begin(false) }}>
                Your message is saved. This won’t send it twice.
              </Notice>
            ) : null}
            {attachError ? (
              <Notice tone="warning" testId="new-session-attachment-error" action={/no images found|try a jpeg or png/i.test(attachError) && !intakePending
                ? { label: "Choose image", onClick: () => fileRef.current?.click() }
                : /fewer photos|remove one to add another/i.test(attachError) && images.length
                  ? { label: "Review images", onClick: () => inputRef.current?.closest("fieldset")?.querySelector<HTMLButtonElement>('[data-testid="attachment-remove"]')?.focus() }
                  : errorRecoveryAction(attachError) ?? {
                    label: "Retry", onClick: () => {
                      if (transferredSessionPath) { void begin(false); return; }
                      void (attachmentState.restored ? attachments.flush() : attachments.sync()).then(
                        () => { if (attachments.getSnapshot().restored) attachments.setError(null); },
                        (error: unknown) => attachments.setError(humanizeDaemonError(error)),
                      );
                    }
                  }}>{attachError}</Notice>
            ) : null}
            {dictationNotice ? (
              <DictationNotice
                dictation={dictation}
                message={dictationNotice}
                onRetry={dictation.retry}
                onDismiss={() => {
                  setDismissedDictationError(dictationNotice);
                  dictation.discardRetry();
                }}
              />
            ) : null}
          </div>
        ) : null}
        {/* Keep the destination visible without taking width from the draft. */}
        {!dictating ? (
          <div className="mb-1 flex min-h-11 items-center gap-1">
            <RunOnSwitcher
              to="new"
              // The words come along: they were typed before it was clear where the chat is to run.
              beforeLeaving={() => share("new-chat", carried)}
              onLeft={() => { if (carried) setText(""); }}
              trigger={(switchable, name) => switchable ? (
                <Chip
                  testId="new-session-computer"
                  leading={<MonitorIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
                  aria-label={`On ${name}. Change computer`}
                  disabled={sending || createdSessionPath !== null || transferredSessionPath !== null}
                  onClick={noop}
                  className="max-w-[40%] shrink bg-surface-3 px-2.5 text-foreground"
                >
                  {name}
                </Chip>
              ) : <></>}
            />
            <Chip
              testId="new-session-project"
              leading={<FolderIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
              aria-label={project !== null ? `Project ${projectLabel}. Change project` : "Choose project"}
              disabled={sending || createdSessionPath !== null || transferredSessionPath !== null}
              onClick={() => setProjectOpen(true)}
              className="max-w-[70%] shrink bg-surface-3 px-2.5 text-foreground"
            >
              {projectLabel}
            </Chip>
            {project !== null ? (
              <button
                type="button"
                data-testid="new-session-worktree"
                aria-pressed={worktree}
                aria-label={worktree ? "Isolated worktree branch enabled" : "Run in an isolated Git worktree branch"}
                disabled={sending || createdSessionPath !== null || transferredSessionPath !== null}
                onClick={() => {
                  haptic("selection");
                  setWorktree((prev) => !prev);
                }}
                className={cn(
                  "press-bounce relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-meta outline-none after:absolute after:-inset-y-1 after:inset-x-0 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  worktree ? "bg-primary/15 text-primary-text" : "bg-surface-3 text-foreground",
                )}
              >
                <FolderGit2Icon aria-hidden className="size-3.5 shrink-0" />
                <span className="inline">Branch</span>
              </button>
            ) : null}
          </div>
        ) : null}
        {tabs}
        <fieldset
          disabled={sending || transferredSessionPath !== null}
          data-testid="new-session-card"
          className={COMPOSER_CARD_CLASS}
        >
          {device.chip}
          {shownImages.length > 0 ? (
            <div className="px-3 pt-3">
              <AttachmentStrip images={shownImages} onRemove={(index) => attachments.removeImage(index)} max={MAX_IMAGES} />
            </div>
          ) : null}
          {documents.length > 0 ? (
            <ul aria-label="Attached files" className="flex max-h-24 flex-col gap-1 overflow-y-auto px-3 pt-3">
              {documents.map((file, index) => (
                <li key={`${index}-${file.name}`} data-testid="new-session-document" className="flex h-11 min-w-0 shrink-0 items-center gap-2 rounded-xl bg-surface-2 pl-3 text-ui">
                  <FileTextIcon aria-hidden className="size-4 shrink-0 text-primary-text" />
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${file.name}`}
                    disabled={sending}
                    className="flex size-11 shrink-0 items-center justify-center rounded-r-lg text-muted-foreground active:bg-surface-3 focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => setDocuments((current) => current.filter((_, at) => at !== index))}
                  ><XIcon aria-hidden className="size-5" /></button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-end p-1">
            {!dictating ? (
              <ComposerPlusMenu
                disabled={sending || transferredSessionPath !== null}
                images={{
                  disabled: !attachmentState.restored || images.length >= MAX_IMAGES || intakePending,
                  onAdd: () => fileRef.current?.click(),
                  onTake: () => cameraRef.current?.click(),
                  onAddFile: () => documentRef.current?.click(),
                }}
                onHistory={() => setHistoryOpen(true)}
                onDeviceContext={device.edit}
                onInsertSkill={openSkills}
                onCommands={() => setPicker("commands")}
              />
            ) : null}
            <textarea
              ref={inputRef}
              data-composer-input=""
              data-testid="new-session-input"
              aria-label="Message"
              placeholder="Describe a task"
              value={dictatedText(outgoing?.text ?? text, interim)}
              onChange={(event) => {
                setVoiceReview(null);
                if (interim) dictation.cancel();
                textRef.current = event.target.value;
                setText(event.target.value);
              }}
              onKeyDown={onKeyDown}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              rows={1}
              className={cn("field-sizing-content block min-w-0 max-h-40 min-h-11 w-full resize-none bg-transparent px-1 py-2.5 text-body caret-primary outline-none placeholder:text-tertiary", dictating && "col-span-full pl-3")}
            />
            {dictating ? (
              <div className="col-span-full min-w-0">
                <DictationBar dictation={dictation} />
              </div>
            ) : (
              <div className="flex items-center gap-1">
                <VoiceButton dictation={dictation} />
                <Button
                  variant={canSend ? "primary" : "secondary"}
                  size="icon"
                  aria-label={intakePending ? "Preparing images" : "Start chat"}
                  aria-busy={sending || intakePending}
                  data-testid="new-session-send"
                  disabled={!canSend}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={submit}
                  className="size-[40px] rounded-full after:-inset-[2px]"
                >
                  {sending || intakePending ? <Spinner size={20} label={intakePending ? "Preparing images" : "Starting"} /> : <ArrowUpIcon aria-hidden className="size-5" />}
                </Button>
              </div>
            )}
          </div>
        </fieldset>
      </div>

      <input ref={fileRef} type="file" accept="image/*" multiple className="hidden" onChange={(event) => void addFiles(event)} />
      <input ref={documentRef} type="file" multiple className="hidden" onChange={(event) => void addFiles(event)} />
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={(event) => void addFiles(event)} />
      {device.sheet}
      <HistorySheet open={historyOpen} onOpenChange={setHistoryOpen} api={api} sessionPath={null} prepareInsert={prepareHistoryInsert} />
      <SkillPicker
        open={picker === "skills"}
        onOpenChange={(open) => { if (!open) setPicker(null); }}
        commands={projectCommands}
        onPick={pickSkill}
        returnFocus={() => inputRef.current ?? false}
        catalogueNotice={catalogueNotice}
      />
      <CommandPalette
        open={picker === "commands"}
        onOpenChange={(open) => { if (!open) setPicker(null); }}
        commands={projectCommands}
        live={DRAFT_COMMAND_LIVE}
        onRun={selectCommand}
        commandsOnly
        catalogueNotice={catalogueNotice}
      />

      <ProjectSheet
        open={projectOpen}
        onOpenChange={setProjectOpen}
        projects={projects}
        selected={project}
        onSelect={setChosenProject}
      />
      <ModelPicker
        open={modelOpen}
        onOpenChange={setModelOpen}
        draft={{
          catalogue,
          sessionSpeeds: true,
          value: choice,
          onChange: (next) => {
            choiceTouched.current = true;
            setChoice(next);
          },
        }}
      />
    </div>
  );
}

export default NewSessionScreen;
