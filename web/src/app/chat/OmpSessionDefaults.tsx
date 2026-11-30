import { useEffect, useState, useRef, type ReactNode } from "react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { readPairingToken } from "@/platform/browser-storage";
import { listOmpConfig, writeOmpConfig, type OmpJson, type OmpSetting } from "@/runtime/omp-admin";
import { DaemonApi } from "@/runtime/rpc-client";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup } from "../ui/Row";
import { SheetError, SheetLoading } from "../ui/Sheet";

const METHOD_LABELS = {
  remote: "Remote", snapcompact: "Snapcompact", handoff: "Handoff", shake: "Shake", soft: "Soft",
};
type Method = keyof typeof METHOD_LABELS;
const METHODS: readonly Method[] = ["remote", "snapcompact", "handoff", "shake", "soft"];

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
        if (current()) setView((old) => old.status === "ready"
          ? { status: "ready", settings: old.settings.map((item) => item.key === key ? setting : item) }
          : old);
      },
      (failure: unknown) => { if (current()) setError(humanizeDaemonError(failure)); },
    ).finally(() => {
      if (current()) { pending.current = false; setSaving(false); }
    });
  };
  return <>
    {error ? <Notice tone="danger" onDismiss={() => setError(null)}>{error}</Notice> : null}
    {children({ setting: (key) => view.settings.find((item) => item.key === key), write, busy: saving })}
  </>;
}

function DefaultToggle({ editor, name, label }: { editor: Editor; name: string; label: string }) {
  const setting = editor.setting(name);
  if (!setting || typeof setting.value !== "boolean") return null;
  return <Row title={<label htmlFor={`default-${name}`}>{label}</label>} trailing={
    <Switch id={`default-${name}`} checked={setting.value} disabled={editor.busy}
      onCheckedChange={(value) => editor.write(name, { value })} />
  } />;
}

function DefaultField({ editor, name, label, kind, description }: {
  editor: Editor; name: string; label: string; kind: "tokens" | "percent" | "usd" | "selector"; description?: string;
}) {
  const setting = editor.setting(name);
  if (!setting) return null;
  const value = typeof setting.value === "string" || typeof setting.value === "number" && setting.value >= 0 ? String(setting.value) : "";
  return <DefaultInput key={`${setting.source}:${value}`} {...{ editor, name, label, kind, description, value }} />;
}

function DefaultInput({ editor, name, label, kind, description, value }: {
  editor: Editor; name: string; label: string; kind: "tokens" | "percent" | "usd" | "selector"; description?: string; value: string;
}) {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  return <form className="space-y-2 px-4 py-3" onSubmit={(event) => {
    event.preventDefault();
    const trimmed = draft.trim();
    if (!trimmed) { editor.write(name, { reset: true }); return; }
    if (kind === "selector") { editor.write(name, { value: trimmed }); return; }
    const amount = Number(trimmed);
    const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed);
    if (!decimal || !Number.isFinite(amount) || (kind === "tokens" && !Number.isSafeInteger(amount)) ||
      (kind !== "tokens" && amount <= 0) || (kind === "percent" && amount > 100)) {
      setError(kind === "tokens" ? "Enter a whole number of tokens." : kind === "percent" ? "Enter a percentage above 0 and at most 100." : "Enter a positive amount in USD.");
      return;
    }
    editor.write(name, { value: amount });
  }}>
    <label htmlFor={`default-${name}`} className="block text-ui">{label}</label>
    {description ? <p className="text-meta text-muted-foreground">{description}</p> : null}
    <div className="flex items-center gap-2">
      <Input id={`default-${name}`} value={draft} inputMode={kind === "tokens" ? "numeric" : kind === "selector" ? "text" : "decimal"}
        placeholder="Use omp default" disabled={editor.busy} aria-invalid={Boolean(error)}
        onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }} />
      <Button type="submit" size="sm" variant="secondary" disabled={editor.busy || draft === value}>Save</Button>
      <Button type="button" size="sm" variant="ghost" disabled={editor.busy || editor.setting(name)?.source === "default"}
        onClick={() => { setError(null); editor.write(name, { reset: true }); }}>Reset</Button>
    </div>
    {error ? <p role="alert" className="text-meta text-danger">{error}</p> : null}
  </form>;
}

