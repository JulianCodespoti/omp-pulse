import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { subscribeLink } from "../../runtime/link-state";
import type { ReceiptIntent } from "../../runtime/api-types";
import { clearBackgroundRecordings } from "../../runtime/dictation-retry";
import { readPairingToken } from "../../platform/browser-storage";
import { getImages, getQueued, offlineQueueNamespaceForCredential, sameDraftAttachments, type QueuedImage } from "../../runtime/offline-queue";
import { clearTerminalHistory } from "../../runtime/terminal-history";
import { withoutReferenceText, type DraftReference } from "../../domain/agent-draft-projection";
import { submittedDraftCleanup } from "./draft-cleanup";
import { editedImageReferences, updateDraftImageReferences, type DraftImageReference } from "../../domain/image-references";

const draftFlushers = new Set<() => void>();
const DRAFT_PREFIX = "omp-draft:";
const DEBOUNCE_MS = 300;
// Only failed writes live here. A session change must not replace unsaved
// edits with the last successful autosave, or discard their image references.
const failedWrites = new Map<string, DraftState>();

type DraftPosition = { start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"]; top: number; fingerprint: number };
const positions = new Map<string, DraftPosition>();
// Clearing offline data must invalidate even a stopped take whose native
// callback or network reply is still outstanding for the same credential.
let draftGeneration = 0;
export const currentDraftGeneration = () => draftGeneration;

// A background tab may replace a draft with different text of the same length.
// Only fingerprint on a visit boundary, never on a keystroke, and retain no text.
function fingerprint(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash;
}

export function useDraftPosition(path: string | null, ready: boolean, getEditor: () => HTMLTextAreaElement | null): void {
  useLayoutEffect(() => {
    if (!path || !ready) return;
    const key = keyFor(path);
    const editor = getEditor();
    if (!key || !editor) return;
    const saved = positions.get(key);
    positions.delete(key);
    if (saved && fingerprint(editor.value) === saved.fingerprint) {
      editor.setSelectionRange(saved.start, saved.end, saved.direction);
      editor.scrollTop = saved.top;
    }
    return () => {
      if (!editor.value || keyFor(path) !== key) return;
      positions.set(key, {
        start: editor.selectionStart, end: editor.selectionEnd, direction: editor.selectionDirection,
        top: editor.scrollTop, fingerprint: fingerprint(editor.value),
      });
      if (positions.size > 24) {
        const oldest = positions.keys().next().value;
        if (oldest !== undefined) positions.delete(oldest);
      }
    };
  }, [path, ready, getEditor]);
}
export function getDraftNamespace(): string {
  return offlineQueueNamespaceForCredential(readPairingToken() ?? "");
}
function keyFor(
  sessionPath: string | null,
  namespace = getDraftNamespace(),
): string | null {
  return sessionPath ? `${DRAFT_PREFIX}${namespace}:${sessionPath}` : null;
}
type DraftSend = Pick<ReceiptIntent, "sessionPath" | "commandId"> & { continuedTo?: string };
type SavedTextDraft = {
  after?: string;
  saving?: DraftSend;
  replaced?: readonly string[];
  format: "omp-recovered-draft-v1"; text: string; recoveries: string[];
  references: readonly DraftImageReference[]; removedImages: string[];
};
function readTextDraft(sessionPath: string | null, namespace: string, tolerateUnavailable = false): SavedTextDraft {
  const key = keyFor(sessionPath, namespace);
  let raw = "";
  try { raw = key ? localStorage.getItem(key) ?? "" : ""; }
  catch (error) { if (!tolerateUnavailable) throw error; }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const value = parsed as Partial<SavedTextDraft>;
      if (value.format === "omp-recovered-draft-v1" && typeof value.text === "string"
        && Array.isArray(value.recoveries) && value.recoveries.every(id => typeof id === "string"))
        return {
          format: value.format, text: value.text, recoveries: value.recoveries,
          after: typeof value.after === "string" ? value.after : undefined,
          replaced: Array.isArray(value.replaced) ? value.replaced.filter(id => typeof id === "string") : undefined,
          saving: typeof value.saving?.commandId === "string" && typeof value.saving.sessionPath === "string"
            && (value.saving.sessionPath === sessionPath || value.saving.continuedTo === sessionPath || sessionPath === "__director__") ? value.saving : undefined,
          references: Array.isArray(value.references) ? value.references.filter(reference =>
            reference && Number.isInteger(reference.start) && Number.isInteger(reference.end)
            && reference.start >= 0 && reference.end > reference.start && reference.end <= value.text!.length
            && typeof reference.imageId === "string") : [],
          removedImages: Array.isArray(value.removedImages) ? value.removedImages.filter(id => typeof id === "string") : []
        };
    }
  } catch { /* Legacy drafts are plain text. */ }
  return { format: "omp-recovered-draft-v1", text: raw, recoveries: [], references: [], removedImages: [] };
}
function readDraft(
  sessionPath: string | null,
  namespace = getDraftNamespace(),
): string {
  const key = keyFor(sessionPath, namespace);
  if (!key) return "";
  try {
    return readTextDraft(sessionPath, namespace).text;
  } catch {
    return "";
  }
}
function writeDraft(
  sessionPath: string | null,
  value: string,
  namespace = getDraftNamespace(),
  { recoveries = [], references, removedImages = [], saving, replaced: replaces }: Partial<SavedTextDraft> = {},
  revision?: string | null,
): boolean {
  const key = keyFor(sessionPath, namespace);
  if (!key) return false;
  try {
    const saved = readTextDraft(sessionPath, namespace);
    const after = value && revision !== null ? revision ?? saved.after : undefined;
    const ids = [...new Set([...saved.recoveries, ...recoveries])];
    const owned = references ?? editedImageReferences(saved.text, value, saved.references);
    const removed = [...new Set([...saved.removedImages, ...removedImages])];
    const replaced = replaces?.length ? [...new Set([...(saved.replaced ?? []), ...replaces])].slice(-64) : saved.replaced;
    if (!saving && value === "" && !ids.length && !removed.length) localStorage.removeItem(key);
    else localStorage.setItem(key, after || saving || ids.length || owned.length || removed.length
      ? JSON.stringify({ format: "omp-recovered-draft-v1", text: value, recoveries: ids, references: owned, removedImages: removed, saving, after, replaced } satisfies SavedTextDraft)
      : value);
    return true;
  } catch {
    return false;
  }
}
/** Upgrade imports must fail visibly rather than lose unsent native text. */
export function recoverDraft(sessionPath: string, text: string, namespace: string): void {
  if (!text) return;
  const existing = readTextDraft(sessionPath, namespace).text;
  if (existing === text || existing.endsWith(`\n\n${text}`)) return;
  if (!writeDraft(sessionPath, existing ? `${existing}\n\n${text}` : text, namespace))
    throw new Error("Could not save the recovered draft.");
}

