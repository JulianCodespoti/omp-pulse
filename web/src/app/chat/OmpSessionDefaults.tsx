import { useEffect, useState, useRef, type ReactNode } from "react";
import {
  ArrowDownIcon, ArrowUpIcon, BellIcon, CloudIcon, CoinsIcon, FeatherIcon, FootprintsIcon, ForwardIcon, GaugeIcon, GlassesIcon,
  HistoryIcon, ImageIcon, MapIcon, Minimize2Icon, OctagonXIcon, PlayIcon, RotateCcwIcon, ScissorsIcon, SparklesIcon, TargetIcon,
  type LucideIcon,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { readPairingToken } from "@/platform/browser-storage";
import { listOmpConfig, writeOmpConfig, type OmpJson, type OmpSetting } from "@/runtime/omp-admin";
import { DaemonApi } from "@/runtime/rpc-client";
import { selectorName } from "../settings/omp-settings-data";
import { IconAction } from "../ui/IconAction";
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
const METHOD_ICONS: Record<Method, LucideIcon> = {
  remote: CloudIcon, snapcompact: ImageIcon, handoff: ForwardIcon, shake: ScissorsIcon, soft: FeatherIcon,
};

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

function DefaultToggle({ editor, name, icon, label }: { editor: Editor; name: string; icon: ReactNode; label: string }) {
  const setting = editor.setting(name);
  if (!setting || typeof setting.value !== "boolean") return null;
  return (
    <SwitchRow
      id={`default-${name}`}
      leading={icon}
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
  return kind === "selector" ? selectorName(value) : value;
}

function DefaultField({ editor, name, icon, label, kind, description }: {
  editor: Editor; name: string; icon: ReactNode; label: string; kind: "tokens" | "percent" | "usd" | "selector"; description?: string;
}) {
  const setting = editor.setting(name);
  if (!setting) return null;
  const value = typeof setting.value === "string" || (typeof setting.value === "number" && setting.value >= 0) ? String(setting.value) : "";
  return <DefaultRow key={`${setting.source}:${value}`} {...{ editor, name, icon, label, kind, description, value }} />;
}

function DefaultRow({ editor, name, icon, label, kind, description, value }: {
  editor: Editor; name: string; icon: ReactNode; label: string; kind: "tokens" | "percent" | "usd" | "selector"; description?: string; value: string;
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
        leading={icon}
        title={label}
        chevron
        disabled={editor.busy}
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
          <IconAction Icon={RotateCcwIcon} label={`Reset ${label}`} className="mr-1.5" disabled={editor.busy} onClick={() => { setError(null); editor.write(name, { reset: true }); setOpen(false); }} />
        ) : undefined}
        footer={(
          <SheetFooter>
            <Button
              type="button"
              variant="primary"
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
            aria-label={label}
            onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }}
          />
          {error ? <p role="alert" className="px-4 text-note text-danger">{error}</p> : null}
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
    <RowGroup title="Tried in this order">
      {order.map((method, index) => {
        const label = METHOD_LABELS[method];
        const Icon = METHOD_ICONS[method];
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
            leading={<Icon />}
            title={<label htmlFor={`method-${method}`}>{label}</label>}
            trailing={
              <span className="flex items-center gap-3">
                {included ? (
                  <>
                    <IconAction Icon={ArrowUpIcon} label={`Move ${label} up`} disabled={editor.busy || index === 0} onClick={() => move(-1)} />
                    <IconAction Icon={ArrowDownIcon} label={`Move ${label} down`} disabled={editor.busy || index === active.length - 1} onClick={() => move(1)} />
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
        <Row leading={<RotateCcwIcon />} title="Reset order" onClick={() => editor.write(key, { reset: true })} disabled={editor.busy} />
      ) : null}
    </RowGroup>
  );
}

export function CompactionDefaults() {
  return (
    <DefaultsEditor>
      {(editor) => (
        <div className="space-y-6">
          <RowGroup title="Every chat">
            <DefaultToggle editor={editor} name="compaction.enabled" icon={<Minimize2Icon />} label="Compact automatically" />
            <DefaultField editor={editor} name="compaction.thresholdPercent" icon={<GaugeIcon />} label="When this full" kind="percent" />
            <DefaultField editor={editor} name="compaction.thresholdTokens" icon={<CoinsIcon />} label="At this many tokens" kind="tokens" description="Used instead of the percentage" />
            <DefaultField editor={editor} name="compaction.keepRecentTokens" icon={<HistoryIcon />} label="Recent tokens to keep" kind="tokens" />
            <DefaultToggle editor={editor} name="compaction.autoContinue" icon={<PlayIcon />} label="Carry on afterwards" />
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
        <RowGroup title="Every chat">
          <DefaultField editor={editor} name="session.warnCost" icon={<BellIcon />} label="Warn at" kind="usd" />
          <DefaultField editor={editor} name="session.maxCost" icon={<OctagonXIcon />} label="Stop at" kind="usd" />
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
          <RowGroup title="Every chat">
            <DefaultToggle editor={editor} name="advisor.enabled" icon={<GlassesIcon />} label="Advisor" />
            <DefaultToggle editor={editor} name="prewalk.enabled" icon={<FootprintsIcon />} label="Switch model after planning" />
            <DefaultField editor={editor} name="prewalk.from" icon={<MapIcon />} label="Planning model" kind="selector" />
            <DefaultField editor={editor} name="prewalk.into" icon={<ForwardIcon />} label="Model to switch to" kind="selector" />
            {auto && typeof auto.value === "string" ? (
              <ChoiceRow
                leading={<SparklesIcon />}
                title="Switch by itself"
                value={auto.value as "off" | "suggest" | "on"}
                options={AUTO_PREWALK_OPTIONS}
                disabled={editor.busy}
                testId="default-prewalk-auto"
                optionTestIdPrefix="default-prewalk-auto"
                onChange={(value) => editor.write("prewalk.auto", { value })}
              />
            ) : null}
            <DefaultField editor={editor} name="prewalk.autoTarget" icon={<TargetIcon />} label="Switch by itself to" kind="selector" />
          </RowGroup>
        );
      }}
    </DefaultsEditor>
  );
}
