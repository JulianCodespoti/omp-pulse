import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { compactionChoice, type CompactDraft, type CompactionChoice, type CompactStyle, type OptionalCompactStyle, type ShakeKind } from "@/domain/composer-route";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi, type CompactionControls } from "@/runtime/rpc-client";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { FieldRow, Row, RowGroup, SwitchRow } from "../ui/Row";
import { ChoiceRow } from "../ui/SelectRow";
import { BottomSheet, SheetError, SheetLoading } from "../ui/Sheet";
import { CompactionDefaults } from "./OmpSessionDefaults";

const STYLES: readonly { style: CompactStyle; label: string; description: string }[] = [
  { style: "auto", label: "Auto", description: "Let omp choose a compatible style from its configured order." },
  { style: "remote", label: "Remote", description: "Use the model provider’s compaction, with Soft as a fallback." },
  { style: "snapcompact", label: "Snapcompact", description: "Archive older context as images without a model call. Requires an image-capable model." },
  { style: "handoff", label: "Handoff", description: "Prepare a handoff summary and continue in this conversation." },
  { style: "soft", label: "Soft", description: "Summarise in place without using provider compaction." },
  { style: "smolscan", label: "Smolscan", description: "A small model marks the key turns and writes a digest." },
  { style: "spotlight", label: "Spotlight", description: "Rank context against your focus and trim the rest." },
  { style: "shake", label: "Shake", description: "Remove heavy content from context without a model call." },
];
const SHAKE_OPTIONS = [{ value: "elide", label: "Elide" }, { value: "images", label: "Images" }, { value: "thinking", label: "Thinking" }];

type PanelProps = {
  controls: CompactionControls;
  disabled: boolean;
  draft?: CompactDraft;
  /** Styles this session's omp lists beyond the common ones. */
  optionalStyles?: readonly OptionalCompactStyle[];
  onRun: (choice: CompactionChoice) => void;
  onSetAuto: (enabled: boolean) => void;
};

