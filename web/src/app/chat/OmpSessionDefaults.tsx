import { useEffect, useState, useRef, type ReactNode } from "react";
import { ArrowDownIcon, ArrowUpIcon, RotateCcwIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { readPairingToken } from "@/platform/browser-storage";
import { listOmpConfig, writeOmpConfig, type OmpJson, type OmpSetting } from "@/runtime/omp-admin";
import { DaemonApi } from "@/runtime/rpc-client";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup, SwitchRow } from "../ui/Row";
import { ChoiceRow } from "../ui/SelectRow";
import { BottomSheet, SheetError, SheetFooter, SheetLoading } from "../ui/Sheet";

const METHOD_LABELS = {
  remote: "Remote", snapcompact: "Snapcompact", handoff: "Handoff", shake: "Shake", soft: "Soft",
};
type Method = keyof typeof METHOD_LABELS;
const METHODS: readonly Method[] = ["remote", "snapcompact", "handoff", "shake", "soft"];

const AUTO_PREWALK_OPTIONS = [
  { value: "off", label: "Off" },
  { value: "suggest", label: "Suggest" },
  { value: "on", label: "On" },
] as const;

type DefaultsView = { status: "loading" } | { status: "error"; text: string } | { status: "ready"; settings: OmpSetting[] };
type Change = { value: OmpJson } | { reset: true };
type Editor = { setting: (key: string) => OmpSetting | undefined; write: (key: string, change: Change) => void; busy: boolean };

function DefaultsEditor({ children }: { children: (editor: Editor) => ReactNode }) {
  const token = readPairingToken() ?? "";
  const [view, setView] = useState<DefaultsView>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);
  const pending = useRef(false);
  useEffect(() => {
    const request = new AbortController();
    active.current = request;
    pending.current = false;
    setSaving(false);
    setError(null);
    setView({ status: "loading" });
    void listOmpConfig(new DaemonApi(token), undefined, request.signal).then(
      ({ settings }) => { if (!request.signal.aborted) setView({ status: "ready", settings }); },
      (failure: unknown) => { if (!request.signal.aborted) setView({ status: "error", text: humanizeDaemonError(failure) }); },
    );
    return () => request.abort();
  }, [token, attempt]);
  if (view.status === "loading") return <SheetLoading label="Loading omp defaults…" />;
  if (view.status === "error") return <SheetError message={view.text} onRetry={() => setAttempt((n) => n + 1)} />;
  const write = (key: string, change: Change) => {
    const visit = active.current;
    if (!visit || visit.signal.aborted || pending.current || token !== (readPairingToken() ?? "")) return;
    const current = () => !visit.signal.aborted && token === (readPairingToken() ?? "");
    pending.current = true;
    setSaving(true);
    setError(null);
    void writeOmpConfig(new DaemonApi(token), { key, scope: "global", ...change }).then(
      ({ setting }) => {
        if (current()) setView((old) => (old.status === "ready"
          ? { status: "ready", settings: old.settings.map((item) => (item.key === key ? setting : item)) }
          : old));
      },
      (failure: unknown) => { if (current()) setError(humanizeDaemonError(failure)); },
    ).finally(() => {
      if (current()) { pending.current = false; setSaving(false); }
    });
  };
  return (
    <>
      {error ? <Notice tone="danger" onDismiss={() => setError(null)}>{error}</Notice> : null}
      {children({ setting: (key) => view.settings.find((item) => item.key === key), write, busy: saving })}
    </>
  );
}

function DefaultToggle({ editor, name, label }: { editor: Editor; name: string; label: string }) {
  const setting = editor.setting(name);
  if (!setting || typeof setting.value !== "boolean") return null;
  return (
    <SwitchRow
      id={`default-${name}`}
      title={label}
      checked={setting.value}
      disabled={editor.busy}
      onCheckedChange={(value) => editor.write(name, { value })}
    />
  );
}

function formatDefaultValue(value: string, kind: "tokens" | "percent" | "usd" | "selector"): string {
  if (!value) return "Default";
  if (kind === "percent") return `${value}%`;
  if (kind === "usd") return `$${value}`;
  return value;
}

