import { useCallback, useSyncExternalStore } from "react";
import { showToast } from "../Notices";
import { Notice } from "../ui/Notice";
import { CopyButton } from "../parts/CopyButton";
import { readDraft, removeDraft, seedDraft } from "./use-draft";

// A late transcript must not become arguments to a newly typed command.
// Keep it under the same credential and clearing policy as the draft.
const slot = (path: string) => `voice-review:${path}`;
const changes = new EventTarget();
function subscribe(notify: () => void) {
  changes.addEventListener("change", notify);
  window.addEventListener("storage", notify);
  return () => {
    changes.removeEventListener("change", notify);
    window.removeEventListener("storage", notify);
  };
}

export function saveVoiceRecovery(path: string, namespace: string, text: string) {
  if (!text) return;
  const previous = readDraft(slot(path), namespace);
  if (!seedDraft(slot(path), previous ? `${previous}\n\n${text}` : text, namespace)) {
    showToast("Could not save the unsent dictation.", "error");
    return;
  }
  changes.dispatchEvent(new Event("change"));
}

export function VoiceRecovery({ path, namespace, onInsert, reason, onDismiss }: {
  reason: string | null; onDismiss: () => void;
  path: string; namespace: string; onInsert: (words: string) => void;
}) {
  const read = useCallback(() => readDraft(slot(path), namespace), [path, namespace]);
  const text = useSyncExternalStore(subscribe, read, () => "");
  if (!text) return reason ? (
    <Notice testId="voice-review" tone="warning" className="mb-2" onDismiss={onDismiss}>{reason}</Notice>
  ) : null;
  const dismiss = () => {
    onDismiss();
    if (!removeDraft(slot(path), namespace, text)) showToast("Could not remove the saved text.", "error");
    changes.dispatchEvent(new Event("change"));
  };
  return (
    <Notice testId="voice-recovery" title={reason ?? "Unsent text"} className="mb-2" tone="warning" onDismiss={dismiss}
      action={{ label: "Insert into draft", onClick: () => { onInsert(text); dismiss(); } }}>
      <div className="flex items-start">
        <p className="max-h-28 min-w-0 flex-1 select-text overflow-y-auto whitespace-pre-wrap">{text}</p>
        <CopyButton text={text} label="Copy unsent text" className="size-11" />
      </div>
    </Notice>
  );
}
