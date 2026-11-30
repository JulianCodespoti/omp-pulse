import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi, type CacheWarmingMode, type ConversationControls, type CostCaps } from "@/runtime/rpc-client";
import { startVisibleInterval } from "@/runtime/visible-interval";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { SheetError, SheetLoading } from "../ui/Sheet";
import { AdvisorPrewalkDefaults, SpendingDefaults } from "./OmpSessionDefaults";

type ParsedCaps = { ok: true; caps: CostCaps } | { ok: false; error: string };

/** Empty fields inherit defaults. Enter USD as a decimal without currency symbols. */
export function parseSpendingCaps(warn: string, stop: string): ParsedCaps {
  const amount = (input: string): number | null | undefined => {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return undefined;
    const value = Number(trimmed);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  };
  const warnCost = amount(warn);
  const maxCost = amount(stop);
  if (warnCost === undefined || maxCost === undefined) return { ok: false, error: "Enter positive amounts in USD, or leave a field blank to inherit its default." };
  if (warnCost !== null && maxCost !== null && warnCost > maxCost) return { ok: false, error: "Warn at must be no higher than Stop at." };
  return { ok: true, caps: { warnCost, maxCost } };
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });

const CACHE_CHOICES: readonly { value: CacheWarmingMode; label: string }[] = [
  { value: "off", label: "Off" }, { value: "streaming", label: "Streaming" }, { value: "idle", label: "Idle" },
];

/** The daemon's code for a desktop omp whose Pulse extension predates these controls. */
const EXTENSION_OUTDATED = "desktop_extension_outdated";

export type ConversationControlsState = {
  controls: ConversationControls | undefined;
  /**
   * The desktop omp loaded a Pulse extension older than these controls. Nothing
   * here can work until omp restarts, so callers hide the controls and say so
   * once; a Retry in the middle of the sheet could never succeed.
   */
  outdated: boolean;
  /** A read or write failed for any other reason. */
  warning: string | null;
  busy: boolean;
  refresh: () => void;
  mutate: (write: (api: DaemonApi) => Promise<unknown>) => void;
};

/**
 * Advisor, prewalk, spending caps and cache warming, read from the live writer
 * (not the configured defaults) while `sessionPath` is set, and polled while
 * the page is visible so a change made on the computer shows up.
 */
export function useConversationControls(sessionPath: string | null, disabled: boolean): ConversationControlsState {
  const token = readPairingToken() ?? "";
  const api = useMemo(() => new DaemonApi(token), [token]);
  const [controls, setControls] = useState<ConversationControls>();
  const [outdated, setOutdated] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const visit = useRef<AbortController | null>(null);
  const reading = useRef(false);
  const writing = useRef(false);
  const mutationVersion = useRef(0);
  const fail = useCallback((error: unknown) => {
    if (error !== null && typeof error === "object" && "code" in error && error.code === EXTENSION_OUTDATED) setOutdated(true);
    else setWarning(humanizeDaemonError(error));
  }, []);
  const refresh = useCallback(async () => {
    const active = visit.current;
    if (!sessionPath || !active || active.signal.aborted || reading.current || writing.current) return;
    const version = mutationVersion.current;
    reading.current = true;
    try {
      const current = await api.getConversationControls(sessionPath, active.signal);
      if (!active.signal.aborted && version === mutationVersion.current) { setControls(current); setOutdated(false); setWarning(null); }
    } catch (error) {
      if (!active.signal.aborted && version === mutationVersion.current) fail(error);
    } finally {
      if (active === visit.current) reading.current = false;
    }
  }, [api, sessionPath, fail]);
  useEffect(() => {
    const active = new AbortController();
    visit.current = active;
    reading.current = false;
    writing.current = false;
    setControls(undefined);
    setOutdated(false);
    setWarning(null);
    setSaving(false);
    if (!sessionPath) return () => active.abort();
    void refresh();
    const stop = startVisibleInterval(() => void refresh(), 8_000, { tickOnShow: true });
    return () => { active.abort(); stop(); };
  }, [refresh, sessionPath]);

  const mutate = useCallback((write: (api: DaemonApi) => Promise<unknown>) => {
    const active = visit.current;
    if (!sessionPath || !active || active.signal.aborted || disabled || writing.current || token !== (readPairingToken() ?? "")) return;
    writing.current = true;
    mutationVersion.current++;
    setSaving(true);
    setWarning(null);
    void (async () => {
      try {
        await write(api);
        if (active.signal.aborted || token !== (readPairingToken() ?? "")) return;
        const confirmed = await api.getConversationControls(sessionPath, active.signal);
        if (!active.signal.aborted) setControls(confirmed);
      } catch (error) {
        if (!active.signal.aborted) fail(error);
      } finally {
        if (active === visit.current && !active.signal.aborted) { writing.current = false; setSaving(false); }
      }
    })();
  }, [api, sessionPath, disabled, token, fail]);

  return { controls, outdated, warning, busy: disabled || saving, refresh: () => void refresh(), mutate };
}

