"use client";

import type { JSX, ReactNode, Ref } from "react";
import { offlineReply } from "../../runtime/offline-reply";
import { usePerformance } from "../../platform/performance";
import {
  ArrowUpIcon,
  ChevronDownIcon,
  CornerDownRightIcon,
  GitForkIcon,
  InfoIcon,
  Maximize2Icon,
  Minimize2Icon,
  PlayIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { ReplyOffer } from "../../domain/reply-offer";
import type { AgentDiscussionReference } from "../../domain/agent-discussion";
import {
  appendAgentDraftReference,
  excerptReference,
  type DraftReference,
  removeAgentDraftReference,
  replaceAgentDraftPrefix,
  replaceAgentDraftReference,
  validAgentDraftProjection,
  withoutReferences,
  withoutReferenceText,
  type AgentDraftProjection,
} from "../../domain/agent-draft-projection";
import {
  DEFAULT_SEND_MODE,
  deliveryForSend,
  sendModeChoiceVisible,
  stopAndSendAvailable,
  type PromptDelivery,
  type SendMode,
} from "../../domain/send-mode";
import { prefersReducedMotion } from "@/platform/appearance";
import { COMPOSER_CARD_CLASS } from "./composer-card";
import { commitComposition } from "./composition";
import { ComposerModelButton, ContextChip, ReadOnlyModelChip } from "./ComposerChips";
import { useDeviceContext } from "./DeviceContext";
import { withDeviceContext } from "../../platform/device-context";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { ReplyMenu } from "./ReplyMenu";
import { DropdownMenu, DropdownMenuChoice, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { HighlightedPromptInput } from "./HighlightedPromptInput";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { Notice } from "../ui/Notice";
import { showToast } from "../Notices";
import { useLinkIndicator } from "../link-hooks";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { errorRecoveryAction } from "../ui/error-recovery";
import { Segmented } from "../ui/Segmented";
import { useLongPress } from "../hooks/use-long-press";
import type { OmpCommand } from "../commands/command-registry";
import { openPalette } from "../commands/palette";
import { haptic } from "../../platform/haptic";
import { base64ToFile, takePendingShare } from "../../platform/native-shell";
import { readPairingToken } from "../../platform/browser-storage";
import { DaemonApi } from "../../runtime/rpc-client";
import {
  getAttachmentDraft,
  getAttachmentDraftSnapshot,
} from "../../runtime/attachment-draft";
import type { PendingSend } from "../../runtime/browser-pending-presentation";
import { assertNoPendingEdit, type BeforeSave, type DraftAttachment } from "../../runtime/offline-queue";
import { acknowledgeNativeSave, NativeOutboxError } from "../../runtime/native-outbox";
import type { OmpSessionController } from "../../runtime/omp-session-controller";
import type { ExtensionEditorDraft } from "../../runtime/extension-feedback";

import { AttachmentStrip } from "./AttachmentStrip";
import { AgentReferenceRows } from "./AgentReferenceRows";
import { CommentRows } from "./CommentRows";
import { keepComments, keptComments, useResultComments } from "./use-result-comments";
import { DictationBar } from "./DictationBar";
import { DictationNotice } from "./DictationNotice";
import { isPdfFile, isTextAttachableFile, pdfProblem, readTextFiles, UNSUPPORTED_FILE_COPY } from "./file-intake";
import { imagesTooLargeToSend, intakeFiles, MAX_IMAGES, PAYLOAD_TOO_LARGE_COPY } from "./image-intake";
import {
  hasCommandToken,
  isSlashListVisible,
  SlashPalette,
} from "./SlashPalette";
import { useDictation } from "./use-dictation";
import {
  currentDraftGeneration,
  getDraftNamespace,
  readDraft,
  removeDraft,
  restoreSavedDraft,
  restoredDraftText,
  seedDraft,
  takeFromDraft,
  useDraft,
  useDraftPosition
} from "./use-draft";
import { VoiceButton } from "./VoiceButton";
import { CallBar } from "../call/CallBar";
import { useCall } from "../call/use-call";
import { saveVoiceRecovery, VoiceRecovery } from "./VoiceRecovery";
import { dictatedText, type TranscriptQuality } from "../../domain/voice-intent";
import { composerAction, findCatalogueCommand, leadsWithCommand, voiceReviewReason } from "../../domain/composer-route";
import { applyMention, mentionAtCaret, type MentionEntry } from "../../domain/file-mention";
import { stepPromptHistory } from "../../domain/prompt-history";
import { HistorySheet } from "./HistorySheet";
import { MentionPicker, useProjectFiles } from "./MentionPicker";
import { readPromptHistory, recordPromptHistory } from "./prompt-history-store";
import { usePromptKeywords } from "../../runtime/prompt-config";
import { applyModelMention, modelMentionAtCaret, type ModelMentionEntry } from "../../domain/model-mention";
import { ModelMentionPicker, useModelMentionEntries } from "./ModelMentionPicker";
import { insertSkill } from "../../domain/skill-insertion";
import { SkillPicker } from "./SkillPicker";
import { ImageAnnotatorSheet } from "./ImageAnnotatorSheet";

const COMPACT_COMMAND_ERROR = "Remove the reference or edit the full draft before running a command.";

export type ComposerDraftActions = {
  insertBrief: (sessionPath: string, text: string) => string | null;
  quote: (sessionPath: string, text: string, source: "reply" | "change") => string | null;
  prepareAgentResponse: (sessionPath: string, context: AgentDiscussionReference) => string | null;
  /** Put a prompt back for editing, ahead of any draft. Never sends. Returns a problem or null. */
  placeForEdit: (sessionPath: string, text: string) => string | null;
};

/**
 * The composer addressing one delegated agent instead of the session. It is
 * the same card (mic, context, model, plus) laid out in flow inside the
 * workspace, with what an agent cannot take switched off: the model and
 * context are a read-only readout, photos, commands and forking are disabled
 * or hidden, and the draft is its own, never the main chat's.
 */
export interface AgentComposerMode {
  /** Draft and dictation identity, distinct from the session path so the two drafts never mix. */
  draftKey: string;
  /** The agent's own model id and reasoning level, shown on the disabled chip. */
  model: string | null;
  level: string | null;
  /** What the empty field says, in place of the main chat's. */
  placeholder: string;
}

/** How long Send keeps its place after a message went out. */
const SENT_REST_MS = 1_500;

/** What a viewer sends of a draft that holds more: its own references, and the pictures of those. */
interface DraftPart { references: readonly DraftReference[]; images: readonly DraftAttachment[] }

export interface ComposerProps {
  draftActionsRef?: Ref<ComposerDraftActions>;
  sessionPath: string | null;
  agent?: AgentComposerMode;
  /** Simplified ChatGPT SimpleDotComposer presentation for the Director room. */
  directorMode?: boolean;
  replyOffer?: ReplyOffer | null;
  inlineReplyAllowed?: boolean;
  extensionDraft?: ExtensionEditorDraft | null;
  onConsumeExtensionDraft?: (id: string) => void;
  busy: boolean;
  predictionAllowed?: boolean;
  sendAllowed?: boolean;
  stopAllowed?: boolean;
  commands?: OmpCommand[];
  /**
   * `onSaved` MUST be called once the prompt is durably queued; the composer
   * clears then rather than when the promise settles (which is after the
   * network). Implementations that never call it still work: the composer
   * clears on resolve.
   */
  onSend: (
    text: string,
    images: { data: string; mimeType: string }[],
    targetSessionPath: string | null,
    onSaved: () => Promise<boolean> | void,
    /** Set only while a turn runs: how the message joins it. */
    delivery?: PromptDelivery,
    /** The draft carries a live agent reference: never route it as a command or shell line. */
    agentReference?: boolean,
    beforeSave?: BeforeSave,
    after?: string,
  ) => Promise<void> | void;
  onStop: () => void;
  /** Offered by the live owner only, never for an unsent local draft. */
  runAction?: { kind: "continue" | "deliverQueue"; onClick: () => void; pending: boolean };
  onStopAndFork?: () => void;
  /** Remembered Steer/Queue choice for sends while a turn runs. */
  sendMode?: SendMode;
  onSendModeChange?: (mode: SendMode) => void;
  /** Daemon-reported owner capabilities; `false` hides the option, `null` keeps it. */
  canQueue?: boolean | null;
  canInterrupt?: boolean | null;
  onPrewarm?: () => void;
  onRunCommand?: (cmd: OmpCommand, arg?: string) => void;
  onOpenPicker?: (picker: NonNullable<OmpCommand["picker"]>) => void;
  /** Whether the slash palette is showing, so ChatScreen can hide overlays under it. */
  onSlashOpenChange?: (open: boolean) => void;
  /** Opens the model picker (the model on the composer's row, a failed send's "choose a model" recovery). */
  onOpenModelPicker?: () => void;
  /** Context window fill (0-100) for the ring; null or absent hides it. */
  contextPercent?: number | null;
  /** Banners that sit on the composer (interruption, a waiting question, extension notices). They float with it, so it never covers them. */
  above?: ReactNode;
  tabs?: ReactNode;
  /** Session-specific actions inside the + menu, not beneath the input. */
  menuActions?: ReactNode;
  controller?: OmpSessionController;
  /** Durable sends for this session that have no transcript bubble. */
  pendingSends?: readonly PendingSend[];
  /** The stop request is in flight: the Stop button shows a spinner until the turn ends or it fails. */
  stopping?: boolean;
  /** Why this chat cannot be sent to from here, or null. */
  sendBlockedReason?: string | null;
  /** This device may only watch the computer it is paired with. */
  readOnlyDevice?: boolean;
}

// A screen can be replaced while the microphone stays open. Only a mounted
// editor for the original path may merge the final result into a live draft.
type InsertVoice = (words: string, quality: TranscriptQuality, prefix?: string) => void;
const dictationTargets = new Map<string, InsertVoice>();

/** `upload`: a PDF on its way to the computer; without it, a photo being decoded. */
type PendingFile = { id: number; name: string; upload?: AbortController };

let heightOwner: ResizeObserver | null = null;

function setComposerHeight(height: number): void {
  document.documentElement.style.setProperty("--composer-height", `${Math.ceil(height)}px`);
}

export function Composer({
  draftActionsRef,
  tabs,
  sessionPath: sessionPathProp,
  agent,
  directorMode = false,
  replyOffer = null,
  inlineReplyAllowed = true,
  extensionDraft = null,
  onConsumeExtensionDraft,
  busy,
  predictionAllowed = false,
  sendAllowed = true,
  stopAllowed = true,
  commands,
  onSend,
  onStop,
  runAction,
  onStopAndFork,
  sendMode = DEFAULT_SEND_MODE,
  onSendModeChange,
  canQueue = null,
  canInterrupt = null,
  onPrewarm,
  onRunCommand,
  onOpenPicker,
  onSlashOpenChange,
  onOpenModelPicker,
  contextPercent,
  above,
  menuActions,
  controller,
  pendingSends = [],
  stopping = false,
  sendBlockedReason = null,
  readOnlyDevice = false,
}: ComposerProps): JSX.Element {
  // `sessionPath` is the draft identity throughout; `apiPath` is the session
  // the daemon calls (files, history, models) are made against. They differ
  // only for an agent, whose draft must not share the main chat's slot.
  const sessionPath = agent?.draftKey ?? sessionPathProp ?? (directorMode ? "__director__" : null);
  const apiPath = sessionPathProp;
  const replyAt = useCallback((path: string) => offlineReply(controller?.getStore().getState(), path), [controller]);
  const { text, setText, after, clearDraft, draftPath, flush: flushDraft, restoreText, remapReferences, storageError,
    saving, markSaving, checkSave, releaseSave } = useDraft(sessionPath, replyAt);
  const promptKeywords = usePromptKeywords(apiPath);
  const persistenceNamespaceRef = useRef(getDraftNamespace());
  const draftRevision = useRef(0);
  const sessionPathRef = useRef(sessionPath);
  useLayoutEffect(() => {
    sessionPathRef.current = sessionPath;
    ++draftRevision.current;
  }, [sessionPath]);
  const textRef = useRef(text);
  const [keptProjection] = useState(() => keptComments(persistenceNamespaceRef.current, sessionPath));
  const projectionRef = useRef<AgentDraftProjection | null>(keptProjection);
  const [projectionVersion, refreshProjection] = useState(0);
  const projection = validAgentDraftProjection(
    projectionRef.current, text, getDraftNamespace(), sessionPath,
  );
  const visibleText = projection?.prefix ?? text;
  const endProjection = useCallback(() => {
    projectionRef.current = null;
    keepComments(persistenceNamespaceRef.current, sessionPathRef.current, null);
  }, []);
  useLayoutEffect(() => {
    textRef.current = text;
    // A foreign update/clear or new session ends this presentation permanently.
    // Never rediscover it later just because the raw bytes happen to match.
    if (projectionRef.current && !validAgentDraftProjection(projectionRef.current, text, getDraftNamespace(), sessionPath)) endProjection();
  });
  const currentProjection = useCallback(() => {
    const current = validAgentDraftProjection(
      projectionRef.current, textRef.current, getDraftNamespace(), sessionPathRef.current,
    );
    if (!current && projectionRef.current) {
      endProjection();
      refreshProjection((version) => version + 1);
    }
    return current;
  }, [endProjection]);
  const getAttachmentOwner = useCallback(
    () => getAttachmentDraft(persistenceNamespaceRef.current, sessionPath),
    [sessionPath],
  );
  // Render stays inert even when React yields before committing this tree.
  // Subscription and event handlers always acquire the current keyed owner.
  const subscribeAttachments = useCallback(
    (listener: () => void) => getAttachmentOwner().subscribe(listener),
    [getAttachmentOwner],
  );
  const readAttachments = useCallback(
    () => getAttachmentDraftSnapshot(persistenceNamespaceRef.current, sessionPath),
    [sessionPath],
  );
  const attachmentState = useSyncExternalStore(
    subscribeAttachments, readAttachments, readAttachments,
  );
  const {
    images,
    loading: attachmentsLoading,
    sending,
    cleanupPending,
    error: storedInlineError,
  } = attachmentState;
  const checking = !!saving && !sending && !cleanupPending;
  const sendPending = sending || checking;
  // One placeholder tile per file at once: decoding a batch of photos took
  // seconds with nothing on screen but a spinner on Send.
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const uploading = pendingFiles.some((file) => file.upload);
  // Sending empties the box, which puts Stop where Send was. Under the thumb that
  // had just tapped Send, a second tap would end the turn it started.
  const [justSent, setJustSent] = useState(false);
  const intakePending = attachmentState.pending > 0 || uploading;
  const credentialNamespace = getDraftNamespace();
  const device = useDeviceContext(credentialNamespace, sessionPath, visibleText, !!agent || sendPending || cleanupPending);
  const inlineError = imagesTooLargeToSend(images) ? PAYLOAD_TOO_LARGE_COPY : storedInlineError;
  const setInlineError = useCallback(
    (error: string | null) => getAttachmentOwner().setError(error),
    [getAttachmentOwner],
  );
  const setDraftText = useCallback(
    (value: string, nextProjection: AgentDraftProjection | null = null) => {
      ++draftRevision.current;
      projectionRef.current = nextProjection;
      keepComments(persistenceNamespaceRef.current, sessionPathRef.current, nextProjection);
      refreshProjection((version) => version + 1);
      getAttachmentOwner().noteTextEdit();
      textRef.current = value;
      setText(value);
    },
    [getAttachmentOwner, setText],
  );
  useLayoutEffect(() => getAttachmentOwner().attachTextEditor((expected) => {
    textRef.current = clearDraft(expected);
    currentProjection();
    return textRef.current;
  }, (sent) => {
    const current = currentProjection();
    const left = current && withoutReferences(current, sent);
    setDraftText(left?.text ?? withoutReferenceText(textRef.current, sent), left);
    // Before the next message: these words have been sent.
    flushDraft();
  }), [getAttachmentOwner, clearDraft, currentProjection, flushDraft, setDraftText]);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const cameraRef = useRef<HTMLInputElement | null>(null);
  const documentRef = useRef<HTMLInputElement | null>(null);
  const prewarmLastRef = useRef(new Map<string, number>());
  const [slashDismissed, setSlashDismissed] = useState(false);
  const handleSlashClose = useCallback(() => setSlashDismissed(true), []);
  // Where the caret is, for the `@` file picker; null while the field is blurred.
  const [caret, setCaret] = useState<number | null>(null);
  const [mentionDismissed, setMentionDismissed] = useState<number | null>(null);
  const [mentionSelected, setMentionSelected] = useState(0);
  const mentionListId = useId();
  const [modelMentionDismissed, setModelMentionDismissed] = useState<number | null>(null);
  const [modelMentionSelected, setModelMentionSelected] = useState(0);
  useLayoutEffect(() => {
    setCaret(null);
    setMentionDismissed(null);
    setModelMentionDismissed(null);
  }, [sessionPath]);
  // Up/Down recall: which history entry the field shows. Any edit ends it,
  // because the field then no longer equals `shown`.
  const historyNav = useRef<{ index: number; shown: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [skillPickerOpen, setSkillPickerOpen] = useState(false);
  const skillTarget = useRef<{ node: HTMLTextAreaElement; text: string; caret: number; revision: number; path: string | null; namespace: string } | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const getEditor = useCallback(() => composerRef.current?.querySelector<HTMLTextAreaElement>('textarea[name="message"]') ?? null, []);
  useDraftPosition(sessionPath, draftPath === sessionPath, getEditor);
  const getReferenceEditor = useCallback(() => sessionPathRef.current === sessionPath
    && getDraftNamespace() === persistenceNamespaceRef.current ? getEditor() : null,
    [getEditor, sessionPath]);
  const preparedSelection = useRef<{ node: HTMLTextAreaElement; start: number; end: number; direction: "forward" | "backward" | "none"; text: string } | null>(null);
  const preserveSelection = useCallback((nextText: string) => {
    const node = getEditor();
    preparedSelection.current = node ? { node, start: node.selectionStart, end: node.selectionEnd, direction: node.selectionDirection, text: nextText } : null;
  }, [getEditor]);
  const setVisibleDraftText = useCallback((value: string) => {
    const current = currentProjection();
    // A queued event from a compact field cannot replace newer raw text with
    // its old visible prefix. Reveal the current raw draft and leave it intact.
    if (projection && !current) {
      refreshProjection((version) => version + 1);
      return null;
    }
    const next = current ? replaceAgentDraftPrefix(current, value) : null;
    const canonical = next?.text ?? value;
    setDraftText(canonical, next);
    return canonical;
  }, [currentProjection, projection, setDraftText]);
  const removeReference = useCallback((identity: string) => {
    const current = currentProjection();
    if (!current || !current.references.some((item) => item.identity === identity)) return;
    const next = removeAgentDraftReference(current, identity);
    const nextText = next?.text ?? current.prefix;
    preserveSelection(nextText);
    setDraftText(nextText, next);
    if (getAttachmentOwner().getSnapshot().error === COMPACT_COMMAND_ERROR) setInlineError(null);
  }, [currentProjection, getAttachmentOwner, preserveSelection, setDraftText, setInlineError]);
  const editFullDraft = useCallback(() => {
    if (!currentProjection()) return;
    preserveSelection(textRef.current);
    endProjection();
    // Expansion changes only the view, not the send-cleanup text revision.
    refreshProjection((version) => version + 1);
    if (getAttachmentOwner().getSnapshot().error === COMPACT_COMMAND_ERROR) setInlineError(null);
  }, [currentProjection, endProjection, getAttachmentOwner, preserveSelection, setInlineError]);
  const referenceProblem = useCallback((target: string | null) => {
    if (!target || target !== sessionPathRef.current || getDraftNamespace() !== persistenceNamespaceRef.current) return "The chat changed. Open it again and try again.";
    // Appending a reference to `!` could turn the next line into a shell command.
    if (leadsWithCommand(textRef.current)) return "Your draft starts with a command. Finish or clear it before adding a reference.";
    return null;
  }, []);
  const addReference = useCallback((target: string, context: DraftReference) => {
    const problem = context.text && context.identity ? referenceProblem(target) : "The chat changed. Open it again and try again.";
    if (problem) return problem;
    const current = textRef.current;
    const active = currentProjection();
    const held = active?.references.some(item => item.identity === context.identity);
    // A comment written again replaces its first words; anything else is only ever added once.
    if (context.excerpt !== "comment" && (context.excerpt ? held : current.includes(context.identity))) return null;
    const next = active && held ? replaceAgentDraftReference(active, context)
      : appendAgentDraftReference(active, current, getDraftNamespace(), target, context);
    preserveSelection(next.text);
    setDraftText(next.text, next);
    return null;
  }, [currentProjection, preserveSelection, referenceProblem, setDraftText]);
  // It is made further down, and again for every draft; the viewers hold one function.
  const sendCommentsNow = useRef<() => Promise<string | null>>(async () => null);
  const resultComments = useResultComments({
    session: sessionPathProp,
    allowed: !agent && sendAllowed && !readOnlyDevice,
    references: projection?.references,
    getOwner: getAttachmentOwner,
    readText: useCallback(() => textRef.current, []),
    put: useCallback((reference?: DraftReference) => (
      reference && sessionPath ? addReference(sessionPath, reference) : referenceProblem(sessionPath)
    ), [addReference, referenceProblem, sessionPath]),
    drop: removeReference,
    send: useCallback(() => sendCommentsNow.current(), []),
    controller,
  });
  useLayoutEffect(() => {
    const capture = () => {
      if (sessionPathRef.current !== sessionPath || getDraftNamespace() !== persistenceNamespaceRef.current) return;
      const node = getEditor();
      // Read native/IME text before React's next change event can replace it.
      if (node) setVisibleDraftText(node.value);
    };
    return getAttachmentOwner().attachTextRestorer((payload, recoveryId, references) => {
      if (sessionPathRef.current !== sessionPath || getDraftNamespace() !== persistenceNamespaceRef.current) {
        if (!sessionPath) throw new Error("Open the chat to restore this message.");
        restoreSavedDraft(sessionPath, payload, persistenceNamespaceRef.current, recoveryId, references);
        return;
      }
      capture();
      endProjection();
      getAttachmentOwner().noteTextEdit();
      textRef.current = restoreText(payload, recoveryId, textRef.current, references);
      refreshProjection(version => version + 1);
    }, capture, (imageIds, removedId) => {
      // The rows stay while the text they stand for does: a photo nothing
      // refers to can go without spelling every reference out in the draft.
      getAttachmentOwner().noteTextEdit();
      textRef.current = remapReferences(imageIds, removedId);
      refreshProjection(version => version + 1);
    });
  }, [endProjection, getAttachmentOwner, getEditor, remapReferences, restoreText, sessionPath, setVisibleDraftText]);
  useLayoutEffect(() => {
    const selection = preparedSelection.current;
    preparedSelection.current = null;
    if (selection?.node.isConnected && selection.text === text) {
      selection.node.setSelectionRange(selection.start, selection.end, selection.direction);
    }
  }, [text, projectionVersion]);
  // Capture a specific editor visit before History starts a full-message read.
  // Even an edit-and-undo or an A→B→A visit obsoletes the pending insertion.
  const prepareHistoryInsert = useCallback(() => {
    const node = getReferenceEditor();
    if (!node) return null;
    const revision = draftRevision.current;
    const value = node.value;
    const target = sessionPathRef.current;
    const namespace = getDraftNamespace();
    return (payload: string) => {
      if (!mountedRef.current || revision !== draftRevision.current || target !== sessionPathRef.current
        || namespace !== getDraftNamespace() || node !== getReferenceEditor() || node.value !== value) return false;
      const next = restoredDraftText(payload, textRef.current);
      setDraftText(next);
      preparedSelection.current = { node, start: payload.length, end: payload.length, direction: "none", text: next };
      requestAnimationFrame(() => {
        if (!node.isConnected || node.value !== next || target !== sessionPathRef.current || namespace !== getDraftNamespace()) return;
        node.focus();
        node.setSelectionRange(payload.length, payload.length);
      });
      return true;
    };
  }, [getReferenceEditor, setDraftText]);

  const openSkillPicker = useCallback(() => {
    const node = getReferenceEditor();
    if (!node) return;
    skillTarget.current = { node, text: node.value, caret: node.selectionStart, revision: draftRevision.current, path: sessionPathRef.current, namespace: getDraftNamespace() };
    setSkillPickerOpen(true);
  }, [getReferenceEditor]);
  const pickSkill = useCallback((command: OmpCommand) => {
    const target = skillTarget.current;
    if (!target || target.node !== getReferenceEditor() || target.revision !== draftRevision.current
      || target.path !== sessionPathRef.current || target.namespace !== getDraftNamespace() || target.node.value !== target.text) {
      setSkillPickerOpen(false);
      return;
    }
    const next = insertSkill(target.text, target.caret, command.name);
    const canonical = setVisibleDraftText(next.text);
    if (canonical === null) return;
    skillTarget.current = { ...target, revision: draftRevision.current, text: next.text, caret: next.caret };
    preparedSelection.current = { node: target.node, start: next.caret, end: next.caret, direction: "none", text: canonical };
    setSkillPickerOpen(false);
  }, [getReferenceEditor, setVisibleDraftText]);
  const returnSkillFocus = useCallback(() => {
    const target = skillTarget.current;
    return target && target.path === sessionPathRef.current && target.namespace === getDraftNamespace()
      && target.revision === draftRevision.current
      && target.node === getReferenceEditor() && target.node.isConnected ? target.node : false;
  }, [getReferenceEditor]);

  /** Add words after the visible draft (dictation, a message taken back from the queue). */
  const appendToDraft = useCallback((addition: string, separator: string, focus: boolean) => {
    const current = currentProjection();
    const cur = current?.prefix ?? textRef.current;
    const next = separator === " " ? dictatedText(cur, addition) : !cur
      ? addition
      : cur.endsWith(" ") || cur.endsWith("\n")
        ? cur + addition
        : `${cur}${separator}${addition}`;
    const nextProjection = current ? replaceAgentDraftPrefix(current, next) : null;
    setDraftText(nextProjection?.text ?? next, nextProjection);
    if (!focus) return;
    const node = getEditor();
    const path = sessionPathRef.current;
    requestAnimationFrame(() => {
      if (node?.isConnected && node.value === next && path === sessionPathRef.current) {
        node.focus();
        try {
          node.setSelectionRange(next.length, next.length);
        } catch {
          // A detached or hidden field refuses selection; focus is enough.
        }
      }
    });
  }, [currentProjection, getEditor, setDraftText]);

  const [composing, setComposing] = useState(false);
  const composingNow = useRef(false);
  useLayoutEffect(() => {
    composingNow.current = false;
    setComposing(false);
  }, [sessionPath]);
  // The toolbar survives tab changes. Expansion belongs to the draft, not
  // the toolbar, or an empty destination opens with a screenful of editor.
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => { setExpanded(false); }, [sessionPath]);
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const node = getEditor();
    // Measured only while compact: expanded, the field is at its tallest and says nothing about the draft.
    // shortcut: re-measured on edits only, not on rotation or text-size changes; the next keystroke fixes it.
    // An empty editor never needs Expand. Measuring it during the initial
    // commit forced layout of the new transcript as well.
    if (node && !expanded) setOverflowing(visibleText !== "" && node.scrollHeight > node.clientHeight + 1);
  }, [expanded, getEditor, visibleText]);
  const reviewDraftId = useRef<string | null>(null);
  const extensionReady = sendAllowed && !composing && !attachmentsLoading
    && !sendPending && !intakePending && !cleanupPending
    && draftPath === sessionPath;
  const applyExtensionDraft = useCallback((mode: "append" | "replace" | "empty") => {
    if (!extensionDraft || !extensionReady || !sessionPath
      || sessionPathRef.current !== sessionPath
      || persistenceNamespaceRef.current !== getDraftNamespace()) return;
    const current = currentProjection();
    const attachment = getAttachmentOwner().getSnapshot();
    if (attachment.loading || attachment.sending || attachment.pending || attachment.cleanupPending) return;
    if (mode === "empty" && (textRef.current !== "" || readDraft(sessionPath) !== ""
      || attachment.images.length || current)) return;
    if (mode === "append") {
      const prefix = current?.prefix ?? textRef.current;
      const next = prefix ? `${prefix}\n\n${extensionDraft.text}` : extensionDraft.text;
      const projected = current ? replaceAgentDraftPrefix(current, next) : null;
      setDraftText(projected?.text ?? next, projected);
    } else {
      setDraftText(extensionDraft.text);
    }
    try {
      // Consumption follows the draft's durability barrier, never its debounce.
      flushDraft();
      onConsumeExtensionDraft?.(extensionDraft.id);
    } catch {
      setInlineError("Could not save the prepared text. Keep this chat open and try again.");
    }
  }, [currentProjection, extensionDraft, extensionReady, flushDraft, getAttachmentOwner, onConsumeExtensionDraft, sessionPath, setDraftText, setInlineError]);
  useEffect(() => {
    if (!extensionDraft || !extensionReady || !sessionPath) return;
    try {
      // The editor can be empty while its debounce still retains the previous
      // text. Flush our deletion (or adopt another view's draft) before deciding
      // whether this is genuinely empty after composition/disabled input ends.
      flushDraft();
    } catch {
      setInlineError("Could not save the current draft. Prepared text is kept for review.");
      return;
    }
    if (textRef.current !== "" || readDraft(sessionPath) !== "" || images.length || device.snapshot || currentProjection()) {
      reviewDraftId.current = extensionDraft.id;
      return;
    }
    if (reviewDraftId.current !== extensionDraft.id) applyExtensionDraft("empty");
  }, [applyExtensionDraft, currentProjection, device.snapshot, extensionDraft, extensionReady, flushDraft, images.length, sessionPath, setInlineError, text]);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const dictationApi = useMemo(() => {
    try {
      return new DaemonApi(readPairingToken(), window.location.origin);
    } catch {
      return new DaemonApi("", window.location.origin);
    }
  }, [credentialNamespace]);

  // If the editor died before commit(), finish only the interrupted
  // handoff. Never dispatch on a read or clear a replacement photo.
  const [failedCheck, setFailedCheck] = useState<string>();
  useEffect(() => {
    if (!checking || !saving || failedCheck === saving.commandId || draftPath !== sessionPath
      || attachmentsLoading || intakePending || credentialNamespace !== persistenceNamespaceRef.current) return;
    const owner = getAttachmentOwner();
    const clear = owner.captureTextCleanup(text,
      () => removeDraft(sessionPath, credentialNamespace, text), () => readDraft(sessionPath, credentialNamespace));
    let left = false;
    const check = async () => {
      if (!attachmentState.restored) {
        await owner.sync();
        if (!owner.getSnapshot().restored) throw new Error("Could not load the draft photos.");
        return; // The restored snapshot starts the check with the right tray.
      }
      const result = await checkSave(saving, images, () => dictationApi.getReceipt(saving));
      if (left || !result || credentialNamespace !== getDraftNamespace() || owner.getSnapshot().images !== images) return;
      if (result === "missing" || result === "changed") return releaseSave(saving);
      if (result === "all" && images.length) {
        const lease = owner.beginSend(clear);
        if (!lease || !await lease.commit()) return;
      } else if (!clear()) throw new Error("Could not clear the draft.");
      acknowledgeNativeSave(saving, credentialNamespace);
    };
    void check().catch(() => { if (!left) setFailedCheck(saving.commandId); });
    return () => { left = true; };
  }, [checking, saving, failedCheck, draftPath, sessionPath, attachmentsLoading, intakePending, credentialNamespace,
    getAttachmentOwner, text, attachmentState.restored, checkSave, images, dictationApi, releaseSave]);

  const [voiceReview, setVoiceReview] = useState<string | null>(null);
  useLayoutEffect(() => {
    setVoiceReview(null);
    if (!sessionPath) return;
    const insert: InsertVoice = (words, quality, prefix) => {
      if (prefix !== undefined && prefix !== textRef.current) {
        saveVoiceRecovery(sessionPath, credentialNamespace, dictatedText(prefix, words));
        return;
      }
      const message = dictatedText(currentProjection()?.prefix ?? textRef.current, words);
      // The user may still be inspecting an image, file or another sheet.
      // Inserting words must never steal focus or open the keyboard.
      appendToDraft(words, " ", false);
      setVoiceReview(voiceReviewReason(message, quality));
    };
    dictationTargets.set(sessionPath, insert);
    return () => {
      if (dictationTargets.get(sessionPath) === insert) dictationTargets.delete(sessionPath);
    };
  }, [appendToDraft, credentialNamespace, currentProjection, sessionPath]);
  const dictation = useDictation({
    daemonApi: dictationApi,
    scope: sessionPath,
    readPrefix: () => mountedRef.current && sessionPathRef.current === sessionPath
      ? textRef.current : readDraft(sessionPath, credentialNamespace),
    onTranscribed: (words, path, quality, prefix) => {
      if (!path || credentialNamespace !== getDraftNamespace()) return;
      const live = dictationTargets.get(path);
      if (live) { live(words, quality, prefix); return; }
      const stored = readDraft(path, credentialNamespace);
      const message = dictatedText(prefix ?? stored, words);
      if ((prefix !== undefined && prefix !== stored) || !seedDraft(path, message, credentialNamespace)) {
        saveVoiceRecovery(path, credentialNamespace, message);
      }
    },
  });
  const interim = dictation.interimText ?? "";
  const editorText = dictatedText(visibleText, interim);
  const dictating = dictation.status === "requesting" || dictation.status === "recording" || dictation.status === "transcribing";
  useImperativeHandle(draftActionsRef, () => ({
    prepareAgentResponse: addReference,
    quote(target, selection, source) {
      const editor = getReferenceEditor();
      if (!editor || composingNow.current || editor.value !== (currentProjection()?.prefix ?? textRef.current)
        || getAttachmentOwner().getSnapshot().sending) return "Wait for the composer to finish, then try again.";
      if (!selection.trim()) return "Select some text first.";
      if (selection.length > 8000) return source === "change"
        ? "This change exceeds 8,000 characters. Copy the lines you want into your draft."
        : "Choose a shorter excerpt (up to 8,000 characters).";
      const problem = addReference(target, excerptReference(source, selection));
      if (!problem) {
        window.getSelection()?.removeAllRanges();
        editor.focus({ preventScroll: true });
      }
      return problem;
    },
    insertBrief(target, payload) {
      // The editor can look empty while the browser uploads a recording.
      if (dictating || dictation.canRetry) return "Finish or dismiss the chat dictation first.";
      const node = getReferenceEditor();
      const attachment = getAttachmentOwner().getSnapshot();
      if (!node || target !== sessionPathRef.current || target !== draftPath || composingNow.current
        || attachment.loading || attachment.sending || attachment.pending || attachment.cleanupPending) {
        return "Wait for the chat composer to finish, then try again.";
      }
      if (!payload.trim() || leadsWithCommand(payload) || /^@/.test(payload.trimStart())) return "Start the brief with a request, not a command or mention.";
      // Never merge private discussions with existing text, photos or hidden
      // references. Check the IME and another tab as well as React's value.
      if (node.value || textRef.current || readDraft(target) || currentProjection() || attachment.images.length) {
        return "Your chat already has a draft. Finish it first or copy this brief.";
      }
      setDraftText(payload);
      try { flushDraft(); }
      catch { return "The brief is in the chat but could not be saved. Keep a copy."; }
      return null;
    },
    placeForEdit(target, payload) {
      if (target !== sessionPathRef.current || getDraftNamespace() !== persistenceNamespaceRef.current) return "The chat changed. Open it again to edit this message.";
      const node = getEditor();
      if (node) setVisibleDraftText(node.value);
      const next = restoredDraftText(payload, textRef.current);
      setDraftText(next);
      requestAnimationFrame(() => {
        if (!node?.isConnected || node.value !== next || target !== sessionPathRef.current) return;
        node.focus();
        node.setSelectionRange(payload.length, payload.length);
      });
      return null;
    },
  }), [addReference, currentProjection, dictating, dictation.canRetry, draftPath, flushDraft, getAttachmentOwner, getEditor, getReferenceEditor, setDraftText, setVisibleDraftText]);
  useLayoutEffect(() => {
    const editor = getEditor();
    if (editor && interim && document.activeElement !== editor) editor.scrollTop = editor.scrollHeight;
  }, [getEditor, interim]);

  const compactCommand = !!projection && leadsWithCommand(visibleText);
  const slashVisible = isSlashListVisible(visibleText, commands);
  const showSlash =
    !dictating && slashVisible && !slashDismissed && (commands?.length ?? 0) > 0;
  // The `@` token at the caret. Only one popover at a time: the slash list
  // needs a bare `/word`, a mention needs whitespace before `@`, and the
  // command warning below yields to an open file list.
  const rawMention = !dictating && !showSlash && sessionPath && caret !== null && caret <= visibleText.length
    ? mentionAtCaret(visibleText, caret)
    : null;
  const mention = rawMention && rawMention.start !== mentionDismissed ? rawMention : null;
  const mentionListing = useProjectFiles(dictationApi, apiPath, mention ? (mention.dir ? `${mention.dir}/${mention.leaf}` : mention.leaf) : null);
  const mentionEntries = mentionListing.entries;
  const showMention = !!mention && !!mentionEntries && mentionEntries.length > 0;
  const mentionOpen = rawMention !== null;
  useEffect(() => {
    if (!mentionOpen) setMentionDismissed(null);
  }, [mentionOpen]);
  const mentionKey = mention ? `${mention.start}:${mention.dir}:${mention.leaf}` : "";
  useEffect(() => {
    setMentionSelected(0);
  }, [mentionKey]);
  // An agent's model is fixed, so there is nothing to mention it into.
  const rawModelMention = !dictating && !agent && !showSlash && !rawMention && sessionPath && caret !== null && caret <= visibleText.length
    ? modelMentionAtCaret(visibleText, caret) : null;
  const modelMention = rawModelMention && rawModelMention.start !== modelMentionDismissed ? rawModelMention : null;
  const modelMentionEntries = useModelMentionEntries(dictationApi, apiPath, modelMention);
  const showModelMention = !!modelMention && !!modelMentionEntries?.length;
  const modelMentionKey = modelMention ? `${sessionPath}:${modelMention.start}:${modelMention.query}` : "";
  useEffect(() => { setModelMentionSelected(0); }, [modelMentionKey]);
  const modelMentionOpen = rawModelMention !== null;
  useEffect(() => { if (!modelMentionOpen) setModelMentionDismissed(null); }, [modelMentionOpen]);
  // Mount the palette for the warning too. `showSlash` stays false there, so
  // Enter still sends and the arrow keys are not hijacked.
  const mountSlash =
    !dictating && (showSlash || hasCommandToken(visibleText)) &&
    !slashDismissed &&
    !showMention &&
    !showModelMention &&
    (commands?.length ?? 0) > 0;
  useEffect(() => {
    onSlashOpenChange?.(mountSlash || showMention || showModelMention);
  }, [mountSlash, showMention, showModelMention, onSlashOpenChange]);

  useEffect(() => {
    if (!slashVisible) setSlashDismissed(false);
  }, [slashVisible]);

  // A catalogue is a discovery aid, not an exhaustive command validator.
  const blockedCommand = !projection && text.trim() === "/";

  // Dictation errors stay on screen until dismissed or the next recording:
  // the permission help is too long to read in a toast.
  const [dismissedDictationError, setDismissedDictationError] = useState<
    string | null
  >(null);
  useEffect(() => {
    if (dictation.status === "recording" || dictation.status === "transcribing") setDismissedDictationError(null);
  }, [dictation.status]);
  const dictationError =
    (dictation.status === "error" || dictation.status === "denied") &&
      dictation.lastError &&
      dictation.lastError !== dismissedDictationError
      ? dictation.lastError
      : null;
  // A failed or cancelled transcription keeps its recording: offer Retry.
  const dictationNotice =
    dictationError ?? (dictation.status === "idle" && dictation.canRetry ? "Transcription cancelled." : null);
  const { discardRetry: discardDictationRetry } = dictation;

  useEffect(() => {
    const sync = () => {
      if (document.visibilityState !== "hidden") void getAttachmentOwner().sync();
    };
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [getAttachmentOwner]);

  const maybePrewarm = useCallback(() => {
    if (!onPrewarm) return;
    if (!sessionPath) return;
    const now = Date.now();
    const recent = prewarmLastRef.current;
    const key = JSON.stringify([getDraftNamespace(), sessionPath]);
    if (now - (recent.get(key) ?? -Infinity) < 60_000) return;
    for (const [path, at] of recent) if (now - at >= 60_000) recent.delete(path);
    recent.set(key, now);
    onPrewarm();
  }, [onPrewarm, sessionPath]);

  const handleInput = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const node = e.currentTarget;
      // The first correction accepts the visible hypothesis and ends capture.
      // Later recogniser finals cannot overwrite the corrected words.
      if (interim) dictation.cancel();
      setVoiceReview(null);
      setVisibleDraftText(node.value);
      setCaret(node.selectionStart === node.selectionEnd ? node.selectionStart : null);
      setInlineError(null);
    },
    [setVisibleDraftText, setInlineError, interim, dictation.cancel],
  );
  const handleSelect = useCallback((e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const node = e.currentTarget;
    setCaret(node.selectionStart === node.selectionEnd ? node.selectionStart : null);
  }, []);

  const cancelledTileIds = useRef<Set<number>>(new Set());
  const nextPhotoId = useRef(0);
  /** Save a PDF with the conversation and put a reference to it in the draft. */
  const addDocument = useCallback(async (file: File) => {
    const owner = getAttachmentOwner();
    if (!sessionPath?.endsWith(".jsonl")) {
      owner.setError("Send a first message, then attach the PDF.");
      return;
    }
    const problem = pdfProblem(file);
    if (problem) {
      owner.setError(problem);
      return;
    }
    const upload = new AbortController();
    const namespace = getDraftNamespace();
    const tile: PendingFile = { id: nextPhotoId.current++, name: file.name, upload };
    setPendingFiles((pending) => [...pending, tile]);
    try {
      const reference = await new DaemonApi(readPairingToken() ?? "").attachDocument(sessionPath, file, upload.signal);
      if (upload.signal.aborted) return;
      // The chat was left while the file uploaded: the reference joins its saved draft.
      if (!mountedRef.current || sessionPathRef.current !== sessionPath) {
        await getAttachmentDraft(namespace, sessionPath).restoreContent([{ text: reference.text, images: [] }],
          (text, id, references) => restoreSavedDraft(sessionPath, text, namespace, id, references));
        return;
      }
      const refused = addReference(sessionPath, { excerpt: "file", selection: reference.text, identity: `file:${reference.text}`, ...reference });
      if (refused) owner.setError(refused);
    } catch (error) {
      if (!upload.signal.aborted) owner.setError(`Couldn’t attach ${file.name}. ${humanizeDaemonError(error)}`);
    } finally {
      setPendingFiles((pending) => pending.filter((item) => item.id !== tile.id));
    }
  }, [addReference, getAttachmentOwner, sessionPath]);
  const addFiles = useCallback(async (fileList: FileList | File[]) => {
    const owner = getAttachmentOwner();
    const allFiles = Array.from(fileList);
    const imageFiles: File[] = [];
    const textFiles: File[] = [];
    const documents: File[] = [];
    const unsupported: File[] = [];

    for (const file of allFiles) {
      if (file.type.startsWith("image/")) imageFiles.push(file);
      else if (isPdfFile(file)) documents.push(file);
      else if (isTextAttachableFile(file)) textFiles.push(file);
      else unsupported.push(file);
    }

    if (textFiles.length > 0) {
      const { blocks, names, skipped } = await readTextFiles(textFiles);
      if (blocks.length > 0) {
        const current = textRef.current;
        const sep = current.trim().length > 0 ? "\n\n" : "";
        setVisibleDraftText(`${current}${sep}${blocks.join("\n\n")}`);
        showToast(
          names.length === 1 ? `Added ${names[0]} to draft` : `Added ${names.length} files to draft`,
          "info",
        );
      }
      if (skipped.length > 0) {
        owner.setError(`Could not attach ${skipped.join("; ")}.`);
      }
    }

    if (unsupported.length > 0 && unsupported.length === allFiles.length) {
      showToast(UNSUPPORTED_FILE_COPY, "warn");
      return;
    }
    await Promise.all(documents.map(addDocument));

    if (imageFiles.length === 0) return;

    const tiles = imageFiles.map((file) => ({ id: nextPhotoId.current++, name: file.name }));
    setPendingFiles((pending) => [...pending, ...tiles]);
    const failures: string[] = [];
    await Promise.all(tiles.map(async (tile, index) => {
      const file = imageFiles[index];
      if (!file) return;
      try {
        await owner.addFiles([file], async (selected, count) => {
          if (cancelledTileIds.current.has(tile.id)) return { images: [] };
          const result = await intakeFiles(selected, count);
          if (cancelledTileIds.current.has(tile.id)) return { images: [] };
          if (result.error) failures.push(result.error);
          return { images: result.images };
        }, MAX_IMAGES);
      } finally {
        cancelledTileIds.current.delete(tile.id);
        setPendingFiles((pending) => pending.filter((item) => item.id !== tile.id));
      }
    }));
    const firstFailure = failures[0];
    if (firstFailure) owner.setError(failures.length === 1 ? firstFailure :
      `${failures.length} of ${imageFiles.length} photos couldn’t be added. ${firstFailure}`);
  }, [addDocument, getAttachmentOwner, setVisibleDraftText]);

  // Consume content shared into the Android app via ACTION_SEND / ACTION_SEND_MULTIPLE.
  useEffect(() => {
    if (agent) return;
    const consumeShare = () => {
      const payload = takePendingShare();
      if (!payload) return;
      if (payload.text && payload.text.trim()) {
        const current = textRef.current;
        const sep = current.trim().length > 0 ? "\n\n" : "";
        setVisibleDraftText(`${current}${sep}${payload.text.trim()}`);
      }
      if (payload.files && payload.files.length > 0) {
        const files = payload.files.map((item) =>
          base64ToFile(item.name, item.mimeType, item.dataBase64),
        );
        void addFiles(files);
      }
    };
    consumeShare();
    window.addEventListener("omp-share-received", consumeShare);
    return () => window.removeEventListener("omp-share-received", consumeShare);
  }, [agent, addFiles, setVisibleDraftText]);

  const handleFileChange = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const input = e.currentTarget;
      const list = input.files;
      if (!list || list.length === 0) return;
      await addFiles(list);
      input.value = "";
    },
    [addFiles],
  );

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      // An agent takes text only: let the browser paste whatever text came with it.
      if (agent) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      let foreignFile = false;
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f && (f.type.startsWith("image/") || isPdfFile(f) || isTextAttachableFile(f))) files.push(f);
          else if (f) foreignFile = true;
        }
      }
      // A pasted archive used to vanish without a word; say what is accepted.
      if (foreignFile && files.length === 0) showToast(UNSUPPORTED_FILE_COPY, "warn");
      if (files.length > 0) {
        // Attaching the image must not eat the text. Copying a passage and a
        // screenshot together is one clipboard event, and preventDefault used
        // to cancel the whole paste, so the words were silently discarded and
        // only the picture arrived. Insert the text ourselves.
        e.preventDefault();
        const pastedText = e.clipboardData?.getData("text/plain") ?? "";
        if (pastedText) {
          if (interim) dictation.cancel();
          const field = e.currentTarget;
          const start = field.selectionStart ?? field.value.length;
          const end = field.selectionEnd ?? start;
          const canonical = setVisibleDraftText(
            `${field.value.slice(0, start)}${pastedText}${field.value.slice(end)}`,
          );
          if (canonical !== null) preparedSelection.current = {
            node: field, start: start + pastedText.length, end: start + pastedText.length,
            direction: "none", text: canonical,
          };
        }
        await addFiles(files);
      }
    },
    [addFiles, agent, setVisibleDraftText, interim, dictation.cancel],
  );

  const handleRemoveImage = useCallback((idx: number) => {
    const owner = getAttachmentOwner();
    const removed = owner.removeImage(idx);
    if (!removed) return;
    showToast("Photo removed", "info", { label: "Undo", onClick: () => owner.restoreImage(idx, removed) }, { kind: "undo", durationMs: 5000 });
  }, [getAttachmentOwner]);

  const findCommand = useCallback(
    (rawName: string): OmpCommand | undefined => {
      return findCatalogueCommand(commands, rawName);
    },
    [commands],
  );

  const handleSlashPick = useCallback(
    async (name: string) => {
      const attachmentDraft = getAttachmentOwner();
      const draftText = textRef.current;
      const retry = attachmentDraft.retryCleanup();
      if (retry) { await retry; return; }
      try {
        if (attachmentDraft.path) await assertNoPendingEdit(attachmentDraft.path, attachmentDraft.namespace);
      } catch (error) {
        attachmentDraft.setError(humanizeDaemonError(error));
        return;
      }
      // Reservation reads may outlive this keyed composer or credential.
      if (!mountedRef.current || attachmentDraft.path !== sessionPathRef.current ||
        attachmentDraft.namespace !== getDraftNamespace() || textRef.current !== draftText) return;
      if (currentProjection()) {
        setInlineError(COMPACT_COMMAND_ERROR);
        return;
      }
      const cmd = findCommand(name);
      // Templates and skills stay editable in this draft, including photos.
      // Native command-name/alias precedence has already selected `cmd`.
      if (device.snapshot || attachmentDraft.getSnapshot().images.length > 0 || cmd?.source === "prompt" || cmd?.source === "skill" || cmd?.source === "skills") {
        const next = `/${(cmd?.name ?? name).replace(/^\/+/, "")} `;
        setDraftText(next);
        setSlashDismissed(true);
        requestAnimationFrame(() => {
          const node = getReferenceEditor();
          if (!node || node.value !== next) return;
          node.focus();
          node.setSelectionRange(next.length, next.length);
        });
        return;
      }
      if (cmd?.shape === "pick" && cmd.picker) {
        onOpenPicker?.(cmd.picker);
        setDraftText("");
        setSlashDismissed(true);
        return;
      }
      if (cmd && onRunCommand) {
        onRunCommand(cmd);
        setDraftText("");
        setSlashDismissed(true);
        return;
      }
      // An unknown name, or no runner wired: put the command in the draft so
      // its arguments can follow.
      const commandName = cmd?.name ?? name;
      setDraftText(`${commandName.startsWith("/") ? commandName : `/${commandName}`} `);
      setSlashDismissed(false);
      requestAnimationFrame(() => getEditor()?.focus());
    },
    [currentProjection, device.snapshot, findCommand, getAttachmentOwner, getEditor, getReferenceEditor, onOpenPicker, onRunCommand, setDraftText, setInlineError],
  );

  // The lease, tray and current text editor survive the App's keyed remount.
  // While a turn runs a plain send carries the remembered Steer/Queue mode;
  // `interrupt` comes only from the long-press sheet and is never remembered.
  // `part` is what a viewer sends of the draft; the rest of it stays as it is.
  // Resolves to whether the message is on its way.
  const handleSend = useCallback(async (interrupt = false, part?: DraftPart): Promise<boolean> => {
    if (!sendAllowed || checking || composingNow.current || dictating || uploading) return false;
    const focusedEditor = getEditor();
    const restoreFocus = focusedEditor !== null && document.activeElement === focusedEditor;
    const attachmentDraft = getAttachmentOwner();
    const retry = attachmentDraft.retryCleanup();
    if (retry) return retry;
    try { attachmentDraft.settleRecoveryText(); }
    catch (error) {
      attachmentDraft.setError(humanizeDaemonError(error));
      return false;
    }
    const current = currentProjection();
    if (!part && current && leadsWithCommand(current.prefix)) {
      setInlineError(COMPACT_COMMAND_ERROR);
      return false;
    }
    const payloadText = part ? part.references.map(({ text: words }) => words).join("\n\n") : textRef.current;
    const context = part ? null : device.snapshot;
    if (context && leadsWithCommand(payloadText)) return false;
    const photos = part?.images ?? attachmentDraft.getSnapshot().images;
    if (!payloadText.trim() && !photos.length) return false;
    if (imagesTooLargeToSend(photos)) {
      setInlineError(PAYLOAD_TOO_LARGE_COPY);
      return false;
    }
    const sendPath = attachmentDraft.path;
    const revision = after();
    const draftGeneration = currentDraftGeneration();
    const namespace = attachmentDraft.namespace;
    // Lock and snapshot the exact tap before any async storage check. Otherwise
    // a second tap could submit the next draft, even as a shell command.
    const lease = attachmentDraft.beginSend(part ? attachmentDraft.captureReferenceCleanup(
      part.references,
      (imageIds) => {
        keepComments(namespace, sendPath, null);
        return takeFromDraft(sendPath, namespace, part.references, imageIds);
      },
    ) : attachmentDraft.captureTextCleanup(
      payloadText,
      () => removeDraft(sendPath, namespace, payloadText),
      () => readDraft(sendPath, namespace),
    ), photos);
    if (!lease) return false;
    try {
      if (sendPath) await assertNoPendingEdit(sendPath, namespace);
    } catch (error) {
      lease.fail(humanizeDaemonError(error));
      return false;
    }
    if (composingNow.current || !mountedRef.current || sendPath !== sessionPathRef.current || namespace !== getDraftNamespace()) {
      lease.fail("Message not sent. Check your draft before sending again.");
      return false;
    }
    if (!part) {
      // Sending moves on from a failed dictation; its kept recording goes.
      discardDictationRetry();
      // The message is on its way: the next draft starts compact.
      setExpanded(false);
    }
    let submitted: typeof saving;
    const beforeSave: BeforeSave = (sessionPath, commandId) => {
      if (currentDraftGeneration() !== draftGeneration) throw new Error("The draft was cleared before it could be sent.");
      // The mark is for a draft that is the message, and clears all of it after a crash.
      if (part) return;
      const intent = { sessionPath, commandId };
      const recoveries = markSaving(payloadText, intent);
      submitted = intent;
      return recoveries;
    };
    let saved = false;
    const commit = () => {
      if (!saved) {
        saved = true;
        haptic("light");
        setJustSent(true);
        // Accepted, so it is history; a refused send is not.
        if (!part) device.clear();
        recordPromptHistory(payloadText, namespace);
        historyNav.current = null;
      }
      return lease.commit();
    };
    try {
      const delivery = interrupt ? "interrupt" : deliveryForSend(busy, sendMode, canQueue);
      await onSend(withDeviceContext(payloadText, context), lease.images.map(({ data, mimeType }) => ({ data, mimeType })), sendPath, commit, delivery, !!(part ?? current)?.references.length, beforeSave, revision);
      await commit();
    } catch (error) {
      if (!saved && submitted && !(error instanceof NativeOutboxError && error.code === "unconfirmed")) {
        try { releaseSave(submitted); } catch { /* Keep the marker and check it. */ }
      }
      lease.fail(humanizeDaemonError(error));
    } finally {
      if (restoreFocus && focusedEditor?.isConnected &&
        (document.activeElement === document.body || document.activeElement === focusedEditor)) {
        focusedEditor.focus({ preventScroll: true });
      }
    }
    return saved;
  }, [after, busy, canQueue, checking, markSaving, releaseSave, currentProjection, device.snapshot, device.clear, dictating, discardDictationRetry, getAttachmentOwner, getEditor, onSend, sendAllowed, sendMode, setInlineError, uploading]);

  /**
   * The comments and their pictures, from the viewer they were made in. The
   * composer is out of sight there, so whatever else is in the draft stays.
   */
  const sendComments = async (): Promise<string | null> => {
    const draft = currentProjection();
    const references = draft?.references.filter(({ excerpt }) => excerpt === "comment") ?? [];
    if (!draft || !references.length) return "There is no comment to send.";
    const pictures = new Set(references.map((reference) => reference.excerpt === "comment" && reference.comment.picture));
    const owner = getAttachmentOwner();
    const photos = owner.getSnapshot().images;
    const images = photos.filter(({ recoveryId }) => recoveryId !== undefined && pictures.has(recoveryId));
    const isAll = !draft.prefix && !device.snapshot && references.length === draft.references.length && images.length === photos.length;
    if (await handleSend(false, isAll ? undefined : { references, images })) return null;
    return owner.getSnapshot().error ?? "The message could not be sent yet. Try again in a moment.";
  };
  useLayoutEffect(() => { sendCommentsNow.current = sendComments; });

  const handlePromptSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!sendAllowed) return;
      // An explicit tap submits the draft, even if discovery has suggestions.
      // Only the keyboard palette owns Enter; a lone slash has no invocation.
      if (!getAttachmentOwner().getSnapshot().cleanupPending && !currentProjection() && blockedCommand) return;
      // Only a tap gets here mid-composition: the textarea keeps Enter.
      const editor = getEditor();
      if (composingNow.current && editor) {
        commitComposition(editor);
        composingNow.current = false;
        setComposing(false);
      }
      await handleSend();
    },
    [blockedCommand, currentProjection, getAttachmentOwner, getEditor, handleSend, sendAllowed],
  );

  const pickMention = useCallback((entry: MentionEntry) => {
    if (!mention) return;
    const next = applyMention(visibleText, mention, entry);
    const canonical = setVisibleDraftText(next.text);
    if (canonical === null) return;
    const node = getEditor();
    if (node) {
      preparedSelection.current = { node, start: next.caret, end: next.caret, direction: "none", text: canonical };
      requestAnimationFrame(() => {
        if (node.isConnected) node.focus();
      });
    }
    setCaret(next.caret);
    setMentionSelected(0);
  }, [getEditor, mention, setVisibleDraftText, visibleText]);

  const pickModelMention = useCallback((entry: ModelMentionEntry) => {
    if (!modelMention) return;
    const next = applyModelMention(visibleText, modelMention, entry);
    const canonical = setVisibleDraftText(next.text);
    if (canonical === null) return;
    const node = getEditor();
    if (node) {
      preparedSelection.current = { node, start: next.caret, end: next.caret, direction: "none", text: canonical };
      requestAnimationFrame(() => {
        if (node.isConnected && node.value === next.text) node.focus();
      });
    }
    setCaret(next.caret);
    setModelMentionSelected(0);
  }, [getEditor, modelMention, setVisibleDraftText, visibleText]);

  /**
   * Up/Down through prompts this device sent, as in the TUI: Up starts only
   * from an empty field, and only from its first line (last line for Down),
   * so arrows still move the caret inside a multi-line prompt. Down past the
   * newest entry returns to the empty field.
   */
  const recallHistory = useCallback((node: HTMLTextAreaElement, direction: "older" | "newer"): boolean => {
    const value = node.value;
    const nav = historyNav.current;
    const navigating = nav !== null && value === nav.shown;
    if (!navigating) historyNav.current = null;
    if (node.selectionStart !== node.selectionEnd) return false;
    const edge = direction === "older"
      ? !value.slice(0, node.selectionStart).includes("\n")
      : !value.slice(node.selectionEnd).includes("\n");
    if (!edge || (!navigating && (direction === "newer" || value !== ""))) return false;
    const list = readPromptHistory(persistenceNamespaceRef.current);
    const next = stepPromptHistory(navigating ? nav.index : -1, list.length, direction);
    if (next === null) return false;
    const shown = next === -1 ? "" : (list[next]?.text ?? "");
    historyNav.current = next === -1 ? null : { index: next, shown };
    setDraftText(shown);
    preparedSelection.current = { node, start: shown.length, end: shown.length, direction: "none", text: shown };
    return true;
  }, [setDraftText]);

  const linkKind = useLinkIndicator().kind;
  const linkDown = linkKind === "unreachable" || linkKind === "offline" || linkKind === "daemon-down";
  const [dismissedReply, setDismissedReply] = useState<ReplyOffer | null>(null);
  const available = replyOffer && replyOffer.sessionPath === sessionPath && draftPath === sessionPath
    && !agent && !busy && !stopping && !dictating && !pendingSends.some(entry => !entry.beforeWindow)
    ? replyOffer : null;
  const canInsert = extensionReady && !device.snapshot && !extensionDraft && !sendBlockedReason && !dictation.canRetry && !interim;
  const offered = available && inlineReplyAllowed && canInsert && !linkDown
    && !(dismissedReply?.sessionPath === sessionPath && dismissedReply?.id === available.id)
    && !editorText && !text && !images.length && !pendingFiles.length && !projection ? available : null;

  const [alternative, setAlternative] = useState<{ offer: ReplyOffer; index: number } | null>(null);
  const replyIndex = alternative && alternative.offer.sessionPath === offered?.sessionPath
    && alternative.offer.id === offered.id && alternative.index < offered.choices.length ? alternative.index : 0;
  const reply = offered?.choices[replyIndex];
  const insertReply = (source: "inline" | "space" | "menu" = "inline", choice = reply) => {
    // The IME, another window and the attachment owner can all change the
    // draft between opening the menu and tapping. Never replace an edit.
    const manual = source === "menu";
    if (!choice || !available || !canInsert || (!manual && !offered) || !sessionPath
      || available.sessionPath !== sessionPathRef.current || composingNow.current
      || persistenceNamespaceRef.current !== getDraftNamespace()) return false;
    const node = getEditor();
    const attachment = getAttachmentOwner().getSnapshot();
    if (!node || node.value !== (source === "space" ? " " : visibleText) || textRef.current !== text
      || (!manual && (currentProjection() || attachment.images.length)) || leadsWithCommand(visibleText) || visibleText.includes(choice)
      || attachment.loading || attachment.pending || attachment.sending || attachment.cleanupPending) return false;
    try { flushDraft(); } catch { return false; }
    if (readDraft(sessionPath) !== text) return false;
    const next = visibleText ? `${visibleText}\n\n${choice}` : choice;
    const canonical = setVisibleDraftText(next);
    if (canonical === null) return false;
    preparedSelection.current = { node, start: next.length, end: next.length, direction: "none", text: canonical };
    setCaret(next.length);
    if (!manual) node.focus({ preventScroll: true });
    try { flushDraft(); }
    catch { setInlineError("The reply is in your draft but could not be saved. Keep a copy."); }
    if (!manual) haptic("selection");
    return true;
  };

  const handleTextareaKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      const plain = !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey;
      if (showModelMention && modelMention && modelMentionEntries) {
        const last = modelMentionEntries.length - 1;
        if ((e.key === "ArrowDown" || e.key === "ArrowUp") && plain) {
          e.preventDefault();
          setModelMentionSelected(index => e.key === "ArrowDown" ? Math.min(index + 1, last) : Math.max(index - 1, 0));
          return;
        }
        if ((e.key === "Enter" || e.key === "Tab") && plain) {
          e.preventDefault();
          const entry = modelMentionEntries[Math.min(modelMentionSelected, last)];
          if (entry && !e.repeat) pickModelMention(entry);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setModelMentionDismissed(modelMention.start);
          return;
        }
      }
      if (showMention && mention && mentionEntries) {
        const last = mentionEntries.length - 1;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const down = e.key === "ArrowDown";
          setMentionSelected((i) => (down ? Math.min(i + 1, last) : Math.max(i - 1, 0)));
          return;
        }
        if ((e.key === "Enter" || e.key === "Tab") && plain) {
          // Preventing default also stops PromptInputTextarea's submit.
          e.preventDefault();
          const entry = mentionEntries[Math.min(mentionSelected, last)];
          if (entry && !e.repeat) pickMention(entry);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setMentionDismissed(mention.start);
          return;
        }
      }
      if ((e.key === "ArrowUp" || e.key === "ArrowDown") && plain && !projection
        && recallHistory(e.currentTarget, e.key === "ArrowUp" ? "older" : "newer")) {
        e.preventDefault();
        // The slash palette moves its highlight from a window listener; a
        // recalled `/cmd` is history being browsed, not a palette move.
        e.stopPropagation();
        return;
      }
      if (showSlash && e.key === "Enter" && !e.shiftKey) {
        // Suppress the newline and the form submit, but let the event keep
        // travelling: the palette picks the highlighted command from a
        // listener on `window`. This used to call stopPropagation as well,
        // which killed the native event at the React root, so Enter did
        // nothing whatsoever — no pick and no send — and only a tap worked.
        e.preventDefault();
        // Except a builtin typed out in full: Enter runs it, as in the TUI,
        // instead of a pick opening its subcommand list (`/session` printed
        // nothing and showed a menu). Pickers and argument sheets still win.
        const typed = /^\/([^\s/]+)$/.exec(visibleText.trim())?.[1];
        const exact = typed ? findCatalogueCommand(commands, typed) : undefined;
        if (!e.repeat && exact?.source === "builtin" && (exact.shape === "drill" || exact.shape === "prompt")) {
          e.stopPropagation();
          void handleSend();
          return;
        }
      }
      if (e.key === "Escape" && showSlash) {
        e.preventDefault();
        setSlashDismissed(true);
      }
      if (e.key.length === 1 || e.key === "Enter" || e.key === "Backspace") {
        maybePrewarm();
      }
    },
    [commands, handleSend, maybePrewarm, mention, mentionEntries, mentionSelected, pickMention, modelMention, modelMentionEntries, modelMentionSelected, pickModelMention, projection, recallHistory, showMention, showModelMention, showSlash, visibleText],
  );

  // Browsing commands must not become a persisted "/" draft. The existing
  // palette has its own search field; typed slash commands still work inline.
  const openCommands = useCallback(() => openPalette(null, "/"), []);


  const hasExcerpt = projection?.references.some(item => item.excerpt);
  // Marked pictures belong to the comments on them, and come and go with those.
  const commentPictures = useMemo(() => new Set(resultComments.comments.map((comment) => comment.picture)), [resultComments.comments]);
  const otherReferences = useMemo(() => (projection?.references ?? []).filter((item) => item.excerpt !== "comment"), [projection?.references]);
  const looseImages = images.filter((image) => !image.recoveryId || !commentPictures.has(image.recoveryId));
  const hasContent = text.trim().length > 0 || images.length > 0;
  // An agent only ever receives a message: `!cmd` and `/btw` are the main chat's routes.
  const action = agent
    ? { label: "Send" as const, description: null }
    : composerAction(text, commands, images.length > 0 || intakePending, !!projection?.references.length);
  const sendable = hasContent || intakePending || cleanupPending;
  const stopVisible = busy && stopAllowed;
  const [focused, setFocused] = useState(false);
  // Ghost-text predictive completion powered by omp's live `predict_word` RPC.
  // The daemon short-circuits to null when no warm child is attached, so typing
  // in cold/desktop chats stays zero-cost without ever spawning a 280 MiB child.
  const saver = usePerformance().profile.lean;
  const predictionBackoff = useRef(0);
  useEffect(() => { predictionBackoff.current = 0; }, [apiPath, predictionAllowed]);
  const [prediction, setPrediction] = useState<{ path: string; text: string; cursor: number; suggestion: string } | null>(null);
  useEffect(() => {
    setPrediction(null);
    if (
      !focused ||
      saver || !predictionAllowed || busy ||
      dictating ||
      !controller ||
      agent ||
      !apiPath ||
      !readPairingToken() ||
      linkDown ||
      composing ||
      showMention ||
      showModelMention ||
      mountSlash ||
      visibleText.length < 4 ||
      visibleText.startsWith("/") ||
      visibleText.startsWith("!")
    ) {
      return;
    }
    const cursor = caret ?? visibleText.length;
    if (cursor < 4 || cursor > visibleText.length || /\s/.test(visibleText[cursor - 1]!)) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      if (document.visibilityState === "hidden" || apiPath !== sessionPathRef.current) return;
      void dictationApi
        .predictWord(apiPath, visibleText, cursor, abort.signal)
        .then((res) => {
          if (abort.signal.aborted) return;
          predictionBackoff.current = res.suggestion ? 0 : Math.min(1200, predictionBackoff.current + 300);
          if (res.suggestion) setPrediction({ path: apiPath, text: visibleText, cursor, suggestion: res.suggestion });
        })
        .catch(() => {
          if (!abort.signal.aborted) predictionBackoff.current = 3000;
        });
    }, (visibleText.length > 1024 ? 650 : 300) + predictionBackoff.current);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [
    focused,
    saver,
    busy,
    predictionAllowed,
    controller,
    agent,
    apiPath,
    linkDown,
    dictating,
    composing,
    showMention,
    showModelMention,
    mountSlash,
    visibleText,
    caret,
    dictationApi,
  ]);

  const activePrediction =
    prediction && prediction.path === apiPath && prediction.cursor === (caret ?? visibleText.length) && prediction.text === visibleText && prediction.suggestion.length > 0
      ? prediction
      : null;

  const acceptPrediction = useCallback(() => {
    if (!activePrediction) return;
    const { cursor, suggestion } = activePrediction;
    const next = visibleText.slice(0, cursor) + suggestion + visibleText.slice(cursor);
    const nextCaret = cursor + suggestion.length;
    const canonical = setVisibleDraftText(next);
    if (canonical === null) return;
    const node = getEditor();
    if (node) {
      preparedSelection.current = {
        node,
        start: nextCaret,
        end: nextCaret,
        direction: "none",
        text: canonical,
      };
    }
    setCaret(nextCaret);
    setPrediction(null);
    haptic("selection");
    if (apiPath) {
      void dictationApi.predictWordFeedback(apiPath, visibleText, cursor, true, suggestion);
    }
  }, [activePrediction, visibleText, setVisibleDraftText, getEditor, apiPath, dictationApi]);

  const [annotatingIndex, setAnnotatingIndex] = useState<number | null>(null);
  useEffect(() => {
    setAnnotatingIndex(null);
  }, [sessionPath]);
  useEffect(() => {
    if (annotatingIndex !== null && !images[annotatingIndex]) {
      setAnnotatingIndex(null);
    }
  }, [annotatingIndex, images]);
  const call = useCall();
  const inCall = !agent && call.sessionPath !== null && call.sessionPath === sessionPath;
  // Steer | Queue only matters when there is a running turn to join; it
  // arrives with focus (the keyboard), not under the thumb on the first keystroke.
  const modeContext = { running: busy, hasContent, canQueue, canInterrupt };
  const showSendModes = !inCall && action.label === "Send" && !dictating && sendAllowed && sendModeChoiceVisible({ ...modeContext, focused });
  const canStopAndSend = action.label === "Send" && stopAllowed && sendAllowed && stopAndSendAvailable(modeContext);
  const [stopAndSendOpen, setStopAndSendOpen] = useState(false);
  const sendPress = useLongPress(() => setStopAndSendOpen(true));
  const sendRef = useRef<HTMLButtonElement | null>(null);
  const sendDisabled = !sendAllowed || !sendable || attachmentsLoading || intakePending
    || (!cleanupPending && (blockedCommand || device.conflict)) || sendPending;
  useEffect(() => {
    if (!justSent) return;
    const timer = window.setTimeout(() => setJustSent(false), SENT_REST_MS);
    return () => window.clearTimeout(timer);
  }, [justSent]);
  // With nothing to send, the running turn's Stop takes Send's place. A draft,
  // a dictation or a call needs that place, and Stop then waits above the card.
  const stopInSlot = stopVisible && !sendable && !dictating && !inCall;
  const controlsAbove = showSendModes || (stopVisible && !stopInSlot);
  // The model has a place while a message is being written, so a chat at rest is not asked to look at it.
  // The field then takes a row of its own: beside the model, a phone leaves it a few words.
  const modelStore = !agent && !directorMode && onOpenModelPicker && !dictating && (focused || sendable)
    ? controller?.getStore() : undefined;
  const stacked = dictating || expanded || modelStore !== undefined;
  const stopProps = {
    type: "button" as const,
    "aria-busy": stopping,
    disabled: stopping,
    "data-testid": "composer-stop-btn",
    onPointerDown: (event: React.PointerEvent) => event.preventDefault(),
    onClick: onStop,
  };
  const formRef = useRef<HTMLFormElement | null>(null);
  const compactHeight = useRef(0);
  const followDraftEnd = useRef(false);
  const toggleExpanded = () => {
    if (!expanded) compactHeight.current = formRef.current?.offsetHeight ?? 0;
    // Collapsing leaves the top line where it was and can hide the caret.
    // Follow the end only if it was in view, never while reading above it.
    const node = getEditor();
    followDraftEnd.current = !!node && node.selectionStart === node.value.length &&
      node.scrollHeight - node.clientHeight - node.scrollTop < parseFloat(getComputedStyle(node).lineHeight);
    setExpanded(!expanded);
  };
  useLayoutEffect(() => {
    if (followDraftEnd.current) {
      followDraftEnd.current = false;
      const node = getEditor();
      if (node) node.scrollTop = node.scrollHeight;
    }
    const card = formRef.current;
    if (!expanded || !card || !compactHeight.current || prefersReducedMotion()) return;
    // Animating the editor's height ran ResizeObserver and moved the entire
    // transcript every frame. Lay it out once and reveal from the toolbar up.
    const growth = card.offsetHeight - compactHeight.current;
    if (growth <= 0) return;
    const animation = card.animate([
      { clipPath: `inset(${growth}px 0 0 round 28px)` },
      { clipPath: "inset(0 0 0 round 28px)" },
    ], { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" });
    return () => animation.cancel();
  }, [expanded, getEditor]);

  // Steer / Queue can vanish with the reply's footer, then a suggestion
  // can wrap. Waiting for ResizeObserver left the old padding in the first
  // paint of each. Measure after the field's layout effect has added its
  // inline hint, but before the transcript settles for this frame.
  useLayoutEffect(() => {
    if (agent) return;
    queueMicrotask(() => {
      const el = composerRef.current;
      if (el) setComposerHeight(el.getBoundingClientRect().height);
    });
  }, [agent, controlsAbove, focused, reply]);

  // Moving the whole card with the keyboard does not change its height;
  // reading its position on each viewport scroll forced a layout per frame.
  // Other resizes, including typing, need no measurement on each render.
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el || agent) return;
    const ro = new ResizeObserver(([entry]) => setComposerHeight(entry?.borderBoxSize[0]?.blockSize ?? el.offsetHeight));
    heightOwner = ro;
    ro.observe(el, { box: "border-box" });
    return () => {
      ro.disconnect();
      // Switching chats can replace the editor in this same commit. Clearing
      // its height in between made Chromium lay out the incoming transcript
      // at 7rem, then again at the very same height we just threw away.
      queueMicrotask(() => {
        if (heightOwner !== ro) return;
        heightOwner = null;
        document.documentElement.style.removeProperty("--composer-height");
      });
    };
  }, [agent]);

  return (
    // The anchor takes no height: the composer floats over the transcript
    // (which pads itself by --composer-height) instead of reserving a strip.
    // An agent's card is in flow instead, under the agent's own transcript.
    <div className={agent ? "shrink-0" : "relative h-0 shrink-0"}>
      <div
        ref={composerRef}
        className={agent
          ? "w-full pb-[max(env(safe-area-inset-bottom),0.5rem)] pt-1.5"
          : "absolute inset-x-0 bottom-0 z-raised mx-auto w-full max-w-[48rem] pl-[max(0.75rem,env(safe-area-inset-left))] pr-[max(0.75rem,env(safe-area-inset-right))] composer-dock pt-1"}
      >
        {/* Scrim: solid page colour behind the banners and the composer, fading in over its top 40px (ChatGPT's).
          The old "no backdrop band" stance avoided a translucent black fade smudging the reply; text
          scrolling under the pills and the Down button is the worse failure. Styled in styles.css. */}
        {agent ? null : <div aria-hidden className="composer-scrim pointer-events-none absolute inset-x-0 bottom-0 top-0 -z-10" />}
        {above ? <div className="-mx-3 flex flex-col pt-2">{above}</div> : null}
        {extensionDraft ? <details key={extensionDraft.id} className="group/extension-draft mb-2 rounded-xl bg-surface-2 px-4 text-meta" data-testid="extension-editor-draft">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-muted-foreground [&::-webkit-details-marker]:hidden">
            {extensionDraft.text === "" ? "An extension wants to clear your draft" : "An extension wrote a draft"}
            <ChevronDownIcon aria-hidden className="size-4 shrink-0 text-tertiary transition-transform group-open/extension-draft:rotate-180" strokeWidth={1.5} />
          </summary>
          {extensionDraft.text !== "" ? <pre className="mb-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-sans text-ui">{extensionDraft.text}</pre> : null}
          <div className="flex flex-wrap gap-3 pb-3">
            {extensionDraft.text !== "" ? <Button type="button" size="sm" disabled={!extensionReady} onClick={() => applyExtensionDraft("append")}>Add</Button> : null}
            <Button type="button" size="sm" disabled={!extensionReady} onClick={() => applyExtensionDraft("replace")}>{extensionDraft.text === "" ? "Clear" : "Replace"}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => {
              try { onConsumeExtensionDraft?.(extensionDraft.id); }
              catch { setInlineError("Couldn’t dismiss that. Try again."); }
            }}>Dismiss</Button>
          </div>
        </details> : null}
        {checking && saving?.commandId === failedCheck ? (
          <Notice tone="warning" testId="draft-save-check" className="mb-2" action={{ label: "Retry", onClick: () => setFailedCheck(undefined) }}>
            Could not check whether your message was saved. Retry checks without sending it again.
          </Notice>
        ) : null}
        {storageError ? (
          <Notice tone="warning" testId="draft-storage-warning" className="mb-2"
            action={{
              label: "Retry", onClick: () => {
                try { flushDraft(); } catch { /* The warning stays until the write succeeds. */ }
              }
            }}>
            Draft not saved. Copy it before closing Pulse, or free up space and try again.
          </Notice>
        ) : null}
        {inlineError ? (
          <Notice
            tone="danger"
            className="mb-2"
            action={/no images found|try a jpeg or png/i.test(inlineError) && !intakePending
              ? { label: "Choose image", onClick: () => fileRef.current?.click() }
              : /fewer photos|remove one to add another/i.test(inlineError) && images.length
                ? { label: "Review images", onClick: () => formRef.current?.querySelector<HTMLButtonElement>('[data-testid="attachment-remove"]')?.focus() }
                : inlineError === COMPACT_COMMAND_ERROR ? { label: "Edit as text", onClick: editFullDraft }
                  : errorRecoveryAction(inlineError, onOpenModelPicker)}
            onDismiss={() => setInlineError(null)}
            testId="composer-error"
          >
            {inlineError}
          </Notice>
        ) : null}
        {sessionPath && !dictating ? (
          <VoiceRecovery path={sessionPath} namespace={credentialNamespace} reason={voiceReview} onDismiss={() => setVoiceReview(null)}
            onInsert={words => appendToDraft(words, "\n\n", true)} />
        ) : null}
        {dictationNotice ? (
          <DictationNotice
            dictation={dictation}
            message={dictationNotice}
            className="mb-2"
            onDismiss={() => {
              setDismissedDictationError(dictationNotice);
              discardDictationRetry();
            }}
          />
        ) : null}
        {compactCommand && !inlineError ? <Notice tone="warning" className="mb-2" testId="compact-reference-command-warning" action={{ label: "Edit as text", onClick: editFullDraft }}>{COMPACT_COMMAND_ERROR}</Notice> : null}

        {mention && mentionEntries !== null ? (
          <MentionPicker id={mentionListId} entries={mentionEntries} selected={Math.min(mentionSelected, mentionEntries.length - 1)} onPick={pickMention} truncated={mentionListing.truncated} error={mentionListing.error} />
        ) : null}
        {showModelMention && modelMentionEntries ? (
          <ModelMentionPicker entries={modelMentionEntries} selected={Math.min(modelMentionSelected, modelMentionEntries.length - 1)} onPick={pickModelMention} />
        ) : null}

        {mountSlash ? (
          <SlashPalette
            commands={commands}
            onClose={handleSlashClose}
            onPick={handleSlashPick}
            text={visibleText}
          />
        ) : null}

        <input
          accept="image/*"
          multiple
          onChange={handleFileChange}
          ref={fileRef}
          className="hidden"
          type="file"
        />
        <input
          // No `accept`: Android greys out source files it has no type for.
          multiple
          onChange={handleFileChange}
          ref={documentRef}
          className="hidden"
          type="file"
        />
        <input
          accept="image/*"
          capture="environment"
          onChange={handleFileChange}
          ref={cameraRef}
          className="hidden"
          type="file"
        />

        <div className="flex flex-wrap gap-x-2">
          {sendBlockedReason ? (
            <p data-testid="composer-send-blocked" className="mb-1.5 flex w-full items-start gap-1.5 px-2 text-meta text-muted-foreground">
              <InfoIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>{sendBlockedReason}</span>
            </p>
          ) : null}
          {controlsAbove ? (
            <div className="mb-1 flex min-h-11 flex-auto items-center justify-between gap-2">
              {showSendModes ? (
                <Segmented
                  aria-label="When to send"
                  testId="send-mode"
                  options={SEND_MODE_OPTIONS}
                  value={sendMode}
                  onChange={(mode) => onSendModeChange?.(mode)}
                  className="h-8 w-40 max-w-full [&>button]:px-2"
                />
              ) : null}
              {stopVisible && !stopInSlot ? (
                <Button
                  {...stopProps}
                  variant="ghost"
                  className="ml-auto min-h-11 shrink-0 gap-2 rounded-full px-3 text-meta font-medium"
                >
                  {stopping ? <Spinner size={14} label={null} /> : <SquareIcon aria-hidden className="size-3 fill-current" />}
                  {stopping ? "Stopping" : "Stop"}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {agent ? (
          <div className="flex min-w-0 items-center justify-between px-1">
            <ReadOnlyModelChip model={agent.model} level={agent.level} />
            <ContextChip percent={contextPercent} readOnly />
          </div>
        ) : null}

        {tabs}
        {inCall ? <CallBar call={call} /> : null}
        <form
          ref={formRef}
          onSubmit={handlePromptSubmit}
          onFocus={(event) => {
            // Only the field: a tap on + or the microphone is not the start of a message.
            if ((event.target as Node) === getEditor()) setFocused(true);
            // A dead link is known before the message is finished, not after it fails.
            controller?.noteUserActivity();
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
          }}
          data-testid="composer-card"
          // Hidden, not unmounted: the draft and its photos wait out the call.
          className={inCall ? "hidden" : COMPOSER_CARD_CLASS}
        >
          {device.chip}
          {looseImages.length > 0 || pendingFiles.length > 0 ? (
            <div className="px-3 pt-3" data-testid="composer-attachments">
              <AttachmentStrip
                images={looseImages}
                attached={images.length}
                pendingFiles={pendingFiles}
                onAnnotate={agent ? undefined : (idx) => setAnnotatingIndex(images.indexOf(looseImages[idx]!))}
                onCancelPending={(id) => {
                  const upload = pendingFiles.find((item) => item.id === id)?.upload;
                  if (upload) upload.abort();
                  else cancelledTileIds.current.add(id);
                  setPendingFiles((pending) => pending.filter((item) => item.id !== id));
                }}
                onRemove={(idx) => handleRemoveImage(images.indexOf(looseImages[idx]!))}
              />
            </div>
          ) : null}
          <CommentRows comments={resultComments.comments} images={images} onSave={resultComments.save} onRemove={resultComments.remove} />
          <AgentReferenceRows
            key={`${persistenceNamespaceRef.current}:${sessionPath ?? ""}`}
            references={otherReferences}
            onRemove={removeReference}
            onEditFullDraft={editFullDraft}
            getEditor={getReferenceEditor}
          />
          {!dictating && action.description && !(compactCommand && hasExcerpt) ? <p role="status" data-testid="composer-action" className="px-4 pt-2.5 text-meta text-muted-foreground">{action.description}</p> : null}
          {activePrediction ? (
            <div className="flex items-center px-3 pt-2">
              <button
                type="button"
                data-testid="composer-predict-chip"
                onPointerDown={(event) => event.preventDefault()}
                onClick={acceptPrediction}
                aria-label={`Insert suggestion ${activePrediction.suggestion}`}
                className="relative inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-full bg-surface-3 px-3 py-1 text-meta text-muted-foreground after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-[''] active:opacity-70"
              >
                <CornerDownRightIcon aria-hidden className="size-3.5 shrink-0 text-primary-text" />
                <span className="truncate text-foreground">{activePrediction.suggestion}</span>
              </button>
            </div>
          ) : null}
          {/* Let Expand use the toolbar, or the space above its buttons in
              a single row. Taking 40px from the editor after a paste wrapped
              the last lines out of sight after Chromium had placed the caret. */}
          <div className="relative grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-end p-1">
            {!dictating ? (
              <ComposerPlusMenu
                images={{ disabled: !!agent, onAdd: () => fileRef.current?.click(), onTake: () => cameraRef.current?.click(), onAddFile: () => documentRef.current?.click() }}
                onHistory={() => setHistoryOpen(true)}
                onDeviceContext={device.edit}
                onInsertSkill={agent ? undefined : openSkillPicker}
                onCommands={agent ? undefined : openCommands}
              >
                {runAction ? (
                  <DropdownMenuItem
                    data-testid={runAction.kind === "continue" ? "composer-continue" : "composer-deliver-queue"}
                    disabled={runAction.pending}
                    onClick={runAction.onClick}
                  >
                    <PlayIcon aria-hidden />
                    {runAction.kind === "continue" ? "Continue" : "Stop and send queued"}
                  </DropdownMenuItem>
                ) : null}
                {onStopAndFork ? (
                  <DropdownMenuItem data-testid="composer-stop-and-fork" onClick={onStopAndFork}>
                    <GitForkIcon aria-hidden />Stop and fork
                  </DropdownMenuItem>
                ) : null}
                {menuActions}
              </ComposerPlusMenu>
            ) : null}
            {available || overflowing || expanded ? (
              <div className="col-start-2 flex items-center">
                {available ? (
                  <ReplyMenu key={`${available.sessionPath}:${available.id}`}
                    card={expanded ? undefined : formRef} choices={available.choices} draft={visibleText} disabled={!canInsert}
                    onInsert={choice => insertReply("menu", choice) ? getEditor() : null} />
                ) : null}
                {overflowing || expanded ? (
                  <button
                    type="button"
                    onClick={toggleExpanded}
                    // Keep the field focused (and the keyboard up) through the tap.
                    onPointerDown={(event) => event.preventDefault()}
                    aria-expanded={expanded}
                    aria-label={expanded ? "Collapse composer" : "Expand composer"}
                    data-testid="composer-expand"
                    className={cn(
                      "press-bounce flex size-10 items-center justify-center rounded-full text-muted-foreground outline-none after:absolute after:-inset-[2px] focus-visible:ring-2 focus-visible:ring-ring",
                      stacked ? "relative ml-1" : "absolute left-1 top-2",
                    )}
                  >
                    {expanded ? <Minimize2Icon aria-hidden className="size-4" /> : <Maximize2Icon aria-hidden className="size-4" />}
                  </button>
                ) : null}
              </div>
            ) : null}
            <div className={cn(
              "min-w-0",
              stacked ? "col-span-full row-start-1 pl-2 pt-1" : "col-start-3",
            )}>
              <HighlightedPromptInput
                keywords={promptKeywords}
                ghost={offered && reply ? {
                  id: offered.id,
                  text: reply,
                  accept: () => insertReply(),
                  cycle: offered.choices.length > 1 ? (delta) => {
                    const length = offered.choices.length;
                    setAlternative({ offer: offered, index: (replyIndex + delta + length) % length });
                  } : undefined,
                } : undefined}
                className="block max-h-40 min-h-11 min-w-0 caret-primary placeholder:text-tertiary"
                // About 60% of what the reader can see: dvh already drops an Android keyboard, the inset drops iOS's.
                style={expanded ? { minHeight: "calc((100dvh - var(--kb, 0px)) * 0.6)", maxHeight: "calc((100dvh - var(--kb, 0px)) * 0.6)" } : undefined}
                aria-label="Message"
                aria-autocomplete="list"
                aria-controls={showMention ? mentionListId : showModelMention ? "model-mention-list" : undefined}
                aria-activedescendant={showMention ? `${mentionListId}-${Math.min(mentionSelected, mentionEntries!.length - 1)}` : showModelMention ? `model-mention-list-${Math.min(modelMentionSelected, (modelMentionEntries?.length ?? 1) - 1)}` : undefined}
                data-composer-input=""
                data-testid="composer-input"
                readOnly={checking}
                onChange={event => {
                  // Android keyboards often commit a space through InputConnection
                  // with no useful keydown (229). Ignore paste, speech replacement
                  // and composing text even if they happen to contain a space.
                  const input = event.nativeEvent;
                  if (reply && event.currentTarget.value === " " && input instanceof InputEvent
                    && input.inputType === "insertText" && input.data === " " && !input.isComposing
                    && insertReply("space")) return;
                  handleInput(event);
                }}
                onCompositionStart={() => { composingNow.current = true; setComposing(true); }}
                onCompositionEnd={() => { composingNow.current = false; setComposing(false); }}
                onFocus={maybePrewarm}
                onBlur={() => setCaret(null)}
                onSelect={handleSelect}
                onKeyDown={event => {
                  if (offered && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
                    && !event.nativeEvent.isComposing && !event.currentTarget.value
                    && [" ", "Tab", "ArrowRight", "Escape", "Backspace"].includes(event.key)) {
                    event.preventDefault();
                    if (event.repeat) return;
                    if (event.key === "Escape" || event.key === "Backspace") setDismissedReply(offered);
                    else insertReply();
                    return;
                  }
                  handleTextareaKeyDown(event);
                }}
                onPaste={handlePaste}
                // Offline the box says what happens to a message, so sending
                // without a connection never feels like shouting into a void.
                placeholder={
                  reply
                    ? ""
                    : agent
                      ? agent.placeholder
                      : sendBlockedReason
                        ? "Can’t send from here"
                        : directorMode
                          ? linkDown
                            ? "Sent when you’re online"
                            : busy && canQueue && sendMode === "queue"
                              ? "Queue for Director"
                              : "Message Director"
                          : linkDown
                            ? "Sent when you’re online"
                            : busy && canQueue && sendMode === "queue"
                              ? "Queue a message"
                              : resultComments.comments.length
                                ? "Add anything else"
                                : hasExcerpt
                                  ? "Ask about this"
                                  : "Message omp"
                }
                rows={1}
                value={editorText}
              />
            </div>
            {modelStore && sessionPath ? (
              <ComposerModelButton
                store={modelStore}
                sessionPath={sessionPath}
                onOpen={() => {
                  // From a keyboard the button itself has the focus, and it goes away with it: let the picker give it back to the field.
                  if (formRef.current?.contains(document.activeElement)) getEditor()?.focus({ preventScroll: true });
                  onOpenModelPicker?.();
                }}
              />
            ) : null}
            {dictating ? (
              <div className="col-start-3 col-end-5 min-w-0">
                <DictationBar dictation={dictation} />
              </div>
            ) : (
              <div className="col-start-4 flex items-center gap-1">
                <VoiceButton dictation={dictation} disabled={sendPending || call.status !== "idle"} />
                {/* Keyed apart: as one element, a press begun on Send could be released on Stop. */}
                {stopInSlot && !justSent && !sendPending ? <Button
                  key="stop"
                  {...stopProps}
                  variant="primary"
                  size="icon"
                  className="size-[40px] rounded-full transition-transform duration-[var(--dur-fast)] after:-inset-[2px] active:scale-[0.92] motion-reduce:transition-none"
                  aria-label={stopping ? "Stopping" : "Stop"}
                >
                  {stopping ? <Spinner size={20} label={null} /> : <SquareIcon aria-hidden className="size-4 fill-current" />}
                </Button> : <Button
                  key="send"
                  type="submit"
                  variant={sendDisabled ? "secondary" : "primary"}
                  // Something to send: the filled accent circle grows in (0.85 → 1).
                  // The animation restarts each time this class is re-added.
                  className={cn(
                    "rounded-full transition-transform duration-[var(--dur-fast)] active:scale-[0.92] motion-reduce:transition-none",
                    action.label === "Send" && "size-[40px] after:-inset-[2px]",
                    !sendDisabled && "animate-[send-in_var(--dur-base)_var(--ease-spring)_both]",
                  )}
                  size={action.label === "Send" ? "icon" : "sm"}
                  aria-label={uploading ? "Adding file" : intakePending ? "Preparing images" : cleanupPending ? "Retry saved draft cleanup" : action.label}
                  aria-busy={intakePending || sendPending}
                  data-testid="composer-send-btn"
                  ref={sendRef}
                  disabled={sendDisabled}
                  // Long-press is wired only where a send option exists, so an
                  // ordinary hold elsewhere can never swallow the tap.
                  {...(canStopAndSend ? {
                    "aria-haspopup": "menu" as const,
                    onPointerDown: (e: React.PointerEvent) => { e.preventDefault(); sendPress.onPointerDown(e); },
                    onPointerMove: sendPress.onPointerMove,
                    onPointerUp: sendPress.onPointerUp,
                    onPointerCancel: sendPress.onPointerCancel,
                    onPointerLeave: sendPress.onPointerLeave,
                    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
                    onClick: (e: React.MouseEvent) => {
                      // The release after a long-press is not a send.
                      if (sendPress.shouldSuppressClick()) {
                        e.preventDefault();
                        sendPress.consumeFired();
                      }
                    },
                  } : { onPointerDown: (e: React.PointerEvent) => e.preventDefault() })}
                >
                  {sendPending || intakePending ? (
                    <Spinner size={20} label={null} />
                  ) : action.label === "Run" ? (
                    <><TerminalIcon aria-hidden className="size-4" />Run</>
                  ) : action.label === "Ask" ? (
                    "Ask"
                  ) : (
                    <ArrowUpIcon aria-hidden className="size-5" />
                  )}
                </Button>}
              </div>
            )}
          </div>
        </form>
        {/* A bubble off the Send button it was held on; the row says what stopping costs before the reader commits. */}
        <DropdownMenu open={stopAndSendOpen} onOpenChange={setStopAndSendOpen}>
          <DropdownMenuContent anchor={sendRef} side="top" align="end" sideOffset={10} data-testid="stop-and-send-sheet">
            <DropdownMenuChoice
              data-testid="stop-and-send"
              icon={<SquareIcon className="!size-4 fill-current" />}
              title="Stop and send"
              onClick={() => {
                void handleSend(true);
              }}
            />
          </DropdownMenuContent>
        </DropdownMenu>
        {device.sheet}
        <HistorySheet
          open={historyOpen}
          onOpenChange={setHistoryOpen}
          api={dictationApi}
          sessionPath={apiPath}
          prepareInsert={prepareHistoryInsert}
        />
        <SkillPicker open={skillPickerOpen} onOpenChange={setSkillPickerOpen} commands={commands} onPick={pickSkill} returnFocus={returnSkillFocus} />
        {annotatingIndex !== null && images[annotatingIndex] ? (
          <ImageAnnotatorSheet
            open
            onOpenChange={(open) => {
              if (!open) setAnnotatingIndex(null);
            }}
            image={images[annotatingIndex]!}
            onSave={(base64, mimeType) => {
              getAttachmentOwner().replaceImage(annotatingIndex, base64, mimeType);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

const SEND_MODE_OPTIONS = [
  { value: "steer", label: "Steer" },
  { value: "queue", label: "Queue" },
] as const satisfies readonly { value: SendMode; label: string }[];