function MethodOrder({ editor }: { editor: Editor }) {
  const key = "compaction.methodOrder";
  const setting = editor.setting(key);
  if (!setting || !Array.isArray(setting.value)) return null;
  const active = setting.value.filter((method): method is Method => typeof method === "string" && METHODS.some((choice) => choice === method));
  const order = [...active, ...METHODS.filter((method) => !active.includes(method))];
  return <RowGroup title="Method order" footer="omp tries the included methods in this order. A method that doesn’t fit the current model is skipped.">
    {order.map((method, index) => {
      const label = METHOD_LABELS[method];
      const included = index < active.length;
      const move = (delta: number) => {
        const next = active.slice();
        next.splice(index, 1);
        next.splice(index + delta, 0, method);
        editor.write(key, { value: next });
      };
      return <Row key={method} title={<label htmlFor={`method-${method}`}>{label}</label>} trailing={<>
        <Button size="icon" variant="ghost" aria-label={`Move ${label} up`} disabled={editor.busy || !included || index === 0} onClick={() => move(-1)}><ArrowUpIcon /></Button>
        <Button size="icon" variant="ghost" aria-label={`Move ${label} down`} disabled={editor.busy || !included || index === active.length - 1} onClick={() => move(1)}><ArrowDownIcon /></Button>
        <Switch id={`method-${method}`} checked={included} disabled={editor.busy}
          onCheckedChange={(on) => editor.write(key, { value: on ? [...active, method] : active.filter((item) => item !== method) })} />
      </>} />;
    })}
    <Row title="Reset method order" onClick={() => editor.write(key, { reset: true })} disabled={editor.busy || setting.source === "default"} />
  </RowGroup>;
}

export function CompactionDefaults() {
  return <DefaultsEditor>{(editor) => <div className="space-y-3">
    <RowGroup title="Auto-compaction defaults" footer="These are global settings. Project overrides can still take precedence.">
      <DefaultToggle editor={editor} name="compaction.enabled" label="Compact automatically" />
      <DefaultField editor={editor} name="compaction.thresholdPercent" label="Threshold (%)" kind="percent" description="Uses a percentage of the context window when no token threshold is set." />
      <DefaultField editor={editor} name="compaction.thresholdTokens" label="Threshold (tokens)" kind="tokens" description="A fixed token threshold takes precedence over the percentage." />
      <DefaultField editor={editor} name="compaction.keepRecentTokens" label="Recent tokens to keep" kind="tokens" />
      <DefaultToggle editor={editor} name="compaction.autoContinue" label="Continue after compaction" />
    </RowGroup>
    <MethodOrder editor={editor} />
  </div>}</DefaultsEditor>;
}

export function SpendingDefaults() {
  return <DefaultsEditor>{(editor) => <RowGroup title="Spending defaults" footer="Limits use USD and include subagents. These are global settings; project or launch overrides can still take precedence.">
    <DefaultField editor={editor} name="session.warnCost" label="Warn at (USD)" kind="usd" />
    <DefaultField editor={editor} name="session.maxCost" label="Stop at (USD)" kind="usd" />
  </RowGroup>}</DefaultsEditor>;
}

export function AdvisorPrewalkDefaults() {
  return <DefaultsEditor>{(editor) => {
    const auto = editor.setting("prewalk.auto");
    return <RowGroup title="Advisor and prewalk defaults" footer="Model selectors can be provider/model or a role such as @smol.">
      <DefaultToggle editor={editor} name="advisor.enabled" label="Advisor" />
      <DefaultToggle editor={editor} name="prewalk.enabled" label="Enable prewalk on startup" />
      <DefaultField editor={editor} name="prewalk.from" label="Planning model" kind="selector" />
      <DefaultField editor={editor} name="prewalk.into" label="Handoff model" kind="selector" />
      {auto && typeof auto.value === "string" ? <Row title={<label htmlFor="default-prewalk-auto">Auto-prewalk</label>} trailing={
        <select className="rounded-md border border-control bg-background px-2 py-2" id="default-prewalk-auto" value={auto.value} disabled={editor.busy}
          onChange={(event) => editor.write("prewalk.auto", { value: event.currentTarget.value })}>
          <option value="off">Off</option><option value="suggest">Suggest</option><option value="on">On</option>
        </select>
      } /> : null}
      <DefaultField editor={editor} name="prewalk.autoTarget" label="Auto-prewalk target" kind="selector" />
    </RowGroup>;
  }}</DefaultsEditor>;
}