/** One-line state for the settings index rows. */
export function spendingSummary(cost: NonNullable<ConversationControls["cost"]>): string {
  const spent = usd.format(cost.spent);
  return cost.maxCost === null ? `${spent} spent · no cap` : `${spent} of ${usd.format(cost.maxCost)}`;
}
export function prewalkSummary(prewalk: ConversationControls["prewalk"]): string {
  return prewalk ? `Armed → ${prewalk.target}` : "Off";
}
export function cacheWarmingSummary(mode: CacheWarmingMode): string {
  return CACHE_CHOICES.find((choice) => choice.value === mode)?.label ?? mode;
}

/** The one place the sheet explains missing controls: quiet, at the end, never a Retry. */
export function ControlsUnavailable({ state }: { state: ConversationControlsState }) {
  if (state.outdated) {
    return <p className="text-meta text-muted-foreground" data-testid="controls-outdated">
      Advisor, prewalk, spending caps and cache warming need the newer Pulse extension. Restart omp on your computer to load it.
    </p>;
  }
  if (state.warning) return <SheetError message={state.warning} onRetry={state.refresh} />;
  return null;
}

/** The Advisor switch, shown only once the owner reports it. */
export function AdvisorRow({ state, sessionPath }: { state: ConversationControlsState; sessionPath: string }) {
  const advisor = state.controls?.advisor;
  if (!advisor) return null;
  return <Row title={<label htmlFor="session-advisor">Advisor</label>}
    // Only an enabled advisor has something worth saying (e.g. no model is assigned).
    subtitle={advisor.enabled ? advisor.status.split("\n", 1)[0] : undefined}
    trailing={<Switch id="session-advisor" checked={advisor.enabled} disabled={state.busy}
      onCheckedChange={(enabled) => state.mutate((api) => api.setAdvisor(sessionPath, enabled))} />} />;
}

/** A page body that needs the controls: loading, the outdated note, or the page. */
function ControlsPage({ state, children }: { state: ConversationControlsState; children: (controls: ConversationControls) => React.ReactNode }) {
  if (state.controls) return <div className="space-y-4">
    {state.warning ? <SheetError message={state.warning} onRetry={state.refresh} /> : null}
    {children(state.controls)}
  </div>;
  if (state.outdated || state.warning) return <ControlsUnavailable state={state} />;
  return <SheetLoading label="Loading conversation controls…" />;
}

function SpendingCaps({ value, busy, onSave }: {
  value: NonNullable<ConversationControls["cost"]>; busy: boolean; onSave: (caps: CostCaps) => void;
}) {
  const startWarn = value.warnCost?.toString() ?? "";
  const startStop = value.maxCost?.toString() ?? "";
  const [warn, setWarn] = useState(startWarn);
  const [stop, setStop] = useState(startStop);
  const [submitted, setSubmitted] = useState(false);
  const parsed = parseSpendingCaps(warn, stop);
  const over = value.maxCost !== null && value.spent >= value.maxCost;
  return <form className="space-y-3 px-4 py-3" onSubmit={(event) => {
    event.preventDefault();
    setSubmitted(true);
    if (parsed.ok && !busy) onSave(parsed.caps);
  }}>
    <p className={over ? "text-meta text-danger" : "text-meta text-muted-foreground"}>
      {spendingSummary(value)}{over ? " · next model request blocked" : ""}
    </p>
    <div className="grid grid-cols-2 gap-2">
      <label className="space-y-1 text-ui">Warn at (USD)
        <Input data-testid="session-warn-cost" inputMode="decimal" value={warn} placeholder="Default" disabled={busy}
          onChange={(event) => { setWarn(event.currentTarget.value); setSubmitted(false); }} />
      </label>
      <label className="space-y-1 text-ui">Stop at (USD)
        <Input data-testid="session-max-cost" inputMode="decimal" value={stop} placeholder="Default" disabled={busy}
          onChange={(event) => { setStop(event.currentTarget.value); setSubmitted(false); }} />
      </label>
    </div>
    {submitted && !parsed.ok ? <p role="alert" className="text-meta text-danger">{parsed.error}</p> : null}
    <Button type="submit" variant="secondary" disabled={busy || warn === startWarn && stop === startStop}>Save caps</Button>
  </form>;
}

