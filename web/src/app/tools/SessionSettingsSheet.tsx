import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeftIcon, BotIcon, FlameIcon, FootprintsIcon, ListChecksIcon, MessagesSquareIcon, Minimize2Icon, PlugIcon, SettingsIcon, SparklesIcon, WalletIcon } from "lucide-react";

import { CompactPanel } from "@/app/chat/CompactSheet";
import {
  AdvisorRow, CacheWarmingPage, ControlsUnavailable, PrewalkPage, SpendingPage,
  cacheWarmingSummary, prewalkSummary, spendingSummary, useConversationControls,
} from "@/app/chat/ConversationControls";
import { Notice } from "@/app/ui/Notice";
import { EmptyState } from "@/app/ui/EmptyState";
import { Row, RowGroup } from "@/app/ui/Row";
import { ChoiceRow } from "@/app/ui/SelectRow";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { readPairingToken } from "@/platform/browser-storage";
import { isPhoneMode } from "@/platform/local-mode";
import { DaemonApi, isOwnershipError, parseCompactionControls } from "@/runtime/rpc-client";
import type { SessionState } from "@/runtime/api-types";
import type { CompactionChoice } from "@/domain/composer-route";
import { parsePassiveSessionModel, parseSessionModel, type SessionModel, type SessionModelSource } from "@/runtime/omp-store";
import { compactionPending, getCompactionOperation, useFreshCompactionState } from "@/runtime/compaction";
import { BottomSheet, SheetLoading } from "@/app/ui/Sheet";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction, type RecoveryAction } from "@/app/ui/error-recovery";
import { ContextRing } from "@/app/ui/ContextRing";
import { formatTokens } from "@/app/ui/ContextMeter";
import { shortModel } from "@/app/session-format";
import { openSwitcher } from "@/app/nav/panels";
import { showToast } from "@/app/Notices";
import { hasNativeNotificationControls, readNativeChatNotifications, writeNativeChatNotifications } from "@/platform/native-notifications";
import { retryableLazy as lazy } from "@/app/ui/retryable-lazy";

// These entire tool pages are lazy; opening session settings need not load them.
const JobsPanel = lazy(async () => ({ default: (await import("./JobsPanel")).JobsPanel }));
const McpPanel = lazy(async () => ({ default: (await import("./McpPanel")).McpPanel }));
const AgentsPage = lazy(async () => ({ default: (await import("../settings/AgentsPage")).AgentsPage }));
type SettingsPage = "settings" | "compact" | "messages" | "spending" | "prewalk" | "cache" | "jobs" | "mcp" | "agents";
const PAGE_TITLES: Record<SettingsPage, string> = {
  settings: "Session settings", compact: "Compact context", messages: "Messages", spending: "Spending caps",
  prewalk: "Prewalk", cache: "Cache warming", jobs: "Jobs and services", mcp: "MCP servers", agents: "Agents and roles",
};

type Option = { value: string; label: string };
// omp's steering and follow-up queues both drain these two ways.
const DELIVERY_OPTIONS: readonly Option[] = [
  { value: "all", label: "All at once" },
  { value: "one-at-a-time", label: "One by one" },
];
const INTERRUPT_OPTIONS: readonly Option[] = [
  { value: "immediate", label: "Interrupt" },
  { value: "wait", label: "Wait for step" },
];
/** Longest the sheet shows "Loading settings…" before offering Retry. */
const SETTINGS_WAIT_MS = 12_000;

type ChoiceFieldProps = {
  testId: string;
  label: string;
  help?: string;
  options: readonly Option[];
  /** Null or an unknown value: the session did not report it, so no segment is shown selected. */
  value: string | null | undefined;
  onChange: (value: string) => void;
  disabled: boolean;
  /** Set on your computer: the values show, the controls do not move. */
  readOnly: boolean;
};

/** A setting with a few named values: shared ChoiceRow dropdown for a uniform 44px rhythm. */
function ChoiceField({ testId, label, help, options, value, onChange, disabled, readOnly }: ChoiceFieldProps) {
  const known = options.some((option) => option.value === value);
  const locked = disabled || readOnly || !known;
  return (
    <ChoiceRow
      testId={testId}
      optionTestIdPrefix={testId}
      title={label}
      subtitle={known ? help : "Not reported for this session."}
      value={known ? (value ?? "") : ""}
      placeholder="Unavailable"
      options={options}
      disabled={locked}
      onChange={onChange}
    />
  );
}

