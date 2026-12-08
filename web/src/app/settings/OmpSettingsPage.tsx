import { useCallback, useId, useState } from "react";
import { PlusIcon, RotateCcwIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { readPairingToken } from "../../platform/browser-storage";
import { fetchOmpConfigConditional, writeOmpConfig, type OmpJson, type OmpSetting } from "../../runtime/omp-admin";
import { mutateResourceOptimistic, resourceKeys } from "../../runtime/resource-cache";
import { thinkingButtonLabel } from "../sessions/thinking-levels";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup, SwitchRow } from "../ui/Row";
import { ChoiceRow, type ChoiceOption } from "../ui/SelectRow";
import { BottomSheet, SheetFooter } from "../ui/Sheet";
import { OmpReadOnly, OmpSettingsState, useCachedOmpSettingsData, type OmpSettingsPageProps } from "./omp-settings-data";

const GROUPS = [
  { title: "Defaults", matches: (key: string) => key === "defaultThinkingLevel" || key === "session.warnCost" || key === "session.maxCost", includesCompaction: true },
  { title: "Models & providers", matches: (key: string) => key === "enabledModels" || key.startsWith("providers.") || key.startsWith("tier."), includesCompaction: false },
  { title: "Behaviour", matches: (key: string) => key.startsWith("retry.") || key.startsWith("edit."), includesCompaction: false },
];

const ENUM_LABELS: Record<string, string> = {
  off: "Off",
  none: "None",
  auto: "Auto",
  default: "Default",
  inherit: "Inherit",
  streaming: "Streaming",
  idle: "Idle",
  keepalive: "Keep alive",
  compact: "Compact",
  flex: "Flex",
  scale: "Scale",
  priority: "Priority",
  ultrafast: "Ultrafast",
  replace: "Replace",
  patch: "Patch",
  hashline: "Hashline",
  apply_patch: "Apply patch",
  sloppy: "Sloppy",
  magic: "Magic",
};