export function seedDraft(
  sessionPath: string,
  text: string,
  namespace = getDraftNamespace(),
): boolean {
  if (!sessionPath) return false;
  return writeDraft(sessionPath, text, namespace);
}
/**
 * Drop a saved draft. `expected` is the snapshot the caller acted on: send
 * cleanup passes the text it submitted, so a draft written since — here or in
 * another view — survives.
 */
export function removeDraft(
  sessionPath: string | null,
  namespace = getDraftNamespace(),
  expected?: string,
): boolean {
  const key = keyFor(sessionPath, namespace);
  if (!key) return false;
  try {
    if (expected !== undefined && readTextDraft(sessionPath, namespace).text !== expected)
      return false;
    localStorage.removeItem(key);
    if (expected === undefined || failedWrites.get(key)?.value === expected) failedWrites.delete(key);
    return localStorage.getItem(key) === null;
  } catch {
    return false;
  }
}
/**
 * Some of a saved draft was sent, and no composer has it open. The rest stays,
 * and speaks of the photos that are left (`imageIds`) by their new numbers.
 */
export function takeFromDraft(sessionPath: string | null, namespace: string, sent: readonly DraftReference[], imageIds: readonly (string | undefined)[]): boolean {
  try {
    const saved = readTextDraft(sessionPath, namespace);
    const text = withoutReferenceText(saved.text, sent);
    const left = updateDraftImageReferences(text, editedImageReferences(saved.text, text, saved.references), imageIds);
    return left.text === saved.text || writeDraft(sessionPath, left.text, namespace, { ...saved, references: left.references }, saved.after ?? null);
  } catch {
    return false;
  }
}
/**
 * A chat went on in a copy of itself: what was being typed goes along, unless
 * the copy has a draft of its own.
 */
