import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIcon, AppWindowIcon, BellIcon, ChevronRightIcon, CopyIcon, FlameIcon, FootprintsIcon, HandIcon, HourglassIcon, InboxIcon, ListChecksIcon,
  ListEndIcon, MessagesSquareIcon, Minimize2Icon, PlugIcon, RefreshCwIcon, RotateCwIcon, SendIcon, SettingsIcon, UsersRoundIcon, WalletIcon, ZapIcon,
} from "lucide-react";

import { CompactPanel } from "@/app/chat/CompactSheet";
import {
  AdvisorRow, CacheWarmingPage, ControlsUnavailable, PrewalkPage, SpendingPage,
  cacheWarmingSummary, prewalkSummary, spendingSummary, useConversationControls,
} from "@/app/chat/ConversationControls";
import { Notice } from "@/app/ui/Notice";
import { EmptyState } from "@/app/ui/EmptyState";
import { Row, RowGroup } from "@/app/ui/Row";
import { ChoiceRow } from "@/app/ui/SelectRow";
import { Switch } from "@/components/ui/switch";
import { readPairingToken } from "@/platform/browser-storage";
import { ClipboardAttempt } from "@/platform/clipboard";
import { isPhoneMode } from "@/platform/local-mode";
import { DaemonApi, isOwnershipError, parseCompactionControls } from "@/runtime/rpc-client";
import type { SessionState } from "@/runtime/api-types";
import type { CompactionChoice } from "@/domain/composer-route";
import { parsePassiveSessionModel, parseSessionModel, type SessionModel, type SessionModelSource } from "@/runtime/omp-store";
import { compactionPending, getCompactionOperation, useFreshCompactionState } from "@/runtime/compaction";
import { BottomSheet, SheetBack, SheetLoading } from "@/app/ui/Sheet";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction, type RecoveryAction } from "@/app/ui/error-recovery";
import { formatTokens } from "@/app/ui/ContextMeter";
import { ContextRow } from "@/app/ui/ContextRing";
import { ProviderLogo } from "@/app/ui/ProviderLogo";
import { shortModel } from "@/app/session-format";
import { thinkingButtonLabel } from "@/app/sessions/thinking-levels";
import { ChatIconPicker, ChatIconRow } from "@/app/nav/ChatIconPicker";
import { openSwitcher } from "@/app/nav/panels";
import { showToast } from "@/app/Notices";
import { hasNativeNotificationControls, readNativeChatNotifications, writeNativeChatNotifications } from "@/platform/native-notifications";
import { retryableLazy as lazy } from "@/app/ui/retryable-lazy";