export function SpendingPage({ state, sessionPath }: { state: ConversationControlsState; sessionPath: string }) {
  return <ControlsPage state={state}>{({ cost }) => <>
    {cost ? <RowGroup title="This conversation" footer="Includes subagents. Blank uses the default.">
      <SpendingCaps key={`${cost.warnCost}:${cost.maxCost}`} value={cost} busy={state.busy}
        onSave={(caps) => state.mutate((api) => api.setCostCaps(sessionPath, caps))} />
    </RowGroup> : <p className="text-meta text-muted-foreground">This agent doesn’t report spending.</p>}
    <SpendingDefaults />
  </>}</ControlsPage>;
}

export function PrewalkPage({ state, sessionPath }: { state: ConversationControlsState; sessionPath: string }) {
  const token = readPairingToken() ?? "";
  const [target, setTarget] = useState("");
  const [choices, setChoices] = useState<readonly { key: string; label: string }[]>();
  const [modelError, setModelError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const loadModels = async () => {
    if (choices || fetching) return;
    setFetching(true);
    setModelError(null);
    try {
      const models = await new DaemonApi(token).getAvailableModels(sessionPath);
      if (!live.current) return;
      const found = new Map<string, string>();
      for (const model of models) {
        if (typeof model?.id !== "string" || typeof model.provider !== "string" || !model.id || !model.provider || /\s/.test(`${model.provider}${model.id}`)) continue;
        found.set(`${model.provider}/${model.id}`, `${model.name || model.id} · ${model.provider}`);
      }
      setChoices(Array.from(found, ([key, label]) => ({ key, label })).sort((a, b) => a.label.localeCompare(b.label)));
    } catch (error) {
      if (live.current) setModelError(humanizeDaemonError(error));
    } finally {
      if (live.current) setFetching(false);
    }
  };
  return <ControlsPage state={state}>{({ prewalk }) => <>
    {prewalk !== undefined ? <RowGroup title="This conversation" footer="Hands off to the target model at the next edit or write.">
      <Row title={<label htmlFor="session-prewalk">Prewalk</label>} subtitle={prewalkSummary(prewalk)} trailing={
        <Switch id="session-prewalk" checked={prewalk !== null} disabled={state.busy}
          onCheckedChange={(enabled) => state.mutate((api) => api.setPrewalk(sessionPath, enabled ? { enabled, target: target || undefined } : { enabled }))} />
      } />
      {!prewalk ? <div className="space-y-2 px-4 py-3">
        <label className="block text-ui" htmlFor="prewalk-target">Target model</label>
        <select id="prewalk-target" className="w-full rounded-md border border-control bg-background p-2 text-ui" value={target}
          disabled={state.busy} onFocus={() => void loadModels()} onChange={(event) => setTarget(event.currentTarget.value)}>
          <option value="">Configured target</option>
          {choices?.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
        </select>
        {!choices ? <Button type="button" variant="ghost" size="sm" disabled={state.busy || fetching} onClick={() => void loadModels()}>{fetching ? "Loading models…" : "Load model catalogue"}</Button> : null}
        {modelError ? <p role="alert" className="text-meta text-danger">{modelError}</p> : null}
      </div> : null}
    </RowGroup> : <p className="text-meta text-muted-foreground">This agent doesn’t report prewalk.</p>}
    <AdvisorPrewalkDefaults />
  </>}</ControlsPage>;
}

export function CacheWarmingPage({ state, sessionPath }: { state: ConversationControlsState; sessionPath: string }) {
  return <ControlsPage state={state}>{({ cacheWarming }) => cacheWarming ? (
    <RowGroup title="This conversation" footer="Keeps the model’s prompt cache warm, which can add spend.">
      <div className="px-4 py-3">
        <Segmented aria-label="Cache warming" options={CACHE_CHOICES.map((option) => ({ ...option, disabled: state.busy }))} value={cacheWarming}
          onChange={(mode) => {
            if (mode === "off" || mode === "streaming" || mode === "idle") state.mutate((api) => api.setCacheWarming(sessionPath, mode));
          }} />
      </div>
    </RowGroup>
  ) : <p className="text-meta text-muted-foreground">This agent doesn’t report cache warming.</p>}</ControlsPage>;
}
