import { ArrowUpDownIcon, BoxIcon, CheckIcon, ChevronDownIcon, EyeIcon, PlusIcon, RotateCwIcon, SearchIcon, SparklesIcon, ZapIcon } from "lucide-react";
import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { contextFill, formatTokens } from "../ui/ContextMeter";
import { ContextRing } from "../ui/ContextRing";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { BottomSheet, SheetSearch } from "../ui/Sheet";
import { Notice } from "../ui/Notice";
import { Row, RowGroup, RowSkeleton, RowTile } from "../ui/Row";
import { daemonErrorCause, humanizeDaemonError } from "../ui/OwnedBySession";
import { errorRecoveryAction } from "../ui/error-recovery";
import { openSettingsPage } from "../nav/panels";
import { shortModel } from "../session-format";
import { ProviderLogo } from "../ui/ProviderLogo";
import { EffortGaugeSlider } from "../composer/EffortGaugeSlider";
import { haptic } from "../../platform/haptic";
import { readPairingToken } from "../../platform/browser-storage";
import { DaemonApi, isOwnershipError, reportedThinkingLevels, type ModelPickerRow, type NativeModelPicker } from "../../runtime/rpc-client";
import { parsePassiveSessionModel, rememberContextWindows, type SessionModel, type SessionModelSource } from "../../runtime/omp-store";
import { listModels } from "../../runtime/omp-admin";
import { settleSessionChange } from "../../runtime/session-model-change";
import type { ModelInfo, SessionState } from "../../runtime/api-types";
import { compareByRelease } from "./model-order";
import {
  availableModelSorts,
  compareModels,
  formatModelPrice,
  highlightMatch,
  MODEL_SORT_LABELS,
  modelSupportsVision,
  type ModelSort,
} from "./model-meta";
import { levelAfterModelSwitch, provenModelSwitch, provenThinkingLevel, thinkingButtonLabel, thinkingChoices } from "./thinking-levels";
import { ScreenActivityContext } from "../nav/screen-activity";

const RECENT_KEY = "omp-recent-models";
// How long the catalogue may load before the sheet admits it is stuck. The
// request itself is untouched; this only stops the loading rows from
// standing in forever with no way out.
const LOAD_PATIENCE_MS = 6_000;

export function modelKey(model: ModelInfo): string { return `${model.provider}/${model.id}`; }
function normalize(id: string): string {
  return id.split("/").at(-1)!.toLowerCase().replace(/[-_]?20\d{6}$/, "").replace(/[-_](latest|preview|stable)$/, "").replace(/[^a-z0-9]/g, "");
}
function isCurrent(model: ModelInfo, current: SessionModel): boolean {
  if (!current.model) return false;
  const slash = current.model.indexOf("/");
  const provider = current.provider || (slash > 0 ? current.model.slice(0, slash) : "");
  return (!provider || provider === model.provider) && (normalize(model.id) === normalize(current.model) || (!!model.name && normalize(model.name) === normalize(current.model)));
}
function modelLabelKey(model: ModelInfo): string { return `${model.provider}\u0000${shortModel(model.name || model.id)}`; }
function recentKeys(): string[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : [];
  } catch { return []; }
}
/** Local most-recently-used fallback for when the computer reports no model history. */
export function rememberRecentModel(key: string): void {
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([key, ...recentKeys().filter((value) => value !== key)].slice(0, 5))); } catch { /* Storage may be unavailable in a private WebView. */ }
}

/** "200K", "1M": context windows are always round thousands or millions. */
export function formatContextWindow(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;
  return `${Math.max(1, Math.round(tokens / 1000))}K`;
}

export type ModelChoice = { model: ModelInfo; thinkingLevel: string };

export type ModelCatalogue = {
  models: ModelInfo[];
  /** `provider/id` keys, most recently used first. */
  recent: string[];
  loading: boolean;
  /** Still loading after LOAD_PATIENCE_MS: the sheet stops pretending it is about to answer. */
  stalled: boolean;
  error: unknown;
  /** Ask again after a failed or stalled load. */
  retry: () => void;
};

const EMPTY_CATALOGUE: Omit<ModelCatalogue, "retry"> = { models: [], recent: [], loading: false, stalled: false, error: null };

/**
 * Read the catalogue from a session's cwd, or from a settings scope when
 * `settings` is supplied. Settings must not depend on having any saved chats
 * or borrow another project's model configuration.
 */
export function useModelCatalogue(sessionPath: string | null, enabled: boolean, settings?: { cwd?: string }): ModelCatalogue {
  const active = useContext(ScreenActivityContext);
  const scoped = settings !== undefined;
  const cwd = settings?.cwd;
  const [catalogue, setCatalogue] = useState<Omit<ModelCatalogue, "retry">>(EMPTY_CATALOGUE);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    if (!enabled || !active) return;
    const request = new AbortController();
    const api = new DaemonApi(readPairingToken());
    const modelsRequest = scoped
      ? listModels(api, { cwd, signal: request.signal }).then((data) => data.models)
      : sessionPath ? api.getAvailableModels(sessionPath) : null;
    if (!modelsRequest) { setCatalogue(EMPTY_CATALOGUE); return; }
    setCatalogue({ ...EMPTY_CATALOGUE, loading: true });
    void Promise.all([
      modelsRequest.then(
        (models) => {
          // The catalogue knows every model's window: remember them all so the
          // header can show how full ANY conversation is.
          rememberContextWindows(models);
          return { models, error: null };
        },
        (error: unknown) => ({ models: [], error }),
      ),
      api.getRecentModels().catch(() => [] as string[]),
    ]).then(([result, recent]) => {
      if (!request.signal.aborted) setCatalogue({ models: result.models, error: result.error, recent: recent.length ? recent : recentKeys(), loading: false, stalled: false });
    });
    return () => { request.abort(); };
    // Returning from connection/provider setup is a new read, not a new draft.
    // Ordinary renders and opening the already-enabled draft picker stay deduped.
  }, [active, enabled, sessionPath, scoped, cwd, attempt]);
  useEffect(() => {
    if (!active || !catalogue.loading) return;
    const timer = window.setTimeout(() => setCatalogue((previous) => (previous.loading ? { ...previous, stalled: true } : previous)), LOAD_PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, [active, catalogue.loading, attempt]);
  return useMemo(() => ({ ...catalogue, retry }), [catalogue, retry]);
}

type Group = { key: string; title: string; models: ModelInfo[]; byProvider: boolean };

// Brand casing for the providers omp ships; anything else is title-cased
// from its id ("my-proxy" → "My Proxy").
const PROVIDER_LABEL: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex",
  google: "Google",
  "google-vertex": "Google Vertex",
  "github-copilot": "GitHub Copilot",
  "google-gemini-cli": "Gemini",
  "google-antigravity": "Antigravity",
  "amazon-bedrock": "Amazon Bedrock",
  "azure-openai": "Azure OpenAI",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
  xai: "xAI",
  groq: "Groq",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  cerebras: "Cerebras",
  zai: "Z.ai",
  ollama: "Ollama",
};

