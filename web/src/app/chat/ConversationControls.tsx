import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCcwIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi, type CacheWarmingMode, type ConversationControls, type CostCaps } from "@/runtime/rpc-client";
import { startVisibleInterval } from "@/runtime/visible-interval";
import { shortModel } from "../session-format";
import { ModelPicker, modelKey, useModelCatalogue } from "../sessions/ModelPicker";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { ProviderLogo } from "../ui/ProviderLogo";
import { Row, RowGroup, SwitchRow } from "../ui/Row";
import { ChoiceRow } from "../ui/SelectRow";
import { BottomSheet, SheetError, SheetFooter, SheetLoading } from "../ui/Sheet";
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
  outdated: boolean;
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
    return (
      <p className="text-meta text-muted-foreground" data-testid="controls-outdated">
        Advisor, prewalk, spending caps and cache warming need the newer Pulse extension. Restart omp on your computer to load it.
      </p>
    );
  }
  if (state.warning) return <SheetError message={state.warning} onRetry={state.refresh} />;
  return null;
}

/** The Advisor switch, shown only once the owner reports it. */
export function AdvisorRow({ state, sessionPath }: { state: ConversationControlsState; sessionPath: string }) {
  const advisor = state.controls?.advisor;
  if (!advisor) return null;
  return (
    <SwitchRow
      id="session-advisor"
      title="Advisor"
      subtitle={advisor.enabled ? advisor.status.split("\n", 1)[0] : undefined}
      checked={advisor.enabled}
      disabled={state.busy}
      onCheckedChange={(enabled) => state.mutate((api) => api.setAdvisor(sessionPath, enabled))}
    />
  );
}

/** A page body that needs the controls: loading, the outdated note, or the page. */
function ControlsPage({ state, children }: { state: ConversationControlsState; children: (controls: ConversationControls) => React.ReactNode }) {
  if (state.controls) {
    return (
      <div className="space-y-4">
        {state.warning ? <SheetError message={state.warning} onRetry={state.refresh} /> : null}
        {children(state.controls)}
      </div>
    );
  }
  if (state.outdated || state.warning) return <ControlsUnavailable state={state} />;
  return <SheetLoading label="Loading conversation controls…" />;
}