function DefaultField({ editor, name, label, kind, description }: {
  editor: Editor; name: string; label: string; kind: "tokens" | "percent" | "usd" | "selector"; description?: string;
}) {
  const setting = editor.setting(name);
  if (!setting) return null;
  const value = typeof setting.value === "string" || (typeof setting.value === "number" && setting.value >= 0) ? String(setting.value) : "";
  return <DefaultRow key={`${setting.source}:${value}`} {...{ editor, name, label, kind, description, value }} />;
}

function DefaultRow({ editor, name, label, kind, description, value }: {
  editor: Editor; name: string; label: string; kind: "tokens" | "percent" | "usd" | "selector"; description?: string; value: string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const overridden = editor.setting(name)?.source !== "default";
  const dirty = draft !== value;

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed) { editor.write(name, { reset: true }); setOpen(false); return; }
    if (kind === "selector") { editor.write(name, { value: trimmed }); setOpen(false); return; }
    const amount = Number(trimmed);
    const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed);
    if (!decimal || !Number.isFinite(amount) || (kind === "tokens" && !Number.isSafeInteger(amount)) ||
      (kind !== "tokens" && amount <= 0) || (kind === "percent" && amount > 100)) {
      setError(kind === "tokens" ? "Enter a whole number of tokens." : kind === "percent" ? "Enter a percentage above 0 and at most 100." : "Enter a positive amount in USD.");
      return;
    }
    editor.write(name, { value: amount });
    setOpen(false);
  };

  const placeholder = kind === "selector"
    ? "@smol or provider/model"
    : kind === "percent"
      ? "80"
      : kind === "usd"
        ? "5.00"
        : "Default";

  return (
    <>
      <Row
        title={label}
        disabled={editor.busy}
        chevron
        testId={`default-${name}`}
        onClick={() => { setDraft(value); setError(null); setOpen(true); }}
        trailing={
          <span className="inline-flex items-center gap-1.5 truncate">
            {overridden ? <span className="size-1.5 shrink-0 rounded-full bg-primary-text" aria-label="Custom" /> : null}
            <span className="truncate">{formatDefaultValue(value, kind)}</span>
          </span>
        }
      />
      <BottomSheet
        open={open}
        onOpenChange={setOpen}
        title={label}
        description={description}
        headerActions={overridden ? (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            disabled={editor.busy}
            aria-label={`Reset ${label}`}
            className="text-muted-foreground hover:text-foreground"
            onClick={() => { setError(null); editor.write(name, { reset: true }); setOpen(false); }}
          >
            <RotateCcwIcon aria-hidden className="size-[18px]" />
          </Button>
        ) : undefined}
        footer={(
          <SheetFooter>
            <Button
              type="button"
              variant="primary"
              className="w-full rounded-full"
              disabled={editor.busy || !dirty}
              onClick={submit}
            >
              Save
            </Button>
          </SheetFooter>
        )}
      >
        <form
          className="space-y-3"
          onSubmit={(event) => { event.preventDefault(); submit(); }}
        >
          <Input
            id={`default-${name}`}
            value={draft}
            inputMode={kind === "tokens" ? "numeric" : kind === "selector" ? "text" : "decimal"}
            placeholder={placeholder}
            disabled={editor.busy}
            aria-invalid={Boolean(error)}
            className="h-10 w-full rounded-full border-border-subtle bg-surface-2 px-4 text-ui"
            onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }}
          />
          {error ? <p role="alert" className="px-1 text-meta text-danger">{error}</p> : null}
        </form>
      </BottomSheet>
    </>
  );
}