/**
 * This chat's notifications (Android only). The native dialog this replaced offered
 * per-chat switches when opened from a chat; this is the one place they live now.
 * A chat with no override reads the global value, so the switch is honest either way.
 */
function ChatNotificationsRow({ sessionPath }: { sessionPath: string }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    if (!hasNativeNotificationControls()) return;
    let live = true;
    readNativeChatNotifications(sessionPath).then((prefs) => { if (live) setEnabled(prefs.enabled); }, () => { });
    return () => { live = false; };
  }, [sessionPath]);
  if (enabled === null) return null;
  return (
    <SwitchRow id="chat-notifications" label="Notifications">
      <Switch
        id="chat-notifications"
        data-testid="chat-notifications-switch"
        checked={enabled}
        onCheckedChange={(checked) => {
          setEnabled(checked);
          writeNativeChatNotifications(sessionPath, { enabled: checked }).then(
            (prefs) => setEnabled(prefs.enabled),
            () => { setEnabled(!checked); showToast("Couldn’t change this chat’s notifications.", "error"); },
          );
        }}
      />
    </SwitchRow>
  );
}

function SwitchRow({ id, label, help, children }: { id: string; label: string; help?: string; children: React.ReactNode }) {
  return (
    <Row
      title={<label htmlFor={id}>{label}</label>}
      subtitle={help}
      trailing={children}
    />
  );
}

type SettingsData = SessionState & {
  autoRetryEnabled?: boolean;
  autoCompactionEnabled?: boolean;
};

type Props = {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  sessionPath: string | null;
  /** Project (cwd basename) these settings belong to; the sheet subtitle (sheets-1). */
  project?: string | null;
  cwd?: string;
  initialPage?: "spending";
  compactionEvidence?: () => { keys: ReadonlySet<string>; clockShift: number };
  onStateChanged?: (state: Partial<SessionModel>, source?: SessionModelSource) => void;
  /** The chat's held model: what the Model row shows, and what a read may not undo (a configured Auto). */
  sessionModelHint?: SessionModel | null;
  /** Plan mode as the chat shows it; the switch mirrors it. */
  planMode?: boolean;
  /**
   * Turn plan mode on or off for this sheet's session and show the reply in
   * the chat. Throws the daemon's error, so `mutate` renders ownership and
   * refusals like every other row.
   */
  onSetPlanMode?: (enabled: boolean) => Promise<unknown>;
  /** Opens the model and thinking picker (closes this sheet first). */
  onOpenModelPicker?: () => void;
};