function SpendingCaps({ value, busy, onSave }: {
  value: NonNullable<ConversationControls["cost"]>; busy: boolean; onSave: (caps: CostCaps) => void;
}) {
  const [editing, setEditing] = useState<"warn" | "stop" | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const over = value.maxCost !== null && value.spent >= value.maxCost;

  const startWarn = value.warnCost?.toString() ?? "";
  const startStop = value.maxCost?.toString() ?? "";

  const openEditor = (field: "warn" | "stop") => {
    setDraft(field === "warn" ? startWarn : startStop);
    setError(null);
    setEditing(field);
  };

  const commit = (nextValue: string) => {
    if (!editing || busy) return;
    const nextWarn = editing === "warn" ? nextValue : startWarn;
    const nextStop = editing === "stop" ? nextValue : startStop;
    const parsed = parseSpendingCaps(nextWarn, nextStop);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    onSave(parsed.caps);
    setEditing(null);
  };

  const activeCurrent = editing === "warn" ? startWarn : editing === "stop" ? startStop : "";
  const dirty = draft !== activeCurrent;
  const activeLabel = editing === "warn" ? "Warn at (USD)" : "Stop at (USD)";
  const hasOverride = editing === "warn" ? value.warnCost !== null : editing === "stop" ? value.maxCost !== null : false;

  return (
    <>
      <Row
        title="Spent"
        subtitle={over ? "Next model request blocked" : undefined}
        trailing={
          <span className={over ? "text-danger" : undefined}>
            {spendingSummary(value)}
          </span>
        }
      />
      <Row
        testId="session-warn-cost"
        title="Warn at (USD)"
        disabled={busy}
        chevron
        onClick={() => openEditor("warn")}
        trailing={value.warnCost !== null ? usd.format(value.warnCost) : "Default"}
      />
      <Row
        testId="session-max-cost"
        title="Stop at (USD)"
        disabled={busy}
        chevron
        onClick={() => openEditor("stop")}
        trailing={value.maxCost !== null ? usd.format(value.maxCost) : "Default"}
      />
      <BottomSheet
        open={editing !== null}
        onOpenChange={(open) => { if (!open) setEditing(null); }}
        title={activeLabel}
        headerActions={hasOverride ? (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            disabled={busy}
            aria-label={`Reset ${activeLabel}`}
            className="text-muted-foreground hover:text-foreground"
            onClick={() => commit("")}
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
              disabled={busy || !dirty}
              onClick={() => commit(draft)}
            >
              Save
            </Button>
          </SheetFooter>
        )}
      >
        <form
          className="space-y-3"
          onSubmit={(event) => { event.preventDefault(); commit(draft); }}
        >
          <Input
            inputMode="decimal"
            value={draft}
            placeholder="Default"
            disabled={busy}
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

export function SpendingPage({ state, sessionPath }: { state: ConversationControlsState; sessionPath: string }) {
  return (
    <ControlsPage state={state}>
      {({ cost }) => (
        <>
          {cost ? (
            <RowGroup inset="sheet" title="This conversation">
              <SpendingCaps
                key={`${cost.warnCost}:${cost.maxCost}`}
                value={cost}
                busy={state.busy}
                onSave={(caps) => state.mutate((api) => api.setCostCaps(sessionPath, caps))}
              />
            </RowGroup>
          ) : (
            <p className="text-meta text-muted-foreground">This agent doesn’t report spending.</p>
          )}
          <SpendingDefaults />
        </>
      )}
    </ControlsPage>
  );
}

function splitModelKey(selector: string): { provider: string; modelId: string } | null {
  const slash = selector.indexOf("/");
  if (slash <= 0) return null;
  return { provider: selector.slice(0, slash), modelId: selector.slice(slash + 1) };
}

export function PrewalkPage({ state, sessionPath }: { state: ConversationControlsState; sessionPath: string }) {
  const [target, setTarget] = useState("");
  const [picking, setPicking] = useState(false);
  const [requested, setRequested] = useState(false);
  const catalogue = useModelCatalogue(sessionPath, requested);
  const targetParts = target ? splitModelKey(target) : null;

  return (
    <ControlsPage state={state}>
      {({ prewalk }) => (
        <>
          {prewalk !== undefined ? (
            <RowGroup inset="sheet" title="This conversation">
              <SwitchRow
                id="session-prewalk"
                title="Prewalk"
                subtitle={prewalk ? prewalkSummary(prewalk) : undefined}
                checked={prewalk !== null}
                disabled={state.busy}
                onCheckedChange={(enabled) => state.mutate((api) => api.setPrewalk(sessionPath, enabled ? { enabled, target: target || undefined } : { enabled }))}
              />
              {!prewalk ? (
                <Row
                  testId="prewalk-target"
                  title="Target model"
                  trailing={
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      {targetParts ? (
                        <ProviderLogo model={targetParts.modelId} provider={targetParts.provider} className="size-4 shrink-0" />
                      ) : null}
                      <span className="truncate">{targetParts ? shortModel(targetParts.modelId) : "Default"}</span>
                    </span>
                  }
                  chevron
                  disabled={state.busy}
                  onClick={() => { setRequested(true); setPicking(true); }}
                />
              ) : null}
            </RowGroup>
          ) : (
            <p className="text-meta text-muted-foreground">This agent doesn’t report prewalk.</p>
          )}
          <AdvisorPrewalkDefaults />
          {requested ? (
            <ModelPicker
              open={picking}
              onOpenChange={setPicking}
              draft={{
                catalogue,
                value: null,
                onChange: (choice) => setTarget(modelKey(choice.model)),
              }}
            />
          ) : null}
        </>
      )}
    </ControlsPage>
  );
}

export function CacheWarmingPage({ state, sessionPath }: { state: ConversationControlsState; sessionPath: string }) {
  return (
    <ControlsPage state={state}>
      {({ cacheWarming }) => (cacheWarming ? (
        <RowGroup inset="sheet" title="This conversation" footer="Keeps the model’s prompt cache warm, which can add spend.">
          <ChoiceRow
            testId="session-cache-warming"
            optionTestIdPrefix="session-cache-warming"
            title="Cache warming"
            value={cacheWarming}
            options={CACHE_CHOICES}
            disabled={state.busy}
            onChange={(mode) => {
              if (mode === "off" || mode === "streaming" || mode === "idle") state.mutate((api) => api.setCacheWarming(sessionPath, mode));
            }}
          />
        </RowGroup>
      ) : (
        <p className="text-meta text-muted-foreground">This agent doesn’t report cache warming.</p>
      ))}
    </ControlsPage>
  );
}
