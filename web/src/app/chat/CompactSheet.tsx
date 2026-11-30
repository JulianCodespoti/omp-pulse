import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { compactionChoice, type CompactDraft, type CompactionChoice, type CompactStyle, type ShakeKind } from "@/domain/composer-route";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi, type CompactionControls } from "@/runtime/rpc-client";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { BottomSheet, SheetError, SheetLoading } from "../ui/Sheet";
import { CompactionDefaults } from "./OmpSessionDefaults";

const STYLES: readonly { style: CompactStyle; label: string; description: string }[] = [
  { style: "auto", label: "Auto", description: "Let omp choose a compatible style from its configured order." },
  { style: "remote", label: "Remote", description: "Use the model provider’s compaction, with Soft as a fallback." },
  { style: "snapcompact", label: "Snapcompact", description: "Archive older context as images without a model call. Requires an image-capable model and doesn’t take focus text." },
  { style: "handoff", label: "Handoff", description: "Prepare a handoff summary and continue in this conversation." },
  { style: "soft", label: "Soft", description: "Summarise in place without using provider compaction." },
  { style: "shake", label: "Shake", description: "Remove heavy content from context without a model call." },
];
const SHAKE_OPTIONS = [{ value: "elide", label: "Elide" }, { value: "images", label: "Images" }, { value: "thinking", label: "Thinking" }];

type PanelProps = {
  controls: CompactionControls;
  disabled: boolean;
  draft?: CompactDraft;
  onRun: (choice: CompactionChoice) => void;
  onSetAuto: (enabled: boolean) => void;
};

/** Shared by the standalone sheet and the Session Settings subpage. */
export function CompactPanel({ controls, disabled, draft, onRun, onSetAuto }: PanelProps) {
  const [style, setStyle] = useState<CompactStyle>(draft?.style ?? "auto");
  const [focus, setFocus] = useState(draft?.focus ?? "");
  const [shake, setShake] = useState<ShakeKind>(draft?.shake ?? "elide");
  const [warning, setWarning] = useState(draft?.warning);
  const [defaultsOpen, setDefaultsOpen] = useState(false);
  const available = (option: CompactStyle) => option === "auto" || (option === "shake" ? controls.shake : controls.styles);
  const supportsStyle = available(style);
  const acceptsFocus = style !== "snapcompact" && style !== "shake";
  const visionBlocked = style === "snapcompact" && controls.imageInput === false;
  const { description } = STYLES.find((option) => option.style === style) ?? STYLES[0];
  const isLocked = disabled || controls.busy;
  return <div className="space-y-4">
    <RowGroup title="Manual compaction" footer="Only the model’s active context changes. Your conversation history is kept.">
      <div className="space-y-3 px-4 py-3">
        <label className="block text-ui" htmlFor="compact-style">Style</label>
        <select className="w-full rounded-md border border-control bg-background p-2 text-ui" id="compact-style" data-testid="compact-style"
          value={style} disabled={disabled} onChange={(event) => {
            const selected = STYLES.find((option) => option.style === event.currentTarget.value);
            if (selected) { setStyle(selected.style); setWarning(undefined); }
          }}>
          {STYLES.filter((option) => available(option.style) || option.style === style).map((option) =>
            <option key={option.style} value={option.style} disabled={!available(option.style) || option.style === "snapcompact" && controls.imageInput === false && option.style !== style}>
              {option.label}{option.style === "snapcompact" && controls.imageInput === false ? " (needs image input)" : ""}
            </option>)}
        </select>
        <p className="text-meta text-muted-foreground">{description}</p>
        {controls.desktop && !controls.styles ? <p className="text-meta text-muted-foreground">This desktop link only supports Auto. Update the desktop extension to choose a style.</p> : null}
        {warning ? <Notice tone="warning">{warning}</Notice> : null}
        {acceptsFocus ? <label className="block space-y-1 text-ui">Focus (optional)
          <Textarea rows={2} maxLength={980} data-testid="compact-focus" placeholder="What should the summary preserve?"
            value={focus} disabled={disabled} onChange={(event) => setFocus(event.currentTarget.value)} />
        </label> : null}
        {style === "shake" ? <Segmented aria-label="Content to remove" options={SHAKE_OPTIONS.map((option) => ({ ...option, disabled }))}
          value={shake} onChange={(kind) => { if (kind === "elide" || kind === "images" || kind === "thinking") setShake(kind); }} /> : null}
        {controls.busy ? <p className="text-meta text-muted-foreground">Wait for the current turn or compaction to finish.</p> : null}
        <Button type="button" className="min-h-11 w-full" disabled={isLocked || visionBlocked || !supportsStyle}
          onClick={() => onRun(compactionChoice(style, focus, shake))}>{style === "shake" ? "Shake" : "Compact"}</Button>
      </div>
    </RowGroup>
    <RowGroup title="Auto-compaction" footer="Automatically maintain context as the model approaches its limit.">
      {controls.enabled !== null ? <Row title={<label htmlFor="auto-compact">This conversation</label>} trailing={
        <Switch id="auto-compact" checked={controls.enabled} disabled={isLocked} onCheckedChange={onSetAuto} />
      } /> : <Row title="This conversation" subtitle="Not reported by this omp owner." />}
      <Row title="Defaults for all conversations" testId="compaction-defaults" aria-expanded={defaultsOpen} onClick={() => setDefaultsOpen((value) => !value)} />
      {defaultsOpen ? <div className="px-4"><CompactionDefaults /></div> : null}
    </RowGroup>
  </div>;
}

/** Reads the active writer before offering a style. An old desktop extension can still run Auto. */
export function CompactSheet({ open, onOpenChange, sessionPath, draft, busy, onRun }: {
  open: boolean; onOpenChange: (open: boolean) => void; sessionPath: string | null;
  draft?: CompactDraft; busy: boolean; onRun: (choice: CompactionChoice) => void;
}) {
  return <BottomSheet open={open} onOpenChange={onOpenChange} title="Compact context" testId="compact-sheet">
    {open && sessionPath ? <OwnerCompactPanel key={sessionPath} sessionPath={sessionPath} draft={draft} busy={busy} onRun={onRun} /> : null}
  </BottomSheet>;
}

function OwnerCompactPanel({ sessionPath, draft, busy, onRun }: {
  sessionPath: string; draft?: CompactDraft; busy: boolean; onRun: (choice: CompactionChoice) => void;
}) {
  const [controls, setControls] = useState<CompactionControls>();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const token = readPairingToken() ?? "";
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void new DaemonApi(token).getCompactionControls(sessionPath, controller.signal).then(
      (response) => { if (!controller.signal.aborted) setControls(response); },
      (failure: unknown) => { if (!controller.signal.aborted) setError(humanizeDaemonError(failure)); },
    );
    return () => controller.abort();
  }, [sessionPath, token, retry, busy]);
  if (!controls) return error ? <SheetError message={error} onRetry={() => setRetry((n) => n + 1)} /> : <SheetLoading label="Loading compaction settings…" />;
  return <>
    {error ? <Notice tone="danger" onDismiss={() => setError(null)}>{error}</Notice> : null}
    <CompactPanel controls={controls} disabled={busy || saving} draft={draft} onRun={onRun} onSetAuto={(enabled) => {
      if (saving || (readPairingToken() ?? "") !== token) return;
      setSaving(true);
      setError(null);
      void new DaemonApi(token).setAutoCompaction(sessionPath, enabled).then(
        () => setControls((current) => current ? { ...current, enabled } : current),
        (failure: unknown) => setError(humanizeDaemonError(failure)),
      ).finally(() => setSaving(false));
    }} />
  </>;
}