function MethodOrder({ editor }: { editor: Editor }) {
  const key = "compaction.methodOrder";
  const setting = editor.setting(key);
  if (!setting || !Array.isArray(setting.value)) return null;
  const active = setting.value.filter((method): method is Method => typeof method === "string" && METHODS.some((choice) => choice === method));
  const order = [...active, ...METHODS.filter((method) => !active.includes(method))];
  return (
    <RowGroup inset="sheet" title="Method order" footer="omp tries the included methods in this order. A method that doesn’t fit the current model is skipped.">
      {order.map((method, index) => {
        const label = METHOD_LABELS[method];
        const included = index < active.length;
        const move = (delta: number) => {
          const next = active.slice();
          next.splice(index, 1);
          next.splice(index + delta, 0, method);
          editor.write(key, { value: next });
        };
        return (
          <Row
            key={method}
            title={<label htmlFor={`method-${method}`}>{label}</label>}
            trailing={
              <span className="flex items-center gap-1.5">
                {included ? (
                  <>
                    <Button size="icon-sm" variant="ghost" aria-label={`Move ${label} up`} disabled={editor.busy || index === 0} onClick={() => move(-1)}>
                      <ArrowUpIcon />
                    </Button>
                    <Button size="icon-sm" variant="ghost" aria-label={`Move ${label} down`} disabled={editor.busy || index === active.length - 1} onClick={() => move(1)}>
                      <ArrowDownIcon />
                    </Button>
                  </>
                ) : null}
                <Switch
                  id={`method-${method}`}
                  checked={included}
                  disabled={editor.busy}
                  onCheckedChange={(on) => editor.write(key, { value: on ? [...active, method] : active.filter((item) => item !== method) })}
                />
              </span>
            }
          />
        );
      })}
      {setting.source !== "default" ? (
        <Row title="Reset method order" onClick={() => editor.write(key, { reset: true })} disabled={editor.busy} />
      ) : null}
    </RowGroup>
  );
}

export function CompactionDefaults() {
  return (
    <DefaultsEditor>
      {(editor) => (
        <div className="space-y-4">
          <RowGroup inset="sheet" title="Auto-compaction defaults">
            <DefaultToggle editor={editor} name="compaction.enabled" label="Compact automatically" />
            <DefaultField editor={editor} name="compaction.thresholdPercent" label="Threshold (%)" kind="percent" description="Percentage of context window used when no token threshold is set." />
            <DefaultField editor={editor} name="compaction.thresholdTokens" label="Threshold (tokens)" kind="tokens" description="Fixed token threshold; overrides the percentage when set." />
            <DefaultField editor={editor} name="compaction.keepRecentTokens" label="Recent tokens to keep" kind="tokens" />
            <DefaultToggle editor={editor} name="compaction.autoContinue" label="Continue after compaction" />
          </RowGroup>
          <MethodOrder editor={editor} />
        </div>
      )}
    </DefaultsEditor>
  );
}

export function SpendingDefaults() {
  return (
    <DefaultsEditor>
      {(editor) => (
        <RowGroup inset="sheet" title="Spending defaults">
          <DefaultField editor={editor} name="session.warnCost" label="Warn at (USD)" kind="usd" />
          <DefaultField editor={editor} name="session.maxCost" label="Stop at (USD)" kind="usd" />
        </RowGroup>
      )}
    </DefaultsEditor>
  );
}

export function AdvisorPrewalkDefaults() {
  return (
    <DefaultsEditor>
      {(editor) => {
        const auto = editor.setting("prewalk.auto");
        return (
          <RowGroup inset="sheet" title="Advisor and prewalk defaults">
            <DefaultToggle editor={editor} name="advisor.enabled" label="Advisor" />
            <DefaultToggle editor={editor} name="prewalk.enabled" label="Enable prewalk on startup" />
            <DefaultField editor={editor} name="prewalk.from" label="Planning model" kind="selector" />
            <DefaultField editor={editor} name="prewalk.into" label="Handoff model" kind="selector" />
            {auto && typeof auto.value === "string" ? (
              <ChoiceRow
                title="Auto-prewalk"
                value={auto.value as "off" | "suggest" | "on"}
                options={AUTO_PREWALK_OPTIONS}
                disabled={editor.busy}
                testId="default-prewalk-auto"
                optionTestIdPrefix="default-prewalk-auto"
                onChange={(value) => editor.write("prewalk.auto", { value })}
              />
            ) : null}
            <DefaultField editor={editor} name="prewalk.autoTarget" label="Auto-prewalk target" kind="selector" />
          </RowGroup>
        );
      }}
    </DefaultsEditor>
  );
}