export function carryDraft(from: string, to: string, namespace = getDraftNamespace()): void {
  const { text, after, recoveries, replaced, removedImages, saving } = readTextDraft(from, namespace);
  const destination = readTextDraft(to, namespace);
  if (!text || destination.text || destination.saving) return;
  // An outbox lookup can still be running when the chat moves. Carry the
  // check too, or this becomes an editable second copy. Only the original
  // path can look up its receipt, even if the chat moves more than once.
  if (writeDraft(to, text, namespace, {
    recoveries, replaced, removedImages,
    saving: saving && { ...saving, continuedTo: to },
  }, after)) removeDraft(from, namespace, text);
}
/**
 * Text a refused send must put back. The payload stays first and anything
 * written while it was in flight is kept after it. A draft that already ends
 * with the payload is returned unchanged, so a retry cannot duplicate it.
 */
export function restoredDraftText(payloadText: string, kept: string): string {
  if (!kept || kept === payloadText || kept.endsWith(`\n\n${payloadText}`))
    return kept || payloadText;
  return `${payloadText}\n\n${kept}`;
}

/** Recovery identity, not equal words, determines replay. Identical unsent
 * drafts and queued messages are still two distinct pieces of user input. */
export function recoveredDraftText(payload: string, kept: string): string {
  return payload && kept ? `${payload}\n\n${kept}` : payload || kept;
}

/** Text and the exact recovery identity commit in one localStorage write. */
export function restoreSavedDraft(sessionPath: string, payload: string, namespace: string, recoveryId: string, references: readonly DraftImageReference[] = []): void {
  const saved = readTextDraft(sessionPath, namespace);
  if (saved.recoveries.includes(recoveryId)) return;
  const offset = payload ? payload.length + (saved.text ? 2 : 0) : 0;
  if (!writeDraft(sessionPath, recoveredDraftText(payload, saved.text), namespace, {
    recoveries: [recoveryId],
    references: [...references, ...saved.references.map(reference => ({ ...reference, start: reference.start + offset, end: reference.end + offset }))],
  }))
    throw new Error("Could not save the recovered text. Keep this chat open and try again.");
}
// Edit drops the outbox row after saving the draft. From then on the
// draft must distinguish an old Stop reply (including all its photos)
// from a partial restoration that may still owe us some of the images.
export function rememberReplacedDraft(sessionPath: string, namespace: string, editId: string, ids: readonly string[]): void {
  const saved = readTextDraft(sessionPath, namespace);
  if (!saved.recoveries.includes(editId) ||
    !writeDraft(sessionPath, saved.text, namespace, { ...saved, replaced: ids }))
    throw new Error("Could not save the edit. The original message has been kept.");
}
export function draftReplaced(sessionPath: string, namespace: string, id: string): boolean {
  return readTextDraft(sessionPath, namespace, true).replaced?.includes(id) ?? false;
}
export function removedDraftImages(sessionPath: string, namespace: string): string[] {
  return readTextDraft(sessionPath, namespace, true).removedImages;
}
/** Remove only the drafts belonging to this device credential. Legacy unscoped keys are intentionally retained. */
export function clearAllDrafts(namespace = getDraftNamespace()): void {
  draftGeneration++;
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("app:drafts-cleared", { detail: namespace }));
  clearBackgroundRecordings(namespace);
  const prefix = `${DRAFT_PREFIX}${namespace}:`;
  for (const key of positions.keys()) if (key.startsWith(prefix)) positions.delete(key);
  for (const key of failedWrites.keys()) if (key.startsWith(prefix)) failedWrites.delete(key);
  clearTerminalHistory(namespace);
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  for (const key of keys) {
    localStorage.removeItem(key);
    if (localStorage.getItem(key) !== null)
      throw new Error("Could not clear this device's drafts.");
  }
}
export function flushAllDraftWrites(): void {
  for (const flush of draftFlushers) flush();
  // Mounted owners have flushed. Retry detached editors only if the baseline
  // still matches. A concurrent edit needs the editor's merge path below.
  const namespace = getDraftNamespace();
  for (const [key, state] of failedWrites) {
    if (!state.path || keyFor(state.path, namespace) !== key) continue;
    if (readDraft(state.path, namespace) !== state.observed
      || !writeDraft(state.path, state.value, namespace, state, state.after ?? null)) {
      throw new Error("A draft is still unsaved. Free up space and try again before leaving.");
    }
    failedWrites.delete(key);
  }
}

type DraftState = {
  after?: string;
  path: string | null;
  /** Text in the editor. */
  value: string;
  /** Last value known to be saved for `path`. */
  observed: string;
  /** This view has edits that are not yet durable. */
  dirty: boolean;
  /** Text another view saved while this one held edits of its own. */
  foreign: string | null;
  recoveries: string[];
  references: readonly DraftImageReference[];
  removedImages: string[];
};