function formatEnumLabel(key: string, value: string): string {
  if (key === "defaultThinkingLevel") return thinkingButtonLabel(value);
  return ENUM_LABELS[value] ?? value.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function formatSettingSummary(setting: OmpSetting): string {
  const { key, value, schema } = setting;
  if (value === null || value === undefined) return "Not set";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (schema.type === "enum" && typeof value === "string") return formatEnumLabel(key, value);
  if (schema.type === "number" && typeof value === "number") {
    if (schema.unit === "USD") return `$${value}`;
    if (schema.unit === "ms") {
      if (value === 0) return "No limit";
      return value >= 1000 && value % 1000 === 0 ? `${value / 1000}s` : `${value} ms`;
    }
    if (schema.unit === "attempts") return value === 0 ? "Off" : `${value}`;
    return schema.unit ? `${value} ${schema.unit}` : String(value);
  }
  if (schema.type === "string[]" && Array.isArray(value)) {
    if (value.length === 0) return key === "enabledModels" ? "All models" : "None";
    return value.length === 1 ? String(value[0]) : `${value.length} patterns`;
  }
  if (schema.type === "record" && typeof value === "object" && !Array.isArray(value)) {
    const count = Object.keys(value).length;
    return count === 0 ? "None" : count === 1 ? "1 entry" : `${count} entries`;
  }
  return String(value) || "Not set";
}

function draftText(setting: OmpSetting): string {
  const { value, schema } = setting;
  if (value === null) return "";
  if (schema.type === "record") return JSON.stringify(value, null, 2);
  if (Array.isArray(value)) return value.join("\n");
  return String(value);
}

type ParsedDraft = { value: OmpJson } | { error: string };

function parseDraft(draft: string, schema: OmpSetting["schema"]): ParsedDraft {
  switch (schema.type) {
    case "enum":
      return schema.enum?.includes(draft) ? { value: draft } : { error: "Choose one of the available options." };
    case "string":
      return { value: draft };
    case "number": {
      const value = Number(draft);
      return draft.trim() && Number.isFinite(value) && (schema.min === undefined || value >= schema.min)
        && (schema.max === undefined || value <= schema.max)
        ? { value }
        : { error: "Enter a number within the allowed range." };
    }
    case "string[]":
      return { value: draft.split("\n").map((item) => item.trim()).filter(Boolean) };
    case "record": {
      try {
        const value: OmpJson = JSON.parse(draft);
        if (value !== null && typeof value === "object" && !Array.isArray(value)) return { value };
      } catch {
        // Partly edited JSON is not valid yet.
      }
      return { error: "Enter a JSON object." };
    }
    case "boolean":
      return { value: draft === "true" };
  }
}

/**
 * Clean, scannable omp settings page: instant-apply switches and menus inline,
 * focused bottom sheets only when editing numbers, patterns or JSON records.
 */
export function OmpSettingsPage({ api, cwd, canManage, onCompaction }: OmpSettingsPageProps & {
  onCompaction: () => void;
  onAgents?: () => void;
}) {
  const token = readPairingToken();
  const cacheKey = resourceKeys.ompConfig(cwd);
  const read = useCallback(
    (signal: AbortSignal, etag?: string) => fetchOmpConfigConditional(api, cwd, signal, etag),
    [api, cwd],
  );
  const { load, reload } = useCachedOmpSettingsData(cacheKey, read, { persist: !cwd });
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const applySetting = useCallback(async (key: string, change: { value: OmpJson } | { reset: true }): Promise<OmpSetting> => {
    setPendingKey(key);
    setInlineError(null);
    try {
      const saved = await mutateResourceOptimistic<{ ok: true; settings: OmpSetting[] }, { ok: true; setting: OmpSetting }>(
        token,
        cacheKey,
        (current) => ({
          ...current,
          settings: current.settings.map((item) => {
            if (item.key !== key) return item;
            if ("value" in change) {
              return { ...item, value: change.value, source: "global" as const };
            }
            return { ...item, source: "default" as const };
          }),
        }),
        () => writeOmpConfig(api, { key, scope: "global", ...change }),
        {
          persist: !cwd,
          onSuccess: (current, result) => ({
            ...current,
            settings: current.settings.map((item) => (item.key === key ? result.setting : item)),
          }),
        },
      );
      return saved.setting;
    } finally {
      setPendingKey(null);
    }
  }, [api, cacheKey, cwd, token]);

  const inlineChange = useCallback((key: string, change: { value: OmpJson } | { reset: true }) => {
    void applySetting(key, change).catch((cause: unknown) => {
      setInlineError(humanizeDaemonError(cause));
    });
  }, [applySetting]);

  return (
    <div className="flex min-w-0 flex-col gap-5" data-testid="omp-settings-page">
      {!canManage ? <OmpReadOnly subject="omp settings" /> : null}
      {inlineError ? <Notice tone="danger" onDismiss={() => setInlineError(null)}>{inlineError}</Notice> : null}
      <OmpSettingsState load={load} reload={reload} loadingLabel="Loading omp settings">
        {({ settings }) => {
          const editing = editingKey ? settings.find((item) => item.key === editingKey) ?? null : null;
          return (
            <>
              {GROUPS.map(({ title, matches, includesCompaction }) => {
                const rows = settings.filter(({ key }) => matches(key));
                if (rows.length === 0 && !includesCompaction) return null;
                return (
                  <RowGroup inset key={title} title={title}>
                    {rows.map((setting) => (
                      <SettingRow
                        key={setting.key}
                        setting={setting}
                        canManage={canManage}
                        busy={pendingKey === setting.key}
                        onInlineChange={(change) => inlineChange(setting.key, change)}
                        onEdit={() => setEditingKey(setting.key)}
                      />
                    ))}
                    {includesCompaction ? (
                      <Row
                        title="Compaction"
                        chevron
                        onClick={onCompaction}
                        testId="omp-settings-compaction"
                      />
                    ) : null}
                  </RowGroup>
                );
              })}
              {editing ? (
                <SettingEditSheet
                  key={editing.key}
                  setting={editing}
                  onSave={(change) => applySetting(editing.key, change)}
                  onClose={() => setEditingKey(null)}
                />
              ) : null}
            </>
          );
        }}
      </OmpSettingsState>
    </div>
  );
}

function SettingRow({
  setting,
  canManage,
  busy,
  onInlineChange,
  onEdit,
}: {
  setting: OmpSetting;
  canManage: boolean;
  busy: boolean;
  onInlineChange: (change: { value: OmpJson } | { reset: true }) => void;
  onEdit: () => void;
}) {
  const { key, value, source, schema } = setting;
  const editable = canManage && source !== "project";
  const projectNote = source === "project" ? "Set by this project" : undefined;

  if (schema.type === "boolean") {
    if (!editable) {
      return (
        <Row
          testId={`omp-setting-${key}`}
          title={schema.label}
          subtitle={projectNote}
          trailing={value === true ? "On" : "Off"}
        />
      );
    }
    return (
      <SwitchRow
        testId={`omp-setting-${key}`}
        title={schema.label}
        checked={value === true}
        disabled={busy}
        onCheckedChange={(checked) => onInlineChange({ value: checked })}
      />
    );
  }

  if (schema.type === "enum" && editable && schema.enum?.length) {
    const options: ChoiceOption<string>[] = schema.enum.map((opt) => ({
      value: opt,
      label: formatEnumLabel(key, opt),
    }));
    const current = typeof value === "string" ? value : "";
    return (
      <ChoiceRow
        testId={`omp-setting-${key}`}
        optionTestIdPrefix={`omp-option-${key}`}
        title={schema.label}
        value={current}
        options={options}
        disabled={busy}
        onChange={(next) => onInlineChange({ value: next })}
      />
    );
  }

  return (
    <Row
      testId={`omp-setting-${key}`}
      title={schema.label}
      subtitle={projectNote}
      trailing={formatSettingSummary(setting)}
      chevron={editable}
      disabled={busy}
      onClick={editable ? onEdit : undefined}
    />
  );
}

function SettingEditSheet({
  setting,
  onSave,
  onClose,
}: {
  setting: OmpSetting;
  onSave: (change: { value: OmpJson } | { reset: true }) => Promise<OmpSetting>;
  onClose: () => void;
}) {
  const id = useId();
  const { key, value, source, schema } = setting;
  const [draft, setDraft] = useState(() => draftText(setting));
  const [patterns, setPatterns] = useState<string[]>(() => (Array.isArray(value) ? value.map(String) : []));
  const [newPattern, setNewPattern] = useState("");
  const [pending, setPending] = useState<"save" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isList = schema.type === "string[]";
  const numeric = schema.type === "number";
  const effectiveDraft = isList ? patterns.join("\n") : draft;
  const dirty = effectiveDraft !== draftText(setting);

  async function submit(change: { value: OmpJson } | { reset: true }) {
    if (pending) return;
    setPending("reset" in change ? "reset" : "save");
    setError(null);
    try {
      await onSave(change);
      onClose();
    } catch (cause: unknown) {
      setError(humanizeDaemonError(cause));
    } finally {
      setPending(null);
    }
  }

  function handleSave() {
    const raw = isList
      ? [...patterns, ...(newPattern.trim() ? [newPattern.trim()] : [])].join("\n")
      : draft;
    const parsed = parseDraft(raw, schema);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    void submit(parsed);
  }

  function addPattern() {
    const trimmed = newPattern.trim();
    if (!trimmed) return;
    if (!patterns.includes(trimmed)) setPatterns((prev) => [...prev, trimmed]);
    setNewPattern("");
    setError(null);
  }

  return (
    <BottomSheet
      open
      onOpenChange={(open) => { if (!open && !pending) onClose(); }}
      title={schema.label}
      testId="omp-setting-sheet"
      headerActions={
        source === "global" ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="omp-setting-reset"
            aria-label="Reset to default"
            title="Reset to default"
            disabled={pending !== null}
            onClick={() => void submit({ reset: true })}
            className="size-[44px] text-muted-foreground hover:text-foreground"
          >
            <RotateCcwIcon aria-hidden className="size-4.5" strokeWidth={1.6} />
          </Button>
        ) : undefined
      }
      footer={
        <SheetFooter>
          <Button
            type="button"
            variant="primary"
            data-testid="omp-setting-save"
            disabled={pending !== null || (!dirty && !(isList && newPattern.trim()))}
            onClick={handleSave}
          >
            {pending === "save" ? "Saving…" : "Save"}
          </Button>
        </SheetFooter>
      }
    >
      <div className="flex flex-col gap-3.5" aria-busy={pending !== null}>
        {error ? <Notice tone="danger" testId="omp-setting-error">{error}</Notice> : null}

        {isList ? (
          <>
            <RowGroup inset="sheet" testId="omp-pattern-chips">
              {patterns.length > 0 ? (
                patterns.map((item) => (
                  <Row
                    key={item}
                    title={<span className="font-mono text-ui">{item}</span>}
                    trailing={
                      <button
                        type="button"
                        aria-label={`Remove ${item}`}
                        disabled={pending !== null}
                        onClick={() => setPatterns((prev) => prev.filter((p) => p !== item))}
                        className="flex size-7 items-center justify-center rounded-full bg-surface-3/80 text-muted-foreground transition-colors hover:bg-surface-3 hover:text-foreground active:scale-[0.92] disabled:opacity-45"
                      >
                        <XIcon className="size-3.5" aria-hidden />
                      </button>
                    }
                  />
                ))
              ) : (
                <Row title={<span className="text-muted-foreground">{key === "enabledModels" ? "All models" : "None"}</span>} />
              )}
            </RowGroup>
            <form
              className="flex items-center gap-2 rounded-full border border-border-subtle bg-surface-2 py-1.5 pl-4 pr-1.5 transition-colors focus-within:border-control"
              onSubmit={(event) => {
                event.preventDefault();
                addPattern();
              }}
            >
              <input
                id={id}
                type="text"
                aria-label={`Add ${schema.label.toLowerCase()}`}
                placeholder={key === "enabledModels" ? "anthropic/*" : "Add…"}
                value={newPattern}
                spellCheck={false}
                autoCapitalize="none"
                disabled={pending !== null}
                onChange={(event) => setNewPattern(event.currentTarget.value)}
                className="min-h-8 min-w-0 flex-1 bg-transparent font-mono text-body text-foreground placeholder:font-sans placeholder:text-tertiary outline-none"
              />
              <button
                type="submit"
                aria-label="Add"
                disabled={!newPattern.trim() || pending !== null}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-background transition-[transform,opacity,background-color] active:scale-[0.92] disabled:bg-surface-3 disabled:text-tertiary"
              >
                <PlusIcon className="size-4" strokeWidth={2.2} aria-hidden />
              </button>
            </form>
          </>
        ) : schema.type === "record" ? (
          <RowGroup inset="sheet">
            <div className="p-3">
              <Textarea
                id={id}
                aria-label={schema.label}
                rows={4}
                spellCheck={false}
                value={draft}
                disabled={pending !== null}
                onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }}
                className="resize-none rounded-lg border-transparent bg-transparent font-mono text-code"
              />
            </div>
          </RowGroup>
        ) : (
          <form
            className="flex items-center gap-2 rounded-full border border-border-subtle bg-surface-2 px-4 py-1.5 transition-colors focus-within:border-control"
            onSubmit={(event) => {
              event.preventDefault();
              handleSave();
            }}
          >
            <Input
              id={id}
              aria-label={schema.label}
              type={numeric ? "number" : "text"}
              inputMode={numeric ? "decimal" : "text"}
              min={schema.min}
              max={schema.max}
              step={numeric ? "any" : undefined}
              placeholder="—"
              value={draft}
              disabled={pending !== null}
              autoFocus
              onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }}
              className="h-9 min-w-0 flex-1 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
            />
            {schema.unit ? (
              <span className="shrink-0 text-meta text-muted-foreground">{schema.unit}</span>
            ) : null}
          </form>
        )}
      </div>
    </BottomSheet>
  );
}