// These entire tool pages are lazy; opening session settings need not load them.
const JobsPanel = lazy(async () => ({ default: (await import("./JobsPanel")).JobsPanel }));
const McpPanel = lazy(async () => ({ default: (await import("./McpPanel")).McpPanel }));
const AgentsPage = lazy(async () => ({ default: (await import("../settings/AgentsPage")).AgentsPage }));
type SettingsPage = "settings" | "icon" | "compact" | "messages" | "spending" | "prewalk" | "cache" | "jobs" | "mcp" | "agents";
const PAGE_TITLES: Record<SettingsPage, string> = {
  settings: "Chat settings", icon: "Chat icon", compact: "Compact", messages: "Messages", spending: "Spending caps",
  prewalk: "Switch model after planning", cache: "Keep replies fast", jobs: "Jobs and services", mcp: "MCP servers", agents: "Agents and roles",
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
  icon: React.ReactNode;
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
function ChoiceField({ testId, icon, label, help, options, value, onChange, disabled, readOnly }: ChoiceFieldProps) {
  const known = options.some((option) => option.value === value);
  const locked = disabled || readOnly || !known;
  return (
    <ChoiceRow
      testId={testId}
      optionTestIdPrefix={testId}
      leading={icon}
      title={label}
      subtitle={known ? help : "Unknown"}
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
    <SwitchRow id="chat-notifications" icon={<BellIcon />} label="Notifications">
      <Switch
        id="chat-notifications"
        data-testid="chat-notifications-switch"
        checked={enabled}
        onCheckedChange={(checked) => {
          setEnabled(checked);
          writeNativeChatNotifications(sessionPath, { enabled: checked }).then(
            (prefs) => setEnabled(prefs.enabled),
            () => { setEnabled(!checked); showToast("Couldn’t change notifications", "error"); },
          );
        }}
      />
    </SwitchRow>
  );
}

function SwitchRow({ id, icon, label, help, children }: { id: string; icon: React.ReactNode; label: string; help?: string; children: React.ReactNode }) {
  return (
    <Row
      leading={icon}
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
  /** The model and thinking picker. Like the four below it opens in this sheet's place: over it, it would stack. */
  onOpenModelPicker?: () => void;
  /** What fills the context, and the way to clear it. */
  onOpenContext: () => void;
  onOpenActivity: () => void;
  /** The computer's omp still runs the Pulse extension from before an update. */
  linkOutdated?: boolean;
  /** A page that a dev server on the computer shows. */
  onOpenPreview: () => void;
  onReload: () => void;
};

export function SessionSettingsSheet({
  open, onOpenChange, sessionPath, project, cwd, initialPage, compactionEvidence, onStateChanged, sessionModelHint, planMode, onSetPlanMode,
  onOpenModelPicker, onOpenContext, onOpenActivity, linkOutdated, onOpenPreview, onReload,
}: Props) {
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
        ? "The local agent didn’t answer. The chat may still be starting."
        : "Your computer didn’t answer. The chat may still be starting.");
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

  // A sheet opened over this one would stack, so this one closes first.
  const instead = (act: () => void) => () => { onOpenChange(false); act(); };
  const leaving = (action: RecoveryAction | undefined): RecoveryAction | undefined =>
    action && { ...action, onClick: instead(action.onClick) };

  const [pathCopy] = useState(() => new ClipboardAttempt());
  useLayoutEffect(() => () => pathCopy.cancel(), [pathCopy, sessionPath]);
  const copyPath = async (path: string) => {
    const copied = await pathCopy.run(path);
    // null: a copy is still under way, or the chat changed under it.
    if (copied !== null) showToast(copied ? "Copied path" : "Couldn’t copy the path.", copied ? "success" : "warn");
  };

  // Advisor, prewalk, spending caps and cache warming: the index shows their
  // state, their pages change it, and one note explains when the computer's
  // extension is too old for any of them.
  const conversation = useConversationControls(open && sessionPath ? sessionPath : null, compactBusy || mutating !== null);

  let body: React.ReactNode;
  const toolPage = page === "jobs" || page === "mcp" || page === "agents";
  const controlsPage = page === "spending" || page === "prewalk" || page === "cache";
  if (page === "icon" && sessionPath) {
    body = <ChatIconPicker path={sessionPath} back={() => setPage("settings")} />;
  } else if (toolPage) {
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
          title="Open on your computer"
          description="Restart omp there to change its settings from here."
          icon={<SettingsIcon />}
          action={leaving(errorRecoveryAction("session_owned_by_terminal"))}
        />
      );
    else if (!data)
      body = (
        <Notice tone="danger" title="Couldn’t load settings" action={sessionPath ? leaving(errorRecoveryAction(error)) ?? { label: "Retry", onClick: () => void load() } : { label: "Choose chat", onClick: openSwitcher }}>
          {error ?? "Open a chat first."}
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
          icon: <SendIcon />,
          label: "Sent while it works",
          options: DELIVERY_OPTIONS,
          value: data.steeringMode,
          onChange: (v) => void mutate("steering", () => api().setSteeringMode(sessionPath!, v as "all" | "one-at-a-time")),
        },
        {
          testId: "setting-follow-up",
          icon: <ListEndIcon />,
          label: "Queued for after",
          options: DELIVERY_OPTIONS,
          value: data.followUpMode,
          onChange: (v) => void mutate("followUp", () => api().setFollowUpMode(sessionPath!, v as "all" | "one-at-a-time")),
        },
        {
          testId: "setting-interrupt",
          icon: <HandIcon />,
          label: "Sending mid-task",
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
        <div className="space-y-6">
          {ownershipInfo ? (
            <Notice tone="warning" action={leaving(errorRecoveryAction(ownershipInfo))}>{ownershipInfo}</Notice>
          ) : null}
          {error ? <Notice tone="danger" action={leaving(errorRecoveryAction(error))} onDismiss={() => setError(null)}>{error}</Notice> : null}
          {compactSnapshot.phase ? (
            <Notice tone={compactSnapshot.phase.kind === "done" ? "success" : compactSnapshot.phase.kind === "failed" ? "danger" : "info"} testId="settings-compact-outcome">
              {compactSnapshot.phase.kind === "done" ? (
                compactSnapshot.phase.reply !== null && typeof compactSnapshot.phase.reply === "object" && "tokensBefore" in compactSnapshot.phase.reply
                  ? `Compacted from ${formatTokens(Number(compactSnapshot.phase.reply.tokensBefore))}`
                  : compactSnapshot.phase.shake ? "Trimmed" : "Compacted"
              ) : compactSnapshot.phase.kind === "refused" ? compactSnapshot.phase.text
                : compactSnapshot.phase.kind === "uncertain" ? "Checking…"
                  : compactSnapshot.phase.kind === "running" ? "Compacting…" : humanizeDaemonError(compactSnapshot.phase.error)}
            </Notice>
          ) : null}

          {page === "compact" && sessionPath ? (
            <div data-testid="settings-compact-panel">
              <CompactPanel controls={parseCompactionControls(data)} disabled={busy} onRun={(choice) => void handleCompact(choice)}
                onSetAuto={(checked) => void mutate("autoCompact", () => api().setAutoCompaction(sessionPath, checked))} />
            </div>
          ) : page === "messages" ? (
            <RowGroup footer={readOnly ? "Set on your computer." : undefined}>
              {messageChoices.map((choice) => (
                <ChoiceField key={choice.testId} {...choice} disabled={busy} readOnly={readOnly} />
              ))}
            </RowGroup>
          ) : <>

            <RowGroup aria-label="Model">
              <Row
                testId="settings-model"
                leading={<ProviderLogo model={sessionModelHint?.model || model.model} provider={sessionModelHint?.provider || model.provider} className="size-[22px]" />}
                title="Model"
                trailing={<span className="truncate">{[shortModel(sessionModelHint?.model || model.model) || "Unknown", thinking ? thinkingButtonLabel(thinking) : ""].filter(Boolean).join(" · ")}</span>}
                chevron={Boolean(onOpenModelPicker)}
                onClick={onOpenModelPicker ? instead(onOpenModelPicker) : undefined}
              />
            </RowGroup>

            <RowGroup aria-label="Context">
              {contextPercent !== null ? (
                // Tapped, it says what the context is full of.
                <button type="button" data-testid="session-context" onClick={instead(onOpenContext)} className="pressable flex w-full items-center pr-4 text-left outline-none focus-visible:bg-foreground/5">
                  <span className="min-w-0 flex-1"><ContextRow percent={contextPercent} used={context?.tokens} total={context?.contextWindow} testId="settings-context" /></span>
                  <ChevronRightIcon aria-hidden className="-mr-1 size-[18px] shrink-0 text-tertiary" strokeWidth={1.75} />
                </button>
              ) : null}
              <Row leading={<Minimize2Icon />} title="Compact" chevron onClick={() => setPage("compact")} disabled={busy} />
            </RowGroup>

            <RowGroup title="This chat">
              {onSetPlanMode ? (
                <SwitchRow id="plan-mode" icon={<ListChecksIcon />} label="Plan mode">
                  <Switch
                    id="plan-mode"
                    data-testid="plan-mode-switch"
                    checked={Boolean(planMode)}
                    onCheckedChange={(checked) => void mutate("plan", async () => { await onSetPlanMode(checked); })}
                    disabled={busy}
                  />
                </SwitchRow>
              ) : null}
              <SwitchRow id="fast-mode" icon={<ZapIcon />} label="Fast mode">
                <Switch
                  id="fast-mode"
                  checked={Boolean(data.fastModeEnabled)}
                  onCheckedChange={(checked) => void mutate("fast", () => api().setFastMode(sessionPath!, checked), { fastMode: checked })}
                  disabled={busy}
                />
              </SwitchRow>
              {/* Only models with a flex or low-priority tier have `/slow`. */}
              {data.slowModeSupported === true ? (
                <SwitchRow id="slow-mode" icon={<HourglassIcon />} label="Slow mode" help={data.slowModeScope === "global" ? "Every chat" : undefined}>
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
                <SwitchRow id="auto-retry" icon={<RotateCwIcon />} label="Auto-retry">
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

            <RowGroup title="More">
              <Row testId="settings-messages" leading={<MessagesSquareIcon />} title="Messages" trailing={messagesSummary || undefined} chevron onClick={() => setPage("messages")} />
              {cost ? <Row testId="settings-spending" leading={<WalletIcon />} title="Spending caps" trailing={spendingSummary(cost)} chevron onClick={() => setPage("spending")} /> : null}
              {prewalk !== undefined ? <Row testId="settings-prewalk" leading={<FootprintsIcon />} title="Switch model after planning" trailing={prewalkSummary(prewalk)} chevron onClick={() => setPage("prewalk")} /> : null}
              {cacheWarming ? <Row testId="settings-cache" leading={<FlameIcon />} title="Keep replies fast" trailing={cacheWarmingSummary(cacheWarming)} chevron onClick={() => setPage("cache")} /> : null}
            </RowGroup>
          </>}
        </div>
      );
    }

  const back = page === "settings" ? undefined : (
    <SheetBack label="Back to chat settings" onClick={() => setPage("settings")} />
  );

  return (
    <BottomSheet open={open} onOpenChange={(next) => {
      if (!next) { view.current.open = false; invalidate(); }
      onOpenChange(next);
    }} title={PAGE_TITLES[page]} description={project ?? undefined} leading={back} testId="session-settings-sheet">
      {body}
      {page === "settings" && sessionPath ? <>
        <RowGroup className="mt-6">
          <ChatIconRow path={sessionPath} open={() => setPage("icon")} />
        </RowGroup>
        <RowGroup title="Tools" className="mt-6">
          <Row leading={<ActivityIcon />} title="Jobs and services" chevron={Boolean(cwd)} onClick={cwd ? () => setPage("jobs") : undefined} disabled={!cwd} />
          <Row leading={<PlugIcon />} title="MCP servers" chevron onClick={() => setPage("mcp")} />
          <Row leading={<UsersRoundIcon />} title="Agents and roles" chevron={Boolean(cwd)} onClick={cwd ? () => setPage("agents") : undefined} disabled={!cwd} />
          <Row testId="session-activity" leading={<InboxIcon />} title="Activity" subtitle={linkOutdated ? "Restart omp to finish updating" : undefined} chevron onClick={instead(onOpenActivity)} />
          <Row testId="session-preview" leading={<AppWindowIcon />} title="Live preview" chevron onClick={instead(onOpenPreview)} />
          <Row testId="session-copy-path" leading={<CopyIcon />} title="Copy path" onClick={() => void copyPath(sessionPath)} />
          <Row testId="session-reload" leading={<RefreshCwIcon />} title="Reload" onClick={instead(onReload)} />
        </RowGroup>
        {data ? <div className="mt-6"><ControlsUnavailable state={conversation} /></div> : null}
      </> : null}
    </BottomSheet>
  );
}