export function useDraft(sessionPath: string | null, revision?: (path: string) => string | undefined) {
  const namespaceRef = useRef(getDraftNamespace());
  const namespace = namespaceRef.current;
  const [initialDraft] = useState(() => readTextDraft(sessionPath, namespace, true));
  const [text, setTextState] = useState(initialDraft.text);
  const [saving, setSaving] = useState(initialDraft.saving);
  const [storageError, setStorageError] = useState(false);
  // A requested path is not yet a committed editor lifetime. In particular,
  // feedback can arrive during the first attachment hydration/mount commit.
  // Do not let automatic placement race the initialization effect below.
  const [draftPath, setDraftPath] = useState<string | null>(null);
  const stateRef = useRef<DraftState>({
    path: sessionPath,
    value: text,
    after: initialDraft.after,
    observed: text,
    dirty: false,
    foreign: null,
    recoveries: [],
    references: initialDraft.references,
    removedImages: initialDraft.removedImages,
  });
  const timerRef = useRef<number | null>(null);
  const cancelTimer = useCallback(() => {
    if (timerRef.current === null) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);

  /**
   * Follow what another view saved. A view that has not edited anything adopts
   * the saved draft. A view with edits of its own keeps them — and remembers
   * the other view's text, so the next write keeps both instead of dropping
   * words the user typed in the other window.
   */
  const syncFromStorage = useCallback(() => {
    const state = stateRef.current;
    if (state.path == null) return;
    let saved: SavedTextDraft;
    try { saved = readTextDraft(state.path, namespace); }
    catch { return; } // A blocked read is not a deletion in another window.
    if (!state.dirty) {
      setSaving(saved.saving);
      state.after = saved.after;
    }
    const stored = saved.text;
    if (stored === state.observed) return;
    state.observed = stored;
    if (!state.dirty) {
      state.value = stored;
      state.references = saved.references;
      state.removedImages = saved.removedImages;
      state.foreign = null;
      setTextState(stored);
      return;
    }
    state.foreign = stored;
  }, [namespace]);

  /**
   * Save this view's pending edit and return what is now durable. A view that
   * never edited holds no snapshot of its own, so it writes nothing: flushing
   * one used to overwrite a draft another view had just saved.
   */
  const writePending = useCallback((): string => {
    const state = stateRef.current;
    if (state.path == null || !state.dirty) return "";
    syncFromStorage();
    if (state.foreign !== null && state.foreign !== state.value) {
      // Two views typed into one conversation. Both texts are unsent work.
      const previous = state.value;
      const saved = readTextDraft(state.path, namespace, true);
      state.value = restoredDraftText(previous, state.foreign);
      if (saved.after && state.after && state.after !== saved.after) state.after = "unknown";
      else state.after ??= saved.after;
      const foreignReferences = saved.text === state.foreign ? saved.references : [];
      state.references = state.value === state.foreign ? foreignReferences : [
        ...state.references,
        ...foreignReferences.map(reference => ({ ...reference, start: reference.start + previous.length + 2, end: reference.end + previous.length + 2 })),
      ];
      setTextState(state.value);
    }
    state.foreign = null;
    const key = keyFor(state.path, namespace)!;
    if (writeDraft(state.path, state.value, namespace, state, state.after ?? null)) {
      state.observed = state.value;
      state.dirty = false;
      failedWrites.delete(key);
      setStorageError(false);
    } else {
      failedWrites.set(key, state);
      setStorageError(true);
    }
    return state.value;
  }, [namespace, syncFromStorage]);

  const flush = useCallback(() => {
    const state = stateRef.current;
    if (state.path == null) return;
    cancelTimer();
    if (!state.dirty) {
      syncFromStorage();
      return;
    }
    const saved = writePending();
    const key = keyFor(state.path, namespace);
    // An explicit update may reload only after the current text is durable.
    // The convenience autosave path can fail, but this barrier cannot hide it.
    if (state.dirty || (key && readTextDraft(state.path, namespace).text !== saved)) {
      throw new Error(
        "Could not save the current draft. The app was not reloaded.",
      );
    }
  }, [cancelTimer, namespace, syncFromStorage, writePending]);

  useEffect(() => {
    draftFlushers.add(flush);
    return () => {
      draftFlushers.delete(flush);
    };
  }, [flush]);

  useLayoutEffect(() => {
    cancelTimer();
    const state = stateRef.current;
    // Edits made here belong to the session they were made in. A view that
    // never edited carries nothing across, so it cannot rewrite the draft of
    // the session it is leaving.
    if (state.dirty) writePending();
    const failed = failedWrites.get(keyFor(sessionPath, namespace) ?? "");
    const saved = readTextDraft(sessionPath, namespace, true);
    const value = failed?.value ?? saved.text;
    stateRef.current = failed ?? {
      path: sessionPath,
      value,
      after: saved.after,
      observed: value,
      dirty: false,
      foreign: null,
      recoveries: [],
      references: saved.references,
      removedImages: saved.removedImages,
    };
    setSaving(failed ? undefined : saved.saving);
    setStorageError(Boolean(failed));
    setTextState(value);
    setDraftPath(sessionPath);
  }, [cancelTimer, namespace, sessionPath, writePending]);

  // Flush in the same commit phase that restores the next editor. Otherwise a
  // remount before autosave reads the old prefix without its agent reference.
  useLayoutEffect(() => {
    const persist = () => {
      try {
        flush();
      } catch {
        /* keep the live draft; explicit updates report the failure */
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "hidden") persist();
      else syncFromStorage();
    };
    // Another document on this origin saved a draft. localStorage reports it
    // here, and the same read covers a view that was hidden or unfocused.
    const onStorage = (event: StorageEvent) => {
      const key = keyFor(stateRef.current.path, namespace);
      if (event.key === null || event.key === key) syncFromStorage();
    };
    const clear = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== namespace) return;
      cancelTimer();
      stateRef.current = {
        path: stateRef.current.path, value: "", observed: "", dirty: false,
        foreign: null, recoveries: [], references: [], removedImages: [],
      };
      setTextState("");
      setSaving(undefined);
      setStorageError(false);
    };
    window.addEventListener("app:drafts-cleared", clear);
    window.addEventListener("pagehide", persist);
    window.addEventListener("beforeunload", persist);
    window.addEventListener("blur", persist);
    window.addEventListener("focus", syncFromStorage);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("app:drafts-cleared", clear);
      window.removeEventListener("pagehide", persist);
      window.removeEventListener("beforeunload", persist);
      window.removeEventListener("blur", persist);
      window.removeEventListener("focus", syncFromStorage);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisible);
      persist();
      cancelTimer();
    };
  }, [cancelTimer, flush, namespace, syncFromStorage]);

  // The draft may not be sent until the network is back, or until after
  // the app has restarted. A fresh read must not move the reply it answers.
  const after = useCallback(() => {
    const state = stateRef.current;
    return state.after ?? (state.path ? revision?.(state.path) : undefined);
  }, [revision]);
  useLayoutEffect(() => {
    const keep = () => {
      const state = stateRef.current;
      if (!state.value || state.after || saving) return;
      const stamp = after();
      if (!stamp) return;
      state.after = stamp;
      state.dirty = true;
      writePending();
    };
    const stop = subscribeLink(keep);
    window.addEventListener("offline", keep);
    return () => { stop(); window.removeEventListener("offline", keep); };
  }, [after, saving, writePending]);

  const setText = useCallback(
    (value: string) => {
      const state = stateRef.current;
      state.after = value ? after() : undefined;
      state.references = editedImageReferences(state.value, value, state.references);
      state.value = value;
      state.dirty = true;
      setSaving(undefined);
      setTextState(value);
      cancelTimer();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        writePending();
      }, DEBOUNCE_MS);
    },
    [after, cancelTimer, writePending],
  );

  const restoreText = useCallback((payload: string, recoveryId: string, current: string, references: readonly DraftImageReference[] = []) => {
    const state = stateRef.current;
    if (!state.path) throw new Error("Open the chat to restore this message.");
    let saved: SavedTextDraft;
    try { saved = readTextDraft(state.path, namespace); }
    catch { saved = { format: "omp-recovered-draft-v1", text: "", recoveries: [], references: [], removedImages: [] }; }
    if (!saved.recoveries.includes(recoveryId) && !state.recoveries.includes(recoveryId)) {
      const previous = editedImageReferences(state.value, current, state.references);
      const offset = payload ? payload.length + (current ? 2 : 0) : 0;
      setText(recoveredDraftText(payload, current));
      state.references = [...references, ...previous.map(reference => ({ ...reference, start: reference.start + offset, end: reference.end + offset }))];
      state.recoveries.push(recoveryId);
    }
    flush();
    return state.value;
  }, [flush, namespace, setText]);

  const remapReferences = useCallback((imageIds: readonly (string | undefined)[], removedId?: string) => {
    const state = stateRef.current;
    const updated = updateDraftImageReferences(state.value, state.references, imageIds);
    setText(updated.text);
    state.references = updated.references;
    if (removedId && !state.removedImages.includes(removedId)) state.removedImages.push(removedId);
    flush();
    return state.value;
  }, [flush, setText]);
  /**
   * Clear the draft a send submitted. `expected` is the text that was sent:
   * text written since survives, and the text this view should now show is
   * returned.
   */
  const clearDraft = useCallback(
    (expected: string) => {
      const state = stateRef.current;
      if (state.path == null) return state.value;
      const stored = readDraft(state.path, namespace);
      const cleanup = submittedDraftCleanup(state, expected, stored);
      // A storage event may have adopted a newer draft without changing the
      // composer's local edit revision. Keep its storage AND pending autosave.
      if (cleanup === "keep-current") return state.value;
      cancelTimer();
      failedWrites.delete(keyFor(state.path, namespace)!);
      setStorageError(false);
      // Send inside the 300ms autosave window can leave "hello" saved while
      // "hello!" was submitted. Clear that older autosave only when no foreign
      // draft was observed; a newly observed value is not proof of ownership.
      if (cleanup === "remove-submitted")
        removeDraft(state.path, namespace, stored);
      const saved = readTextDraft(state.path, namespace, true);
      const remaining = saved.text;
      stateRef.current = {
        path: state.path,
        value: remaining,
        after: saved.after,
        observed: remaining,
        dirty: false,
        foreign: null,
        recoveries: [],
        references: saved.references,
        removedImages: saved.removedImages,
      };
      setSaving(saved.saving);
      setTextState(remaining);
      return remaining;
    },
    [cancelTimer, namespace],
  );

  // An outbox write can outlive its page. Name it on the draft before
  // it commits. A later edit (even back to identical words) owns no id.
  const markSaving = useCallback((expected: string, intent: DraftSend) => {
    const state = stateRef.current;
    if (!sessionPath || namespace !== getDraftNamespace() || (sessionPath !== "__director__" && sessionPath !== intent.sessionPath))
      throw new Error("The chat changed before the message could be saved.");
    if (state.path === sessionPath && state.value === expected && state.dirty) flush();
    const saved = readTextDraft(sessionPath, namespace);
    if (saved.saving) throw new Error("This draft is already being sent.");
    if (saved.text !== expected || (state.path === sessionPath && state.value !== expected)) return;
    if (!writeDraft(sessionPath, saved.text, namespace, { ...saved, saving: intent }))
      throw new Error("Could not save the draft. Free up space and try again.");
    if (state.path === sessionPath) setSaving(intent);
    if (sessionPath === intent.sessionPath) return [...(saved.replaced ?? []), ...saved.recoveries];
  }, [flush, namespace, sessionPath]);

  const releaseSave = useCallback((intent: DraftSend) => {
    const saved = readTextDraft(sessionPath, namespace);
    if (saved.saving?.commandId === intent.commandId &&
      !writeDraft(sessionPath, saved.text, namespace, { ...saved, saving: undefined }))
      throw new Error("Could not update the draft.");
    syncFromStorage();
  }, [namespace, sessionPath, syncFromStorage]);

  const checkSave = useCallback(async (intent: DraftSend, images: readonly QueuedImage[], lookup: () => Promise<unknown>) => {
    const entry = await getQueued(intent.commandId, namespace, "after-save");
    if (namespace !== getDraftNamespace()) return null;
    if (entry && (entry.commandId !== intent.commandId || entry.sessionPath !== intent.sessionPath))
      throw new Error("The saved message belongs to another chat.");
    // The outbox drops old terminal entries. A missing entry alone isn't
    // evidence that we can offer Send again.
    const saved = entry || await lookup();
    const photos = saved && images.length ? await getImages(intent.commandId, namespace) : [];
    if (readTextDraft(sessionPath, namespace).saving?.commandId !== intent.commandId) return "changed";
    if (!saved) return "missing";
    return sameDraftAttachments(photos, images) ? "all" : "text";
  }, [namespace, sessionPath]);

  return { text, setText, after, clearDraft, draftPath, flush, restoreText, remapReferences, storageError,
    saving, markSaving, checkSave, releaseSave };
}

export { readDraft };