/** Shared by the standalone sheet and the Session Settings subpage. */
export function CompactPanel({ controls, disabled, draft, optionalStyles = [], onRun, onSetAuto }: PanelProps) {
  const [style, setStyle] = useState<CompactStyle>(draft?.style ?? "auto");
  const [focus, setFocus] = useState(draft?.focus ?? "");
  const [shake, setShake] = useState<ShakeKind>(draft?.shake ?? "elide");
  const [warning, setWarning] = useState(draft?.warning);
  const [defaultsOpen, setDefaultsOpen] = useState(false);
  const available = (option: CompactStyle) => option === "auto" || (option === "shake" ? controls.shake
    : controls.styles && ((option !== "smolscan" && option !== "spotlight") || optionalStyles.includes(option)));
  const supportsStyle = available(style);
  const acceptsFocus = style !== "snapcompact" && style !== "shake";
  const visionBlocked = style === "snapcompact" && controls.imageInput === false;
  const isLocked = disabled || controls.busy;

  const styleOptions = STYLES
    .filter((option) => available(option.style) || option.style === style)
    .map((option) => ({
      value: option.style,
      label: option.label,
      subtitle: option.style === "snapcompact" && controls.imageInput === false
        ? "Needs image-capable model"
        : option.description,
      disabled: !available(option.style) || (option.style === "snapcompact" && controls.imageInput === false && option.style !== style),
    }));

  return (
    <div className="space-y-4">
      <RowGroup inset="sheet" title="Manual compaction">
        <ChoiceRow
          testId="compact-style"
          optionTestIdPrefix="compact-style"
          title="Style"
          value={style}
          options={styleOptions}
          disabled={disabled}
          onChange={(next) => {
            setStyle(next);
            setWarning(undefined);
          }}
        />
        {controls.desktop && !controls.styles ? (
          <p className="px-4 py-2.5 text-meta text-muted-foreground">
            This desktop link only supports Auto. Update the desktop extension to choose a style.
          </p>
        ) : null}
        {warning ? <div className="px-4 py-2.5"><Notice tone="warning">{warning}</Notice></div> : null}
        {acceptsFocus ? (
          <FieldRow label="Focus (optional)">
            <Textarea
              rows={2}
              maxLength={980}
              data-testid="compact-focus"
              placeholder="What should the summary preserve?"
              value={focus}
              disabled={disabled}
              className="resize-none rounded-md border-transparent bg-surface-3/65 px-3 py-2 text-body"
              onChange={(event) => setFocus(event.currentTarget.value)}
            />
          </FieldRow>
        ) : null}
        {style === "shake" ? (
          <ChoiceRow
            testId="compact-shake"
            optionTestIdPrefix="compact-shake"
            title="Content to remove"
            value={shake}
            options={SHAKE_OPTIONS}
            disabled={disabled}
            onChange={(kind) => { if (kind === "elide" || kind === "images" || kind === "thinking") setShake(kind); }}
          />
        ) : null}
        <div className="space-y-2 px-4 py-3">
          {controls.busy ? <p className="text-meta text-muted-foreground">Wait for the current turn or compaction to finish.</p> : null}
          <Button
            type="button"
            variant="primary"
            className="min-h-11 w-full"
            data-testid="compact-confirm"
            disabled={isLocked || visionBlocked || !supportsStyle}
            onClick={() => onRun(compactionChoice(style, focus, shake))}
          >
            {style === "shake" ? "Shake" : "Compact"}
          </Button>
        </div>
      </RowGroup>

      <RowGroup inset="sheet" title="Auto-compaction">
        {controls.enabled !== null ? (
          <SwitchRow
            id="auto-compact"
            title="This conversation"
            checked={controls.enabled}
            disabled={isLocked}
            onCheckedChange={onSetAuto}
          />
        ) : (
          <Row title="This conversation" subtitle="Not reported by this omp owner." />
        )}
        <Row
          title="Defaults for all conversations"
          testId="compaction-defaults"
          aria-expanded={defaultsOpen}
          chevron={!defaultsOpen}
          onClick={() => setDefaultsOpen((value) => !value)}
        />
      </RowGroup>
      {defaultsOpen ? <CompactionDefaults /> : null}
    </div>
  );
}

/** Reads the active writer before offering a style. An old desktop extension can still run Auto. */
export function CompactSheet({ open, onOpenChange, sessionPath, draft, optionalStyles, busy, onRun }: {
  open: boolean; onOpenChange: (open: boolean) => void; sessionPath: string | null;
  draft?: CompactDraft; optionalStyles?: readonly OptionalCompactStyle[]; busy: boolean; onRun: (choice: CompactionChoice) => void;
}) {
  return (
    <BottomSheet open={open} onOpenChange={onOpenChange} title="Compact context" testId="compact-sheet">
      {open && sessionPath ? <OwnerCompactPanel key={sessionPath} sessionPath={sessionPath} draft={draft} optionalStyles={optionalStyles} busy={busy} onRun={onRun} /> : null}
    </BottomSheet>
  );
}

function OwnerCompactPanel({ sessionPath, draft, optionalStyles, busy, onRun }: {
  sessionPath: string; draft?: CompactDraft; optionalStyles?: readonly OptionalCompactStyle[]; busy: boolean; onRun: (choice: CompactionChoice) => void;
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
  return (
    <>
      {error ? <Notice tone="danger" onDismiss={() => setError(null)}>{error}</Notice> : null}
      <CompactPanel
        controls={controls}
        disabled={busy || saving}
        draft={draft}
        optionalStyles={optionalStyles}
        onRun={onRun}
        onSetAuto={(enabled) => {
          if (saving || (readPairingToken() ?? "") !== token) return;
          setSaving(true);
          setError(null);
          void new DaemonApi(token).setAutoCompaction(sessionPath, enabled).then(
            () => setControls((current) => (current ? { ...current, enabled } : current)),
            (failure: unknown) => setError(humanizeDaemonError(failure)),
          ).finally(() => setSaving(false));
        }}
      />
    </>
  );
}