// Brand words inside ids omp may add later ("chatgpt-web", "opencode-zen").
const BRAND_WORD: Record<string, string> = { chatgpt: "ChatGPT", opencode: "OpenCode", openai: "OpenAI", github: "GitHub", xai: "xAI" };

export function providerLabel(provider: string): string {
  return PROVIDER_LABEL[provider] ?? provider.split(/[-_\s]+/).filter(Boolean).map((word) => BRAND_WORD[word.toLowerCase()] ?? word[0].toUpperCase() + word.slice(1)).join(" ");
}

const SORT_GROUP_TITLES: Record<Exclude<ModelSort, "default">, string> = {
  smartest: "By intelligence",
  fastest: "By speed",
  cheapest: "By price",
  context: "By context",
};

/**
 * Current first, then omp's own most-recently-used order (the list the
 * terminal selector opens on), then every provider alphabetically with its
 * models newest release first. When a metric sort is chosen, non-current models
 * flatten into one ranked group so providers can be compared side by side.
 */
function groupModels(
  models: readonly ModelInfo[],
  recent: readonly string[],
  selected: ModelInfo | undefined,
  query: string,
  providerFilter: string | null = null,
  sort: ModelSort = "default",
): Group[] {
  const search = query.trim().toLowerCase();
  // The provider's display name too: people type "GitHub Copilot", not "github-copilot".
  const visible = models.filter((model) => {
    if (providerFilter && model.provider !== providerFilter) return false;
    if (!search) return true;
    return `${shortModel(model.name || model.id)} ${model.id} ${model.provider} ${providerLabel(model.provider)}`.toLowerCase().includes(search);
  });
  const groups: Group[] = [];
  if (selected && visible.includes(selected)) groups.push({ key: "current", title: "Current", models: [selected], byProvider: false });
  if (sort !== "default") {
    const rest = visible.filter((model) => model !== selected).sort((a, b) => compareModels(a, b, sort));
    if (rest.length) {
      groups.push({
        key: `sorted:${sort}`,
        title: providerFilter ? `${providerLabel(providerFilter)} · ${SORT_GROUP_TITLES[sort]}` : SORT_GROUP_TITLES[sort],
        models: rest,
        byProvider: providerFilter !== null,
      });
    }
    return groups;
  }
  const recentModels = recent
    .map((key) => visible.find((model) => model !== selected && modelKey(model) === key))
    .filter((model): model is ModelInfo => !!model);
  if (recentModels.length) groups.push({ key: "recent", title: "Recent", models: recentModels, byProvider: false });
  const byProvider = new Map<string, ModelInfo[]>();
  for (const model of visible) {
    if (model === selected || recentModels.includes(model)) continue;
    const list = byProvider.get(model.provider) ?? [];
    list.push(model);
    byProvider.set(model.provider, list);
  }
  for (const provider of [...byProvider.keys()].sort((a, b) => providerLabel(a).localeCompare(providerLabel(b)))) {
    groups.push({ key: `provider:${provider}`, title: providerLabel(provider), models: byProvider.get(provider)!.sort(compareByRelease), byProvider: true });
  }
  return groups;
}

// Group titles stay pinned while their rows scroll under them.
const STICKY_TITLE = "[&>h2]:sticky [&>h2]:top-0 [&>h2]:z-raised [&>h2]:bg-surface-1 [&>h2]:pt-2";

const FILTER_CHIP = "press-bounce inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-meta font-medium outline-none transition-[background-color,color,transform] duration-[var(--dur-fast)] active:scale-[0.95] focus-visible:ring-2 focus-visible:ring-ring";

function HighlightedText({ text, query }: { text: string; query: string }) {
  const segments = highlightMatch(text, query);
  if (segments.length === 1 && !segments[0]!.hit) return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) => (
        segment.hit
          ? <mark key={index} className="rounded-[3px] bg-primary-tint px-0.5 text-foreground">{segment.text}</mark>
          : <Fragment key={index}>{segment.text}</Fragment>
      ))}
    </>
  );
}