export function SessionSettingsSheet({ open, onOpenChange, sessionPath, project, cwd, initialPage, compactionEvidence, onStateChanged, sessionModelHint, planMode, onSetPlanMode, onOpenModelPicker }: Props) {
  const [data, setData] = useState<SettingsData | null>(null);
  const [loading, setLoading] = useState(Boolean(open && sessionPath));
  const [error, setError] = useState<string | null>(null);
  const [isOwned, setIsOwned] = useState(false);
  const [ownershipInfo, setOwnershipInfo] = useState<string | null>(null);
  const [mutating, setMutating] = useState<string | null>(null);
  const [page, setPage] = useState<SettingsPage>(initialPage ?? "settings");
  const token = readPairingToken() ?? "";
  const compactOperation = useMemo(() => getCompactionOperation(token, sessionPath ?? ""), [token, sessionPath]);
  const subscribeCompact = useCallback((listener: () => void) => open ? compactOperation.subscribe(listener) : () => { }, [open, compactOperation]);
  const compactSnapshot = useSyncExternalStore(subscribeCompact, compactOperation.getSnapshot);
  const compactBusy = compactionPending(compactSnapshot.phase);
  const generation = useRef(0);
  const pending = useRef(false);
  const visit = useMemo(() => ({ open, sessionPath, token }), [open, sessionPath, token]);
  const view = useRef(visit);
  view.current = visit;
  const mounted = useRef(false);
  const stateChanged = useRef(onStateChanged);
  stateChanged.current = onStateChanged;
  const modelHint = useRef(sessionModelHint);
  modelHint.current = sessionModelHint;
  // INVARIANT: a get_state answer reaches the store only through the passive
  // rules. A native answer carries just the effective effort, so publishing
  // `parseSessionModel(state)` turned a configured Auto into whatever effort
  // the last turn resolved to (opening this sheet, or flipping any switch in it,
  // moved the chip off Auto).
  const publishState = useCallback((state: SessionState) => {
    stateChanged.current?.(parsePassiveSessionModel(state, modelHint.current), state.source === "file" ? "file" : "live");
  }, []);
  const invalidate = useCallback(() => {
    generation.current++;
    pending.current = false;
    setMutating(null);
  }, []);
  useLayoutEffect(() => {
    mounted.current = true;
    invalidate();
    // Leave the last frame in place while the sheet slides out. Clearing it
    // on close swapped live rows for an error/retry state during the exit.
    // A new visit still resets synchronously before its first paint.
    if (!open) return () => { mounted.current = false; };
    setData(null);
    setError(null);
    setIsOwned(false);
    setOwnershipInfo(null);
    setPage(initialPage ?? "settings");
    setLoading(Boolean(open && sessionPath));
    return () => { mounted.current = false; invalidate(); };
  }, [open, sessionPath, token, initialPage, invalidate]);
  const ownsView = useCallback(() => mounted.current && view.current === visit && visit.open &&
    Boolean(visit.sessionPath) && (readPairingToken() ?? "") === visit.token, [visit]);
  const beginMutation = useCallback(() => {
    if (!ownsView() || pending.current || compactionPending(compactOperation.getSnapshot().phase)) return null;
    const attempt = ++generation.current;
    pending.current = true;
    const current = () => generation.current === attempt && ownsView();
    return {
      current, finish: () => {
        if (!current()) return;
        pending.current = false;
        setMutating(null);
      }
    };
  }, [ownsView, compactOperation]);

  const observed = useFreshCompactionState(compactOperation, compactSnapshot, open);
  useEffect(() => {
    if (!ownsView() || !observed) return;
    setData(observed as SettingsData);
    publishState(observed);
  }, [observed, ownsView, publishState]);

  const load = useCallback(async () => {
    if (!ownsView() || !sessionPath || pending.current) return;
    const attempt = ++generation.current;
    const current = () => generation.current === attempt && ownsView();
    setLoading(true);
    setError(null);
    setIsOwned(false);
    setOwnershipInfo(null);
    // A session whose agent is still starting (or stuck starting) can hold
    // `get_state` open; the sheet must never spin indefinitely. Past the
    // bound this read is abandoned (a late answer is ignored) and Retry
    // starts a fresh one.
    const bound = window.setTimeout(() => {
      if (!current()) return;
      generation.current++;
      setLoading(false);
      setError(isPhoneMode()
        ? "The local agent didn’t answer. The session may still be starting."
        : "Your computer didn’t answer. The session may still be starting.");
    }, SETTINGS_WAIT_MS);
    try {
      const state = await new DaemonApi(readPairingToken() ?? "").getState(sessionPath);
      if (!current()) return;
      setData(state as SettingsData);
      compactOperation.observe(state);
      publishState(state);
    } catch (e) {
      if (!current()) return;
      if (isOwnershipError(e)) {
        setIsOwned(true);
        setData(null);
      } else {
        setError(humanizeDaemonError(e));
      }
    } finally {
      window.clearTimeout(bound);
      if (current()) setLoading(false);
    }
  }, [ownsView, sessionPath, compactOperation, publishState]);

  useEffect(() => {
    void load();
  }, [load]);

  const mutate = useCallback(
    async (key: string, fn: () => Promise<void>, patch?: Partial<SessionModel>) => {
      if (!sessionPath) return;
      const attempt = beginMutation();
      if (!attempt) return;
      setMutating(key);
      setOwnershipInfo(null);
      setError(null);
      try {
        await fn();
        if (!attempt.current()) return;
        if (patch) stateChanged.current?.(patch);
        // refresh state after mutation
        const token = readPairingToken() ?? "";
        const api = new DaemonApi(token);
        const state = await api.getState(sessionPath);
        if (!attempt.current()) return;
        setData(state as SettingsData);
        publishState(state);
      } catch (e) {
        if (!attempt.current()) return;
        if (isOwnershipError(e)) {
          setOwnershipInfo(humanizeDaemonError(e));
        } else {
          setError(humanizeDaemonError(e));
        }
      } finally {
        attempt.finish();
      }
    },
    [sessionPath, beginMutation, publishState],
  );

  const handleCompact = useCallback(async (choice: CompactionChoice) => {
    if (!sessionPath || !ownsView()) return;
    const attempt = beginMutation();
    if (!attempt) return;
    setOwnershipInfo(null);
    setError(null);
    try {
      const outcome = await compactOperation.run(
        parseSessionModel(data).ctxPercent ?? null, choice, data ?? undefined, compactionEvidence?.(),
      );
      if (attempt.current() && outcome.kind === "failed") setError(humanizeDaemonError(outcome.error));
    } finally {
      attempt.finish();
    }
  }, [sessionPath, ownsView, beginMutation, compactOperation, data, compactionEvidence]);

  // Recovery actions navigate away (a settings page, the sharing sheet), so this
  // sheet closes first: a sheet opened over it would stack.
  const leaving = (action: RecoveryAction | undefined): RecoveryAction | undefined =>
    action && { ...action, onClick: () => { onOpenChange(false); action.onClick(); } };

  // Advisor, prewalk, spending caps and cache warming: the index shows their
  // state, their pages change it, and one note explains when the computer's
  // extension is too old for any of them.
  const conversation = useConversationControls(open && sessionPath ? sessionPath : null, compactBusy || mutating !== null);

  let body: React.ReactNode;
  const toolPage = page === "jobs" || page === "mcp" || page === "agents";
  const controlsPage = page === "spending" || page === "prewalk" || page === "cache";
  if (toolPage) {
    body = open && sessionPath ? <Suspense fallback={<SheetLoading />}>
      {page === "jobs" && cwd ? <JobsPanel cwd={cwd} sessionPath={sessionPath} /> : null}
      {page === "mcp" ? <McpPanel sessionPath={sessionPath} /> : null}
      {page === "agents" ? <AgentsPage cwd={cwd} /> : null}
    </Suspense> : null;
  } else if (controlsPage && open && sessionPath) {
    // These read the live writer directly, so they need not wait for get_state
    // (a spending stop opens straight onto the spending page).
    body = page === "spending" ? <SpendingPage state={conversation} sessionPath={sessionPath} />
      : page === "prewalk" ? <PrewalkPage state={conversation} sessionPath={sessionPath} />
        : <CacheWarmingPage state={conversation} sessionPath={sessionPath} />;
  } else
    if (loading) body = <SheetLoading label="Loading settings…" />;
    else if (isOwned && !data)
      body = (
        <EmptyState
          title="Settings are on your computer"
          description="This session is open on your computer without a Pulse link. Restart omp in that terminal to change its settings from here."
          icon={<SettingsIcon />}
          action={leaving(errorRecoveryAction("session_owned_by_terminal"))}
        />
      );
    else if (!data)
      body = (
        <Notice tone="danger" title="Couldn’t load settings." action={sessionPath ? leaving(errorRecoveryAction(error)) ?? { label: "Retry", onClick: () => void load() } : { label: "Choose session", onClick: openSwitcher }}>
          {error ?? "Open a session first."}
        </Notice>
      );
    else {
      const busy = mutating !== null || compactBusy;
      const api = () => new DaemonApi(readPairingToken() ?? "");
      const readOnly = data.settingsReadOnly === true;
      const model = parseSessionModel(data);
      // The row reads what the chat holds (the owner's events and confirmed
      // changes), not this sheet's own copy of the last answer: that copy carries
      // only the effective effort, so a configured Auto showed as "Thinking high"
      // here while the composer chip said Auto.
      const thinking = sessionModelHint?.thinkingLevel || sessionModelHint?.effectiveThinkingLevel || model.thinkingLevel || model.effectiveThinkingLevel;
      const context = data.contextUsage;
      const contextPercent = typeof context?.percent === "number" && Number.isFinite(context.percent) ? context.percent : null;
      // The values are omp's own (set_steering_mode, set_follow_up_mode, set_interrupt_mode); only the words are ours.
      const messageChoices: readonly Omit<ChoiceFieldProps, "disabled" | "readOnly">[] = [
        {
          testId: "setting-steering",
          label: "Messages sent while it works",
          help: "When you send several before it picks them up.",
          options: DELIVERY_OPTIONS,
          value: data.steeringMode,
          onChange: (v) => void mutate("steering", () => api().setSteeringMode(sessionPath!, v as "all" | "one-at-a-time")),
        },
        {
          testId: "setting-follow-up",
          label: "Messages queued for after it finishes",
          options: DELIVERY_OPTIONS,
          value: data.followUpMode,
          onChange: (v) => void mutate("followUp", () => api().setFollowUpMode(sessionPath!, v as "all" | "one-at-a-time")),
        },
        {
          testId: "setting-interrupt",
          label: "When you send a message mid-task",
          help: "Interrupt asks running tools to step aside. Wait lets the current step finish.",
          options: INTERRUPT_OPTIONS,
          value: data.interruptMode,
          onChange: (v) => void mutate("interrupt", () => api().setInterruptMode(sessionPath!, v as "immediate" | "wait")),
        },
      ];
      const messagesSummary = [
        DELIVERY_OPTIONS.find((option) => option.value === data.steeringMode)?.label,
        INTERRUPT_OPTIONS.find((option) => option.value === data.interruptMode)?.label,
      ].filter(Boolean).join(" · ");
      const { cost, prewalk, cacheWarming } = conversation.controls ?? {};
      body = (
        <div className="space-y-4">
          {ownershipInfo ? (
            <Notice tone="warning" action={leaving(errorRecoveryAction(ownershipInfo))}>{ownershipInfo}</Notice>
          ) : null}
          {error ? <Notice tone="danger" action={leaving(errorRecoveryAction(error))} onDismiss={() => setError(null)}>{error}</Notice> : null}
          {compactSnapshot.phase ? (
            <Notice tone={compactSnapshot.phase.kind === "done" ? "success" : compactSnapshot.phase.kind === "failed" ? "danger" : "info"} testId="settings-compact-outcome">
              {compactSnapshot.phase.kind === "done" ? (
                compactSnapshot.phase.reply !== null && typeof compactSnapshot.phase.reply === "object" && "tokensBefore" in compactSnapshot.phase.reply
                  ? `Compacted. ${String(compactSnapshot.phase.reply.tokensBefore)} tokens before.`
                  : compactSnapshot.phase.shake ? "Context trimmed." : "Compacted."
              ) : compactSnapshot.phase.kind === "refused" ? compactSnapshot.phase.text
                : compactSnapshot.phase.kind === "uncertain" ? "Checking whether compaction finished…"
                  : compactSnapshot.phase.kind === "running" ? "Compacting context…" : humanizeDaemonError(compactSnapshot.phase.error)}
            </Notice>
          ) : null}

          {page === "compact" && sessionPath ? (
            <div data-testid="settings-compact-panel">
              <CompactPanel controls={parseCompactionControls(data)} disabled={busy} onRun={(choice) => void handleCompact(choice)}
                onSetAuto={(checked) => void mutate("autoCompact", () => api().setAutoCompaction(sessionPath, checked))} />
            </div>
          ) : page === "messages" ? (
            <RowGroup inset="sheet" footer={readOnly ? "These are set on your computer." : undefined}>
              {messageChoices.map((choice) => (
                <ChoiceField key={choice.testId} {...choice} disabled={busy} readOnly={readOnly} />
              ))}
            </RowGroup>
          ) : <>

            <RowGroup inset="sheet" title="Model & thinking">
              <Row
                testId="settings-model"
                leading={<SparklesIcon />}
                title={shortModel(sessionModelHint?.model || model.model) || "Model not reported"}
                subtitle={[sessionModelHint?.provider || model.provider, thinking ? `Thinking ${thinking}` : ""].filter(Boolean).join(" · ") || undefined}
                chevron={Boolean(onOpenModelPicker)}
                onClick={onOpenModelPicker ? () => { onOpenChange(false); onOpenModelPicker(); } : undefined}
              />
            </RowGroup>

            <RowGroup inset="sheet" title="Context">
              {contextPercent !== null ? (
                <div className="flex items-center gap-4 px-4 py-3" data-testid="settings-context">
                  <ContextRing percent={contextPercent} />
                  <span className="flex min-w-0 flex-col">
                    <span className="text-ui font-medium text-foreground">
                      {contextPercent >= 90 ? "Nearly full" : contextPercent >= 70 ? "Filling up" : "Plenty of room"}
                    </span>
                    <span className="text-meta tabular-nums text-muted-foreground">
                      {context?.tokens !== undefined && context.contextWindow
                        ? `${formatTokens(context.tokens)} of ${formatTokens(context.contextWindow)} tokens`
                        : "Of the model’s context window"}
                    </span>
                  </span>
                </div>
              ) : (
                <p className="px-4 py-3 text-meta text-muted-foreground" data-testid="settings-context">Context use isn’t reported yet.</p>
              )}
              <Row leading={<Minimize2Icon />} title="Compact now" onClick={() => setPage("compact")} disabled={busy} chevron />
            </RowGroup>

            <RowGroup inset="sheet" title="This conversation">
              {onSetPlanMode ? (
                <SwitchRow id="plan-mode" label="Plan mode">
                  <Switch
                    id="plan-mode"
                    data-testid="plan-mode-switch"
                    checked={Boolean(planMode)}
                    onCheckedChange={(checked) => void mutate("plan", async () => { await onSetPlanMode(checked); })}
                    disabled={busy}
                  />
                </SwitchRow>
              ) : null}
              <SwitchRow id="fast-mode" label="Fast mode">
                <Switch
                  id="fast-mode"
                  checked={Boolean(data.fastModeEnabled)}
                  onCheckedChange={(checked) => void mutate("fast", () => api().setFastMode(sessionPath!, checked), { fastMode: checked })}
                  disabled={busy}
                />
              </SwitchRow>
              {/* Only models with a flex or low-priority tier have `/slow`. */}
              {data.slowModeSupported === true ? (
                <SwitchRow id="slow-mode" label="Slow mode" help={data.slowModeScope === "global" ? "Applies to all chats" : undefined}>
                  <Switch
                    id="slow-mode"
                    checked={data.slowModeEnabled === true}
                    onCheckedChange={(checked) => void mutate("slow", async () => { await api().rpc(sessionPath!, "set_slow_mode", { enabled: checked }); })}
                    disabled={busy}
                  />
                </SwitchRow>
              ) : null}
              {/* A session that does not report auto-retry cannot show its state
              truthfully, so the switch is left out rather than shown greyed. */}
              {typeof data.autoRetryEnabled === "boolean" ? (
                <SwitchRow id="auto-retry" label="Auto-retry">
                  <Switch
                    id="auto-retry"
                    checked={data.autoRetryEnabled}
                    onCheckedChange={(checked) => void mutate("autoRetry", () => api().setAutoRetry(sessionPath!, checked))}
                    disabled={busy}
                  />
                </SwitchRow>
              ) : null}
              {sessionPath ? <AdvisorRow state={conversation} sessionPath={sessionPath} /> : null}
              {sessionPath ? <ChatNotificationsRow sessionPath={sessionPath} /> : null}
            </RowGroup>

            <RowGroup inset="sheet" title="More">
              <Row testId="settings-messages" leading={<MessagesSquareIcon />} title="Messages" subtitle={messagesSummary || undefined} onClick={() => setPage("messages")} chevron />
              {cost ? <Row testId="settings-spending" leading={<WalletIcon />} title="Spending caps" subtitle={spendingSummary(cost)} onClick={() => setPage("spending")} chevron /> : null}
              {prewalk !== undefined ? <Row testId="settings-prewalk" leading={<FootprintsIcon />} title="Prewalk" subtitle={prewalkSummary(prewalk)} onClick={() => setPage("prewalk")} chevron /> : null}
              {cacheWarming ? <Row testId="settings-cache" leading={<FlameIcon />} title="Cache warming" subtitle={cacheWarmingSummary(cacheWarming)} onClick={() => setPage("cache")} chevron /> : null}
            </RowGroup>
          </>}
        </div>
      );
    }

  const back = page === "settings" ? undefined :
    <Button type="button" variant="ghost" size="icon" aria-label="Back to session settings" onClick={() => setPage("settings")}><ArrowLeftIcon /></Button>;

  return (
    <BottomSheet open={open} onOpenChange={(next) => {
      if (!next) { view.current.open = false; invalidate(); }
      onOpenChange(next);
    }} title={PAGE_TITLES[page]} description={project ?? undefined} leading={back} testId="session-settings-sheet">
      {body}
      {page === "settings" && sessionPath ? <>
        <RowGroup inset="sheet" title="Tools" className="mt-4">
          <Row leading={<ListChecksIcon />} title="Jobs and services" onClick={cwd ? () => setPage("jobs") : undefined} disabled={!cwd} chevron={Boolean(cwd)} />
          <Row leading={<PlugIcon />} title="MCP servers" onClick={() => setPage("mcp")} chevron />
          <Row leading={<BotIcon />} title="Agents and roles" subtitle={cwd ? undefined : "Project folder not reported"} onClick={cwd ? () => setPage("agents") : undefined} disabled={!cwd} chevron={Boolean(cwd)} />
        </RowGroup>
        {data ? <div className="mt-4"><ControlsUnavailable state={conversation} /></div> : null}
      </> : null}
    </BottomSheet>
  );
}
