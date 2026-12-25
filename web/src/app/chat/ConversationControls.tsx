import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BellIcon, CircleDollarSignIcon, FlameIcon, FootprintsIcon, GlassesIcon, OctagonXIcon, RotateCcwIcon, SparklesIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi, type CacheWarmingMode, type ConversationControls, type CostCaps } from "@/runtime/rpc-client";
import { startVisibleInterval } from "@/runtime/visible-interval";
import { shortModel } from "../session-format";
import { ModelPicker, modelKey, useModelCatalogue } from "../sessions/ModelPicker";
import { IconAction } from "../ui/IconAction";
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
  if (warnCost === undefined || maxCost === undefined) return { ok: false, error: "Enter an amount in dollars, or leave it empty for the default." };
  if (warnCost !== null && maxCost !== null && warnCost > maxCost) return { ok: false, error: "Warn at can’t be higher than Stop at." };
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
  return cost.maxCost === null ? spent : `${spent} of ${usd.format(cost.maxCost)}`;
}
export function prewalkSummary(prewalk: ConversationControls["prewalk"]): string {
  return prewalk ? "On" : "Off";
}
export function cacheWarmingSummary(mode: CacheWarmingMode): string {
  return CACHE_CHOICES.find((choice) => choice.value === mode)?.label ?? mode;
}

/** The one place the sheet explains missing controls: quiet, at the end, never a Retry. */
export function ControlsUnavailable({ state }: { state: ConversationControlsState }) {
  if (state.outdated) {
    return (
      <p className="px-4 text-note text-tertiary" data-testid="controls-outdated">
        Restart omp on your computer for spending caps, the advisor, switching models and fast replies.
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
      leading={<GlassesIcon />}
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
      <div className="space-y-6">
        {state.warning ? <SheetError message={state.warning} onRetry={state.refresh} /> : null}
        {children(state.controls)}
      </div>
    );
  }
  if (state.outdated || state.warning) return <ControlsUnavailable state={state} />;
  return <SheetLoading label="Loading chat controls…" />;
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
  const activeLabel = editing === "warn" ? "Warn at" : "Stop at";
  const hasOverride = editing === "warn" ? value.warnCost !== null : editing === "stop" ? value.maxCost !== null : false;

  return (
    <>
      <Row
        leading={<CircleDollarSignIcon />}
        title="Spent"
        subtitle={over ? "The next request is blocked" : undefined}
        trailing={
          <span className={over ? "text-danger" : undefined}>
            {spendingSummary(value)}
          </span>
        }
      />
      <Row
        testId="session-warn-cost"
        leading={<BellIcon />}
        title="Warn at"
        chevron
        disabled={busy}
        onClick={() => openEditor("warn")}
        trailing={value.warnCost !== null ? usd.format(value.warnCost) : "Default"}
      />
      <Row
        testId="session-max-cost"
        leading={<OctagonXIcon />}
        title="Stop at"
        chevron
        disabled={busy}
        onClick={() => openEditor("stop")}
        trailing={value.maxCost !== null ? usd.format(value.maxCost) : "Default"}
      />
      <BottomSheet
        open={editing !== null}
        onOpenChange={(open) => { if (!open) setEditing(null); }}
        title={activeLabel}
        headerActions={hasOverride ? (
          <IconAction Icon={RotateCcwIcon} label={`Reset ${activeLabel}`} className="mr-1.5" disabled={busy} onClick={() => commit("")} />
        ) : undefined}
        footer={(
          <SheetFooter>
            <Button
              type="button"
              variant="primary"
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
            aria-label={activeLabel}
            onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }}
          />
          {error ? <p role="alert" className="px-4 text-note text-danger">{error}</p> : null}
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
            <RowGroup title="This chat">
              <SpendingCaps
                key={`${cost.warnCost}:${cost.maxCost}`}
                value={cost}
                busy={state.busy}
                onSave={(caps) => state.mutate((api) => api.setCostCaps(sessionPath, caps))}
              />
            </RowGroup>
          ) : (
            <p className="px-4 text-note text-tertiary">This agent doesn’t report spending.</p>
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
            <RowGroup title="This chat">
              <SwitchRow
                id="session-prewalk"
                leading={<FootprintsIcon />}
                title="Switch model after planning"
                subtitle={prewalk ? `To ${shortModel(prewalk.target)}` : undefined}
                checked={prewalk !== null}
                disabled={state.busy}
                onCheckedChange={(enabled) => state.mutate((api) => api.setPrewalk(sessionPath, enabled ? { enabled, target: target || undefined } : { enabled }))}
              />
              {!prewalk ? (
                <Row
                  testId="prewalk-target"
                  leading={targetParts
                    ? <ProviderLogo model={targetParts.modelId} provider={targetParts.provider} className="size-[22px]" />
                    : <SparklesIcon />}
                  title="Model to switch to"
                  trailing={<span className="truncate">{targetParts ? shortModel(targetParts.modelId) : "Default"}</span>}
                  chevron
                  disabled={state.busy}
                  onClick={() => { setRequested(true); setPicking(true); }}
                />
              ) : null}
            </RowGroup>
          ) : (
            <p className="px-4 text-note text-tertiary">This agent doesn’t offer this.</p>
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
        <RowGroup title="This chat" footer="Spends a little to keep the next turn fast.">
          <ChoiceRow
            testId="session-cache-warming"
            optionTestIdPrefix="session-cache-warming"
            leading={<FlameIcon />}
            title="Keep replies fast"
            value={cacheWarming}
            options={CACHE_CHOICES}
            disabled={state.busy}
            onChange={(mode) => {
              if (mode === "off" || mode === "streaming" || mode === "idle") state.mutate((api) => api.setCacheWarming(sessionPath, mode));
            }}
          />
        </RowGroup>
      ) : (
        <p className="px-4 text-note text-tertiary">This agent doesn’t offer this.</p>
      ))}
    </ControlsPage>
  );
}