function ModelSheet({
  open,
  onOpenChange,
  models,
  recent,
  native,
  search,
  loading,
  stalled,
  onRetry,
  selected,
  thinkingLevel,
  reportedLevels,
  effectiveThinkingLevel,
  disabled,
  notice,
  empty,
  onSelectModel,
  onSelectLevel,
  usage,
  trailingFooter,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  models: readonly ModelInfo[];
  recent: readonly string[];
  native?: NativeModelPicker;
  search?: { query: string; setQuery: (query: string) => void };
  loading: boolean;
  /** Loading has outlasted LOAD_PATIENCE_MS. */
  stalled: boolean;
  /** Ask for the catalogue again (a stalled or failed load). */
  onRetry: () => void;
  selected: ModelInfo | undefined;
  thinkingLevel: string | undefined;
  reportedLevels?: readonly string[];
  effectiveThinkingLevel?: string;
  disabled: boolean;
  notice?: ReactNode;
  /** Shown instead of the list when there is no catalogue at all. */
  empty: ReactNode;
  onSelectModel: (model: ModelInfo, row?: ModelPickerRow) => void;
  onSelectLevel: (level: string) => void;
  /** The open session's context fill; absent for an unsaved choice. */
  usage?: { percent: number; windowTokens?: number };
  trailingFooter?: ReactNode;
}) {
  const [draftQuery, setDraftQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [sort, setSort] = useState<ModelSort>("default");
  useEffect(() => {
    if (open) {
      setDraftQuery("");
      setProviderFilter(null);
      setSort("default");
    }
  }, [open]);
  const query = search?.query ?? draftQuery;
  const setQuery = search?.setQuery ?? setDraftQuery;
  const quickRoles = native !== undefined && query.trimStart().startsWith("@");
  // Hold the open height while a search or filter narrows the list: a sheet
  // that shrinks under each keystroke moves the field the reader is typing in.
  const listRef = useRef<HTMLDivElement>(null);
  const [heldHeight, setHeldHeight] = useState<number | null>(null);
  const searching = query.trim() !== "";
  const filtering = searching || providerFilter !== null;
  useLayoutEffect(() => {
    if (!filtering) setHeldHeight(null);
    else if (heldHeight === null && listRef.current) setHeldHeight(listRef.current.offsetHeight);
  }, [filtering, heldHeight]);

  const providers = useMemo(() => {
    const counts = new Map<string, number>();
    for (const model of models) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
    return [...counts.entries()]
      .sort(([a], [b]) => providerLabel(a).localeCompare(providerLabel(b)))
      .map(([id, count]) => ({ id, label: providerLabel(id), count }));
  }, [models]);
  const activeProviderFilter = providerFilter && providers.some((p) => p.id === providerFilter) ? providerFilter : null;
  const sorts = useMemo(() => availableModelSorts(models), [models]);
  const activeSort = sorts.includes(sort) ? sort : "default";

  const nativeRows = useMemo(() => native && !quickRoles ? new Map(native.rows.map((row) => [row.model, row])) : undefined, [native, quickRoles]);
  const groups = useMemo(() => {
    if (!native) return groupModels(models, recent, selected, query, activeProviderFilter, activeSort);
    if (quickRoles) return [];
    // Keep omp's recent order in Recent. Group the rest by provider so a
    // busy catalogue does not bury a whole provider beneath other releases.
    const current = native.rows.find((row) => row.current)?.model;
    const recentKeys = searching ? [] : native.rows.slice(0, native.recent).map((row) => modelKey(row.model));
    // omp already matched the query, including its provider/ search syntax.
    return groupModels(models, recentKeys, current, "", activeProviderFilter, activeSort);
  }, [native, models, recent, selected, query, quickRoles, searching, activeProviderFilter, activeSort]);
  // Detect ambiguity against the whole catalogue so narrowing the search does
  // not make the exact version disappear from the one remaining result.
  const ambiguous = useMemo(() => {
    const ids = new Map<string, Set<string>>();
    for (const model of models) {
      const key = modelLabelKey(model);
      const versions = ids.get(key) ?? new Set<string>();
      versions.add(model.id);
      ids.set(key, versions);
    }
    return new Set([...ids].filter(([, versions]) => versions.size > 1).map(([key]) => key));
  }, [models]);
  // Reasoning controls belong to the model: offer exactly its ladder.
  const levels = reportedLevels ?? thinkingChoices(selected);

  const renderModel = (model: ModelInfo, byProvider: boolean, row?: ModelPickerRow) => {
    const key = modelKey(model);
    const name = shortModel(model.name || model.id);
    const checked = row ? row.current : model === selected;
    const context = formatContextWindow(model.contextWindow);
    const price = formatModelPrice(model);
    const hasIntel = typeof model.int === "number" && Number.isFinite(model.int) && model.int > 0;
    const hasTps = typeof model.tps === "number" && Number.isFinite(model.tps) && model.tps > 0;
    const vision = modelSupportsVision(model);
    // Clean icon-anchored micro-metrics (no "Int " text boilerplate or middot soup).
    const subtitleItems = [
      byProvider ? null : <span key="provider" data-testid="model-provider"><HighlightedText text={providerLabel(model.provider)} query={query} /></span>,
      hasIntel ? (
        <span key="int" className="inline-flex items-center gap-0.5 tabular-nums text-muted-foreground" title={`Intelligence ${Math.round(model.int!)}`}>
          <SparklesIcon aria-hidden className="size-3 text-primary-text/75" />
          {Math.round(model.int!)}
        </span>
      ) : null,
      hasTps ? (
        <span key="tps" className="inline-flex items-center gap-0.5 tabular-nums text-muted-foreground" title={`${Math.round(model.tps!)} tokens per second`}>
          <ZapIcon aria-hidden className="size-3 text-tertiary" />
          {`${Math.round(model.tps!)}/s`}
        </span>
      ) : null,
      ambiguous.has(modelLabelKey(model)) ? <span key="id" data-testid="model-exact-id" className="font-mono text-[11px]">{model.id}</span> : null,
      row?.roles?.length ? <span key="roles">{row.roles.map((role) => `${role.label}${role.auto ? " (auto)" : ""}`).join(", ")}</span> : null,
      row?.thinkingLevel ? <span key="level">{`Thinking ${thinkingButtonLabel(row.thinkingLevel)}`}</span> : null,
      row?.overContext ? <span key="over" className="text-warning">Context exceeds window</span> : null,
    ].filter((item) => item !== null);
    const subtitle = subtitleItems.length ? (
      <span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
        {subtitleItems}
      </span>
    ) : undefined;
    const hasRightMeta = Boolean(context || price);
    const trailing = hasRightMeta || checked ? (
      <span className="flex items-center gap-2">
        {hasRightMeta ? (
          <span data-testid="model-metrics" className="flex flex-col items-end font-mono tabular-nums leading-tight">
            {context ? (
              <span className={row?.overContext ? "text-[12px] font-medium text-warning" : "text-[12px] font-medium text-foreground/85"}>
                {context}
              </span>
            ) : null}
            {price ? (
              <span className="text-[11px] text-tertiary">{price}</span>
            ) : null}
          </span>
        ) : null}
        {checked ? <CheckIcon data-testid="model-current-check" aria-hidden className="size-5 shrink-0 text-primary-text" /> : null}
      </span>
    ) : null;
    return (
      <Row
        key={row?.role ?? key}
        testId="model-item"
        data-model={key}
        data-role={row?.role}
        data-current={checked ? "true" : undefined}
        aria-pressed={checked}
        aria-label={row?.role ? `@${row.role} · ${name} · ${key}` : `${name} · ${key}`}
        disabled={disabled}
        className={checked ? "mx-3 !w-[calc(100%-1.5rem)] rounded-lg bg-primary-tint/50 pl-3 ring-1 ring-inset ring-primary-text/20 [&_[data-slot=row-body]]:pr-3" : undefined}
        onClick={() => {
          haptic("selection");
          onSelectModel(model, row);
        }}
        // Show the maker rather than the host (one provider can mix makers).
        leadingSize="sm-tile"
        leading={
          <RowTile className={checked ? "border-primary-text/25 bg-primary-tint" : "border-border-subtle bg-surface-2/80"}>
            <ProviderLogo model={model.id} provider={model.provider} className="size-4.5" />
          </RowTile>
        }
        title={
          <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
            <span data-testid="model-name" className={checked ? "min-w-0 truncate font-medium" : "min-w-0 truncate"}>
              {row?.role ? `@${row.role} · ` : null}
              <HighlightedText text={name} query={query} />
            </span>
            {vision ? <EyeIcon aria-hidden className="size-3 shrink-0 text-tertiary" /> : null}
          </span>
        }
        subtitle={subtitle}
        trailing={trailing}
      />
    );
  };

  let body: ReactNode;
  if (loading && stalled) {
    // A stuck catalogue gets words and a way out.
    body = (
      <Notice tone="info" action={{ label: "Retry", icon: RotateCwIcon, onClick: onRetry }} testId="model-load-failed">
        Models are taking longer than usual.
      </Notice>
    );
  } else if (loading) {
    body = <RowGroup>{[0, 1, 2, 3].map((index) => <RowSkeleton key={index} leading="tile" subtitle />)}</RowGroup>;
  } else if (models.length === 0 && (!native || !searching)) {
    body = empty;
  } else if ((quickRoles ? native.rows.length : groups.length) === 0) {
    body = (
      <Notice
        tone="info"
        icon={SearchIcon}
        action={{
          label: activeProviderFilter ? "Show all providers" : "Clear search",
          onClick: () => {
            if (activeProviderFilter) setProviderFilter(null);
            else setQuery("");
          },
        }}
      >
        {quickRoles ? "No matching roles." : "No matching models."}
      </Notice>
    );
  } else {
    body = <>
      {quickRoles ? (
        <RowGroup title="Roles" className={STICKY_TITLE}>
          {native.rows.map((row) => renderModel(row.model, false, row))}
        </RowGroup>
      ) : groups.map((group) => (
        <RowGroup
          key={group.key}
          title={
            group.key !== "current" && group.models.length > 1 ? (
              <span
                data-count={String(group.models.length)}
                className="flex items-center justify-between gap-2 after:font-mono after:text-[11px] after:font-normal after:tabular-nums after:text-tertiary after:content-[attr(data-count)]"
              >
                {group.title}
              </span>
            ) : group.title
          }
          className={STICKY_TITLE}
          testId={`model-group-${group.key}`}
        >
          {group.models.map((model) => renderModel(model, group.byProvider, nativeRows?.get(model)))}
        </RowGroup>
      ))}
      {native && native.total > native.rows.length ? (
        <p className="text-meta text-muted-foreground">Showing {native.rows.length} of {native.total}. Refine your search to see more.</p>
      ) : null}
    </>;
  }

  const selectedContext = formatContextWindow(selected?.contextWindow);
  const windowTokens = usage?.windowTokens ?? selected?.contextWindow;
  const usedTokens = usage && windowTokens ? Math.round((usage.percent / 100) * windowTokens) : undefined;
  const usageRounded = usage ? Math.round(Math.min(100, Math.max(0, usage.percent))) : 0;
  const usageUsedLabel = formatTokens(usedTokens);
  const usageTotalLabel = formatTokens(windowTokens);
  const contextTone = contextFill(usageRounded);

  // Compact circular context ring in the sheet header — instant visual gauge
  // without burning an entire horizontal bar row in the bottom footer.
  const headerActions = usage ? (
    <span
      role="meter"
      aria-valuenow={usageRounded}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={`Context ${usageRounded}% used`}
      data-testid="model-context"
      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-surface-2/80 pl-1.5 pr-2.5 font-mono text-[11.5px] tabular-nums ring-1 ring-inset ring-border-subtle"
    >
      <ContextRing percent={usageRounded} compact className="size-5" />
      <span className={contextTone.tier ? `font-medium ${contextTone.tone}` : "text-foreground/85"}>
        {usageUsedLabel && usageTotalLabel ? `${usageUsedLabel}/${usageTotalLabel}` : `${usageRounded}%`}
      </span>
    </span>
  ) : selectedContext ? (
    <span
      data-testid="model-facts"
      className="inline-flex h-7 items-center rounded-full bg-surface-2/70 px-2.5 font-mono text-[11.5px] tabular-nums text-muted-foreground ring-1 ring-inset ring-border-subtle"
    >
      {`${selectedContext} ctx`}
    </span>
  ) : undefined;

  const hasFooterContent = levels.length > 0 || (selected && levels.length === 0) || Boolean(trailingFooter);
  const footer = hasFooterContent ? (
    <div className="space-y-1.5">
      {levels.length > 0 ? (
        <>
          <EffortGaugeSlider
            testId="model-thinking"
            optionTestId="model-thinking-option"
            choices={levels}
            value={thinkingLevel && levels.includes(thinkingLevel) ? thinkingLevel : ""}
            disabled={disabled}
            headerTrailing={trailingFooter}
            onSelect={onSelectLevel}
          />
          {thinkingLevel === "auto" ? (
            <p data-testid="model-auto-effort" className="text-meta text-muted-foreground">
              Auto chooses effort each turn{effectiveThinkingLevel ? ` · current effort: ${thinkingButtonLabel(effectiveThinkingLevel)}` : ""}.
            </p>
          ) : null}
          {selected?.thinking?.requiresEffort ? (
            <p className="text-meta text-muted-foreground">This model always thinks. Off uses its lowest effort.</p>
          ) : null}
        </>
      ) : (
        <div className="flex min-h-8 items-center justify-between gap-3">
          {selected ? (
            <p data-testid="model-no-thinking" className="min-w-0 truncate text-meta text-muted-foreground">
              No thinking levels for {shortModel(selected.name || selected.id)}.
            </p>
          ) : <span />}
          {trailingFooter}
        </div>
      )}
    </div>
  ) : undefined;

  const activeProvider = activeProviderFilter ? providers.find((p) => p.id === activeProviderFilter) : null;
  const showControlsRow = !loading && (providers.length > 1 || native !== undefined || sorts.length > 1);

  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      testId="model-picker"
      title="Model"
      headerActions={headerActions}
      subHeader={models.length > 0 || native && searching ? (
        <div className="space-y-2 px-4 pb-2.5">
          <SheetSearch
            value={query}
            onChange={setQuery}
            placeholder={quickRoles ? "Search roles" : "Search models"}
            testId="model-search"
            className="min-h-10 [&_input]:min-h-10 [&_label]:min-h-10"
          />
          {showControlsRow ? (
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {providers.length > 1 ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <button
                          type="button"
                          data-testid="model-provider-filter"
                          aria-label={activeProvider ? `Provider: ${activeProvider.label}` : "Filter by provider"}
                          className={
                            activeProvider
                              ? `${FILTER_CHIP} max-w-[11rem] bg-foreground text-background`
                              : `${FILTER_CHIP} max-w-[11rem] bg-surface-2/75 text-muted-foreground ring-1 ring-inset ring-border-subtle`
                          }
                        />
                      }
                    >
                      {activeProvider ? (
                        <ProviderLogo model="" provider={activeProvider.id} className="size-3.5 shrink-0" />
                      ) : null}
                      <span className="truncate">{activeProvider ? activeProvider.label : "All providers"}</span>
                      <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" side="bottom" sideOffset={6} className="w-60">
                      <DropdownMenuItem
                        data-testid="model-filter-all"
                        onClick={() => {
                          if (quickRoles) setQuery("");
                          setProviderFilter(null);
                        }}
                      >
                        <span className="flex-1">All providers</span>
                        <span className="font-mono text-meta tabular-nums text-tertiary">{models.length}</span>
                        {!quickRoles && activeProviderFilter === null ? <CheckIcon aria-hidden className="size-4 text-primary-text" /> : null}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator className="my-1" />
                      {providers.map((provider) => {
                        const selectedProvider = !quickRoles && activeProviderFilter === provider.id;
                        return (
                          <DropdownMenuItem
                            key={provider.id}
                            data-testid={`model-filter-${provider.id}`}
                            onClick={() => {
                              if (quickRoles) setQuery("");
                              setProviderFilter(selectedProvider ? null : provider.id);
                            }}
                          >
                            <ProviderLogo model="" provider={provider.id} className="size-4 shrink-0" />
                            <span className="min-w-0 flex-1 truncate">{provider.label}</span>
                            <span className="font-mono text-meta tabular-nums text-tertiary">{provider.count}</span>
                            {selectedProvider ? <CheckIcon aria-hidden className="size-4 text-primary-text" /> : null}
                          </DropdownMenuItem>
                        );
                      })}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
                {native ? (
                  <button
                    type="button"
                    aria-pressed={quickRoles}
                    data-testid="model-quick-roles"
                    onClick={() => {
                      haptic("selection");
                      setProviderFilter(null);
                      setQuery(quickRoles ? "" : "@");
                    }}
                    className={
                      quickRoles
                        ? `${FILTER_CHIP} bg-foreground text-background`
                        : `${FILTER_CHIP} bg-surface-2/75 text-primary-text ring-1 ring-inset ring-border-subtle`
                    }
                  >
                    Roles
                  </button>
                ) : null}
              </div>

              {!quickRoles && sorts.length > 1 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        data-testid="model-sort"
                        aria-label={`Sort models: ${MODEL_SORT_LABELS[activeSort]}`}
                        className={
                          activeSort !== "default"
                            ? `${FILTER_CHIP} bg-primary-tint text-primary-text ring-1 ring-inset ring-primary-text/25`
                            : `${FILTER_CHIP} bg-surface-2/75 text-muted-foreground ring-1 ring-inset ring-border-subtle`
                        }
                      />
                    }
                  >
                    <ArrowUpDownIcon aria-hidden className="size-3.5 shrink-0" />
                    <span>{MODEL_SORT_LABELS[activeSort]}</span>
                    <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" side="bottom" sideOffset={6} className="w-44">
                    {sorts.map((option) => (
                      <DropdownMenuItem
                        key={option}
                        data-testid={`model-sort-${option}`}
                        onClick={() => setSort(option)}
                      >
                        <span className="flex-1">{MODEL_SORT_LABELS[option]}</span>
                        {activeSort === option ? <CheckIcon aria-hidden className="size-4 text-primary-text" /> : null}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : undefined}
      footer={footer}
    >
      <div ref={listRef} className="space-y-3" aria-label="Available models" style={heldHeight !== null ? { minHeight: heldHeight } : undefined}>
        {notice}
        {body}
        {!loading && models.length > 0 ? (
          <RowGroup>
            <Row
              leadingSize="sm-tile"
              leading={<RowTile className="border-border-subtle bg-surface-2/80"><PlusIcon aria-hidden /></RowTile>}
              title="Add a provider"
              chevron
              onClick={() => openProviders(onOpenChange)}
              testId="model-add-provider"
            />
          </RowGroup>
        ) : null}
      </div>
    </BottomSheet>
  );
}

type SessionProps = {
  /** The session whose model this changes, through the session's own set-model path. */
  sessionPath: string | null;
  currentModelHint?: string | null;
  sessionModelHint?: SessionModel | null;
  onStateChanged?: (state: Partial<SessionModel>, source?: SessionModelSource) => void;
  onChanged?: (model: string) => void;
  draft?: undefined;
};

type DraftProps = {
  /** An unsaved choice (new session): nothing is applied, the choice is returned. */
  draft: {
    catalogue: ModelCatalogue;
    value: ModelChoice | null;
    onChange: (choice: ModelChoice) => void;
  };
  sessionPath?: undefined;
};

type Props = { open: boolean; onOpenChange: (open: boolean) => void } & (SessionProps | DraftProps);

export function ModelPicker(props: Props) {
  if (props.draft) return <DraftModelPicker open={props.open} onOpenChange={props.onOpenChange} {...props.draft} />;
  return <SessionModelPicker {...props} />;
}

export function ModelLoadFailure({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = daemonErrorCause(error) === "provider-auth"
    ? "Provider sign-in needed."
    : humanizeDaemonError(error);
  return (
    <Notice tone="danger" action={errorRecoveryAction(error) ?? { label: "Retry", icon: RotateCwIcon, onClick: onRetry }} testId="model-load-failed">
      {message}
    </Notice>
  );
}

/** Providers are added in Settings; a picker with nothing to pick must lead there. */
function openProviders(onOpenChange: (open: boolean) => void): void {
  onOpenChange(false);
  openSettingsPage("providers");
}

function NoModels({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  return (
    <Notice tone="info" icon={BoxIcon} action={{ label: "Add a provider", icon: PlusIcon, onClick: () => openProviders(onOpenChange) }}>
      No models available.
    </Notice>
  );
}

function DraftModelPicker({
  open,
  onOpenChange,
  catalogue,
  value,
  onChange,
}: { open: boolean; onOpenChange: (open: boolean) => void } & DraftProps["draft"]) {
  const selectedKey = value ? modelKey(value.model) : null;
  const selected = useMemo(() => catalogue.models.find((model) => modelKey(model) === selectedKey), [catalogue.models, selectedKey]);
  return (
    <ModelSheet
      open={open}
      onOpenChange={onOpenChange}
      models={catalogue.models}
      recent={catalogue.recent}
      loading={catalogue.loading}
      stalled={catalogue.stalled}
      onRetry={catalogue.retry}
      selected={selected}
      thinkingLevel={value?.thinkingLevel}
      disabled={false}
      empty={catalogue.error ? <ModelLoadFailure error={catalogue.error} onRetry={catalogue.retry} /> : (
        <NoModels onOpenChange={onOpenChange} />
      )}
      onSelectModel={(model) => {
        onChange({ model, thinkingLevel: levelAfterModelSwitch(model, value?.thinkingLevel) });
        onOpenChange(false);
      }}
      onSelectLevel={(level) => { if (selected) onChange({ model: selected, thinkingLevel: level }); }}
    />
  );
}

type PickerVisit = { sessionPath: string | null; token: string; enabled: boolean };
type PickerRead = {
  visit: PickerVisit;
  query: string;
  revision: number;
  data?: NativeModelPicker | null;
  error?: unknown;
  stalled?: boolean;
};

function useNativePicker(sessionPath: string | null, open: boolean, token: string) {
  const active = useContext(ScreenActivityContext);
  const enabled = open && active;
  const visit = useMemo(() => ({ sessionPath, token, enabled }), [sessionPath, token, enabled]);
  const [search, setSearch] = useState<{ visit: PickerVisit; value: string }>();
  const [revision, refresh] = useState(0);
  const [read, setRead] = useState<PickerRead>();
  const catalogue = useRef<{ visit: PickerVisit; byKey: ReadonlyMap<string, ModelInfo> } | null>(null);
  const current = read?.visit === visit ? read : undefined;
  const query = search?.visit === visit ? search.value : "";
  const requested = query.trim();
  const unsupported = current?.data === null;
  const settled = current?.query === requested && current.revision === revision;
  const stalled = settled && current.stalled === true;
  const retry = () => refresh((n) => n + 1);

  useEffect(() => {
    if (!visit.enabled || !visit.sessionPath || unsupported) return;
    const path = visit.sessionPath;
    const controller = new AbortController();
    const key = { visit, query: requested, revision };
    const currentRequest = () => !controller.signal.aborted && readPairingToken() === visit.token;
    const publish = (outcome: Partial<PickerRead>) => {
      if (!currentRequest()) return;
      setRead((previous) => ({ data: previous?.visit === visit ? previous.data : undefined, ...key, ...outcome }));
    };
    const patience = window.setTimeout(() => publish({ stalled: true }), LOAD_PATIENCE_MS);
    const readRows = async () => {
      const api = new DaemonApi(visit.token);
      const data = await api.getModelPicker(path, requested, controller.signal);
      if (!data?.rows.length || !currentRequest()) return data;
      // Native rows know roles and thinking, but not release revisions. Join
      // the catalogue by full identity once per visit, not for each search.
      let metadata = catalogue.current;
      if (metadata?.visit !== visit) {
        const models = await api.getAvailableModels(path, controller.signal);
        if (!currentRequest()) return data;
        metadata = { visit, byKey: new Map(models.map((model) => [modelKey(model), model])) };
        catalogue.current = metadata;
      }
      const { byKey } = metadata;
      return {
        ...data, rows: data.rows.map((row) => {
          const model = byKey.get(modelKey(row.model));
          return model ? { ...row, model } : row;
        })
      };
    };
    const load = () => {
      void readRows().then(
        (data) => publish({ data }),
        (error: unknown) => publish({ error }),
      ).finally(() => window.clearTimeout(patience));
    };
    // Use omp's query matching without making a round trip for every keystroke.
    const debounce = requested && requested !== "@" ? window.setTimeout(load, 180) : null;
    if (debounce === null) load();
    return () => {
      if (debounce !== null) window.clearTimeout(debounce);
      window.clearTimeout(patience);
      controller.abort();
    };
  }, [visit, requested, revision, unsupported]);

  return {
    query,
    setQuery: (value: string) => setSearch({ visit, value }),
    data: current?.data ?? undefined,
    ready: current?.data !== undefined || current?.error != null,
    error: settled ? current.error ?? null : null,
    unsupported,
    loading: enabled && sessionPath !== null && !unsupported && (!settled || stalled),
    stalled,
    retry,
  };
}

type ModelLevels = Pick<SessionModel, "model" | "provider"> & { levels: readonly string[] };

function modelLevels(state: SessionState | undefined, model: Partial<SessionModel>): ModelLevels | undefined {
  const levels = reportedThinkingLevels(state);
  return levels ? { model: model.model, provider: model.provider, levels } : undefined;
}

function SessionModelPicker({ open, onOpenChange, sessionPath, currentModelHint, sessionModelHint, onStateChanged, onChanged }: { open: boolean; onOpenChange: (open: boolean) => void } & SessionProps) {
  const token = readPairingToken();
  const native = useNativePicker(sessionPath, open, token);
  const catalogue = useModelCatalogue(sessionPath, open && native.unsupported);
  const load = native.unsupported ? catalogue : native;
  const nativeModels = useMemo(() => native.data?.rows.map((row) => row.model), [native.data]);
  const models = nativeModels ?? (native.unsupported ? catalogue.models : EMPTY_CATALOGUE.models);
  const [current, setCurrent] = useState<SessionModel>({});
  const [ownerLevels, setOwnerLevels] = useState<ModelLevels>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [ownedByState, setOwnedByState] = useState(false);
  const [errorWhat, setErrorWhat] = useState("model");
  const mutationEpoch = useRef(0);
  const mutationPending = useRef(false);
  const propsRef = useRef({ sessionPath, open, currentModelHint, sessionModelHint, onStateChanged, onChanged });
  propsRef.current = { sessionPath, open, currentModelHint, sessionModelHint, onStateChanged, onChanged };

  const cancelMutation = useCallback(() => {
    mutationEpoch.current++;
    mutationPending.current = false;
    setBusy(false);
  }, []);
  useLayoutEffect(() => {
    cancelMutation();
    return cancelMutation;
  }, [open, sessionPath, token, cancelMutation]);

  useEffect(() => {
    if (!open || !sessionPath || !native.ready) return;
    const hint = propsRef.current;
    setCurrent({ model: hint.currentModelHint ?? undefined, ...hint.sessionModelHint });
    setError(null);
    setOwnedByState(false);
    setOwnerLevels(undefined);
    let cancelled = false;
    // A change made from this sheet is newer than a read still in flight.
    const epoch = mutationEpoch.current;
    const api = new DaemonApi(token);
    void api.getState(sessionPath, { peek: true }).then((state) => {
      if (cancelled || mutationEpoch.current !== epoch || token !== readPairingToken()) return;
      const parsed = parsePassiveSessionModel(state, propsRef.current.sessionModelHint ?? undefined);
      setOwnerLevels(modelLevels(state, parsed));
      setCurrent((previous) => ({ ...previous, ...parsed }));
      // A file snapshot stays file-owned in the store, so it never freezes a
      // value as live that a later file read (or the owner) should still refresh.
      propsRef.current.onStateChanged?.(parsed, state.source === "file" ? "file" : "live");
    }).catch((e: unknown) => {
      if (!cancelled && mutationEpoch.current === epoch && isOwnershipError(e)) setOwnedByState(true);
    });
    return () => { cancelled = true; };
    // An explicit native picker request can wake a cold child; wait for that
    // before reading the owner's selectors, so a file peek cannot hide Auto.
  }, [open, sessionPath, token, native.ready]);

  useEffect(() => {
    if (open && sessionModelHint) setCurrent((previous) => ({ ...previous, ...sessionModelHint }));
  }, [open, sessionModelHint]);

  // Tell the store the window of the model in use: an idle session's state
  // has only its name.
  useEffect(() => {
    const active = catalogue.models.find((model) => isCurrent(model, propsRef.current.sessionModelHint ?? {}));
    if (active?.contextWindow) propsRef.current.onStateChanged?.({ contextWindow: active.contextWindow });
  }, [catalogue.models]);

  // The catalogue lists one model under several providers, and an idle session
  // may know only the bare model name. Exactly ONE row is the current model:
  // the first match in catalogue order (an exact provider match is the only
  // match at all, so it still wins).
  // An exact id (and provider, when known) beats the loose match: dated
  // releases of one model ("…-20240620" / "…-20241022") normalize to the same
  // name, and taking the first loose match marked the wrong release current.
  const currentModel = useMemo(() => {
    if (native.data) {
      const row = native.data.rows.find((row) => row.current);
      if (current.model && current.provider) {
        const matched = native.data.rows.find((r) => r.model.id === current.model && r.model.provider === current.provider)?.model
          ?? (row?.model.id === current.model ? row.model : undefined);
        return {
          ...matched,
          id: current.model,
          provider: current.provider,
          name: matched?.name,
          contextWindow: current.contextWindow ?? matched?.contextWindow,
        };
      }
      return row?.model;
    }
    const models = catalogue.models;
    const exact = models.find((model) => !!current.model && isCurrent(model, current) && model.id.toLowerCase() === current.model.slice(current.model.lastIndexOf("/") + 1).toLowerCase());
    return exact ?? models.find((model) => isCurrent(model, current));
  }, [catalogue.models, current, native.data]);
  const liveLevels = ownerLevels?.model === current.model && ownerLevels?.provider === current.provider
    ? ownerLevels?.levels : undefined;
  const currentRow = native.data?.rows.find((row) => row.current && !row.role);
  const owned = ownedByState || isOwnershipError(load.error);
  const unavailable = busy || load.loading || owned || !sessionPath || Boolean(native.data && load.error);

  // `proven` is what the acknowledgement alone establishes. The level omp ended
  // up with (it can clear or clamp the one asked for) is its own to report, so
  // the result written is the owner's answer over `proven` (settleSessionChange).
  async function mutate(action: (api: DaemonApi, path: string) => Promise<void>, proven: Partial<SessionModel>, what: string): Promise<void> {
    if (!sessionPath || !propsRef.current.open || unavailable || mutationPending.current) return;
    const path = sessionPath;
    mutationPending.current = true;
    const epoch = ++mutationEpoch.current;
    const isCurrentMutation = () => mutationEpoch.current === epoch && propsRef.current.open &&
      propsRef.current.sessionPath === path && token === readPairingToken();
    const api = new DaemonApi(token);
    setBusy(true);
    setError(null);
    try {
      await action(api, path);
      // An old chat or a closed/reopened picker cannot own this completion.
      if (!isCurrentMutation()) return;
      let observed: SessionState | undefined;
      const settled = await settleSessionChange({
        getState: async (path, options) => {
          observed = await api.getState(path, options);
          return observed;
        },
      }, path, proven, propsRef.current.sessionModelHint);
      if (!isCurrentMutation()) return;
      setOwnerLevels(modelLevels(observed, { ...current, ...settled }));
      if (native.data) native.retry();
      setCurrent((previous) => ({ ...previous, ...settled }));
      propsRef.current.onStateChanged?.(settled);
      if (proven.model) {
        const key = `${proven.provider}/${proven.model}`;
        rememberRecentModel(key);
        propsRef.current.onChanged?.(key);
      }
    } catch (e: unknown) {
      if (!isCurrentMutation()) return;
      if (isOwnershipError(e)) setOwnedByState(true);
      setErrorWhat(what);
      setError(e);
    } finally {
      if (isCurrentMutation()) { mutationPending.current = false; setBusy(false); }
    }
  }

  const catalogueError = load.error !== null && !owned ? humanizeDaemonError(load.error) : null;
  const fallback = current.modelFallback;
  const notice = (
    <>
      {owned ? (
        <Notice tone="info" action={errorRecoveryAction("session_owned_by_terminal")}>Controlled on your computer.</Notice>
      ) : error || catalogueError && models.length > 0 ? (
        <Notice tone="danger" title={catalogueError && !error ? "Couldn’t load models." : `Couldn’t change the ${errorWhat}.`} action={errorRecoveryAction(error ?? load.error) ?? (catalogueError ? { label: "Retry", icon: RotateCwIcon, onClick: load.retry } : undefined)}>{error ? humanizeDaemonError(error) : catalogueError}</Notice>
      ) : null}
      {fallback ? (
        <Notice tone="info" title="Automatic model fallback" testId="model-fallback">
          <span className="break-words">{fallback.from} → {fallback.to}{fallback.reason ? ` — ${fallback.reason}` : ""}</span>
        </Notice>
      ) : null}
    </>
  );

  return (
    <ModelSheet
      open={open}
      onOpenChange={(value) => {
        if (!value) cancelMutation();
        onOpenChange(value);
      }}
      models={models}
      recent={catalogue.recent}
      native={native.data}
      search={native}
      loading={load.loading}
      stalled={load.stalled}
      onRetry={load.retry}
      selected={currentModel}
      thinkingLevel={current.thinkingLevel ?? currentRow?.thinkingLevel}
      reportedLevels={liveLevels ?? currentRow?.levels}
      effectiveThinkingLevel={current.effectiveThinkingLevel}
      disabled={unavailable}
      notice={notice}
      empty={owned || error ? null : load.error ? (
        <ModelLoadFailure error={load.error} onRetry={load.retry} />
      ) : <NoModels onOpenChange={onOpenChange} />}
      onSelectModel={(model, row) => {
        if (row?.role) {
          const { role, thinkingLevel } = row;
          void mutate(
            (api, path) => api.setModelRole(path, { ...model, role, thinkingLevel }),
            { ...provenModelSwitch(model, current.thinkingLevel), ...(thinkingLevel ? provenThinkingLevel(thinkingLevel) : {}) },
            "model role",
          );
        } else {
          void mutate((api, path) => api.setModel(path, model.provider, model.id), provenModelSwitch(model, current.thinkingLevel), "model");
        }
      }}
      onSelectLevel={(level) => void mutate((api, path) => api.setThinkingLevel(path, level), provenThinkingLevel(level), "thinking level")}
      usage={current.ctxPercent == null ? undefined : { percent: current.ctxPercent, windowTokens: current.contextWindow }}
      trailingFooter={current.fastMode === undefined ? null : (
        <button
          type="button"
          role="switch"
          aria-label="Fast mode"
          aria-checked={current.fastMode}
          disabled={unavailable}
          onClick={() => {
            haptic("selection");
            void mutate((api, path) => api.setFastMode(path, !current.fastMode), { fastMode: !current.fastMode }, "fast mode");
          }}
          className={
            current.fastMode
              ? "press-bounce inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-primary-tint px-2.5 text-[12px] font-medium text-primary-text ring-1 ring-inset ring-primary-text/30 outline-none transition-[background-color,transform] duration-[var(--dur-fast)] active:scale-[0.95] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              : "press-bounce inline-flex h-7 shrink-0 items-center gap-1 rounded-full bg-surface-2/80 px-2.5 text-[12px] font-medium text-muted-foreground ring-1 ring-inset ring-border-subtle outline-none transition-[background-color,transform] duration-[var(--dur-fast)] active:scale-[0.95] focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          }
        >
          <ZapIcon aria-hidden className="size-3 shrink-0" />
          {current.fastMode && current.fastModeActive === false ? (
            <span data-testid="fast-mode-inactive">Unavailable</span>
          ) : (
            <span>Fast</span>
          )}
        </button>
      )}
    />
  );
}
