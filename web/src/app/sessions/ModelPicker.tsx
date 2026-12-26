import { ArrowUpDownIcon, BoxIcon, BrainIcon, CheckIcon, ChevronDownIcon, CircleDollarSignIcon, ClockIcon, EyeIcon, LayersIcon, PlusIcon, RotateCwIcon, SearchIcon, InfoIcon, ZapIcon, type LucideIcon } from "lucide-react";
import { Fragment, use, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { contextFill, formatTokens } from "../ui/ContextMeter";
import { ContextRing } from "../ui/ContextRing";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { BottomSheet, SheetSearch } from "../ui/Sheet";
import { EmptyState } from "../ui/EmptyState";
import { IconAction } from "../ui/IconAction";
import { Notice } from "../ui/Notice";
import { Row, RowGroup, RowSkeleton } from "../ui/Row";
import { daemonErrorCause, humanizeDaemonError } from "../ui/OwnedBySession";
import { errorRecoveryAction } from "../ui/error-recovery";
import { openSettingsPage } from "../nav/panels";
import { shortModel } from "../session-format";
import { ProviderLogo } from "../ui/ProviderLogo";
import { EffortGaugeSlider } from "../composer/EffortGaugeSlider";
import { haptic } from "../../platform/haptic";
import { track } from "../../platform/telemetry";
import { readPairingToken } from "../../platform/browser-storage";
import { peekResource, resourceKeys, seedResource } from "../../runtime/resource-cache";
import { DaemonApi, isOwnershipError, reportedModelSpeed, reportedThinkingLevels, type ModelPickerRow, type NativeModelPicker } from "../../runtime/rpc-client";
import { parsePassiveSessionModel, rememberContextWindows, type SessionModel, type SessionModelSource } from "../../runtime/omp-store";
import { listModels } from "../../runtime/omp-admin";
import { compatibleDraftSpeed, type DraftModelChoice } from "../../runtime/new-session-draft";
import { settleSessionChange } from "../../runtime/session-model-change";
import { readModelSpeedChoices, type ModelInfo, type ModelSpeed, type ModelSpeedChange, type ModelSpeedState, type SessionState } from "../../runtime/api-types";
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

export type ModelCatalogue = {
  models: ModelInfo[];
  /** `provider/id` keys, most recently used first. */
  recent: string[];
  loaded: boolean;
  loading: boolean;
  /** Still loading after LOAD_PATIENCE_MS: the sheet stops pretending it is about to answer. */
  stalled: boolean;
  error: unknown;
  /** Ask again after a failed or stalled load. */
  retry: () => void;
};

type CatalogueRead = Omit<ModelCatalogue, "retry"> & { cwd?: string };
const EMPTY_CATALOGUE: CatalogueRead = { models: [], recent: [], loaded: false, loading: false, stalled: false, error: null };
const LOADING_CATALOGUE: CatalogueRead = { ...EMPTY_CATALOGUE, loading: true };

/**
 * Read the catalogue from a session's cwd, or from a settings scope when
 * `settings` is supplied. Settings must not depend on having any saved chats
 * or borrow another project's model configuration.
 */
export function useModelCatalogue(sessionPath: string | null, enabled: boolean, settings?: { cwd?: string }): ModelCatalogue {
  const active = enabled && use(ScreenActivityContext);
  const scoped = settings !== undefined;
  const cwd = settings?.cwd;
  const cacheKey = resourceKeys.models(scoped ? cwd : undefined);
  const [catalogue, setCatalogue] = useState<CatalogueRead>(() => {
    const token = readPairingToken();
    const cachedModels = peekResource<ModelInfo[]>(token, cacheKey)?.data;
    if (cachedModels && cachedModels.length > 0) {
      const cachedRecent = peekResource<string[]>(token, resourceKeys.recentModels())?.data;
      return {
        models: cachedModels,
        recent: cachedRecent?.length ? cachedRecent : recentKeys(),
        loaded: true,
        loading: false,
        stalled: false,
        error: null,
        cwd,
      };
    }
    return EMPTY_CATALOGUE;
  });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    const token = readPairingToken();
    const api = new DaemonApi(token);
    const modelsRequest = scoped
      ? listModels(api, { cwd, signal: request.signal }).then((data) => data.models)
      : sessionPath ? api.getAvailableModels(sessionPath) : null;
    if (!modelsRequest) { setCatalogue(EMPTY_CATALOGUE); return; }
    const warmModels = peekResource<ModelInfo[]>(token, cacheKey)?.data;
    const warmRecent = peekResource<string[]>(token, resourceKeys.recentModels())?.data;
    if (warmModels && warmModels.length > 0) {
      setCatalogue({
        models: warmModels,
        recent: warmRecent?.length ? warmRecent : recentKeys(),
        loaded: true,
        loading: false,
        stalled: false,
        error: null,
        cwd,
      });
    } else {
      setCatalogue({ ...LOADING_CATALOGUE, cwd });
    }
    void Promise.all([
      modelsRequest.then(
        (models) => {
          // The catalogue knows every model's window: remember them all so the
          // header can show how full ANY conversation is.
          rememberContextWindows(models);
          if (models.length > 0) {
            seedResource(token, cacheKey, models, { persist: !cwd });
          }
          return { models, loaded: true, error: null };
        },
        (error: unknown) => ({ models: [], loaded: false, error }),
      ),
      api.getRecentModels().then(
        (recent) => {
          if (recent.length > 0) {
            seedResource(token, resourceKeys.recentModels(), recent, { persist: true });
          }
          return recent;
        },
        () => [] as string[],
      ),
    ]).then(([result, recent]) => {
      if (request.signal.aborted) return;
      // If background revalidation failed while we already have warm models,
      // keep the warm models usable unless this was an explicit empty cold miss.
      setCatalogue((prev) => {
        if (result.error && prev.models.length > 0 && prev.cwd === cwd) {
          return { ...prev, loading: false, stalled: false };
        }
        return { ...result, cwd, recent: recent.length ? recent : recentKeys(), loading: false, stalled: false };
      });
    });
    return () => { request.abort(); };
    // Returning from connection/provider setup is a new read, not a new draft.
    // Ordinary renders and opening the already-enabled draft picker stay deduped.
  }, [active, sessionPath, scoped, cwd, cacheKey, attempt]);
  useEffect(() => {
    if (!active || !catalogue.loading) return;
    const timer = window.setTimeout(() => setCatalogue((previous) => (previous.loading ? { ...previous, stalled: true } : previous)), LOAD_PATIENCE_MS);
    return () => window.clearTimeout(timer);
  }, [active, catalogue.loading, attempt]);
  // A render after a project switch can precede the new request's effect.
  const visible = scoped && catalogue.cwd !== cwd ? LOADING_CATALOGUE : catalogue;
  return useMemo(() => ({ ...visible, retry }), [visible, retry]);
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

const FILTER_CHIP = "press-bounce relative inline-flex h-8 shrink-0 after:absolute after:inset-x-0 after:-inset-y-1.5 after:content-[''] items-center gap-1.5 rounded-full px-3.5 text-ui outline-none transition-[background-color,color,transform] duration-[var(--dur-fast)] active:scale-[0.95] focus-visible:ring-2 focus-visible:ring-ring";

const SORT_ICON: Record<ModelSort, LucideIcon> = {
  default: ClockIcon, smartest: BrainIcon, fastest: ZapIcon, cheapest: CircleDollarSignIcon, context: LayersIcon,
};

const SPEED_LABEL: Record<ModelSpeed, string> = {
  std: "Standard", fast: "Fast", slow: "Slow", ultrafast: "Ultrafast", default: "Default tier", scale: "Scale",
};

function ModelSpeedMenu({ state, disabled, pending = false, unsetLabel = "Unavailable", onSelect }: {
  state: ModelSpeedState;
  disabled: boolean;
  pending?: boolean;
  unsetLabel?: string;
  onSelect: (change: ModelSpeedChange) => void;
}) {
  const choices = state.choices;
  const hasTiers = choices.length > 1 || choices.length === 1 && state.active !== "std";
  if (!hasTiers && state.globalSlow === undefined) return null;
  const label = !hasTiers ? "Speed" : state.active ? SPEED_LABEL[state.active] : unsetLabel;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<button
          type="button"
          data-testid="model-speed"
          aria-label={label === "Speed" ? label : `Speed: ${label}`}
          aria-busy={pending || undefined}
          disabled={disabled}
          className={`${FILTER_CHIP} bg-card text-foreground disabled:opacity-50`}
        />}
      >
        <ZapIcon aria-hidden className="size-3.5 shrink-0" />
        {label}
        <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-44">
        {hasTiers ? (
          <DropdownMenuRadioGroup aria-label="Model speed" value={state.active ?? ""}>
            {choices.map((speed) => (
              <DropdownMenuRadioItem key={speed} value={speed} closeOnClick disabled={pending} data-testid={`model-speed-${speed}`} onClick={() => {
                if (speed !== state.active) onSelect({ speed });
              }}>
                {SPEED_LABEL[speed]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        ) : null}
        {state.globalSlow !== undefined ? (
          <>
            {hasTiers ? <DropdownMenuSeparator /> : null}
            <DropdownMenuCheckboxItem checked={state.globalSlow} disabled={pending} onCheckedChange={(globalSlow) => onSelect({ globalSlow })} closeOnClick>
              <span>Claude slow mode <span className="block text-note text-tertiary">Applies to all chats</span></span>
            </DropdownMenuCheckboxItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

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

function ModelGroups({ groups, render }: {
  groups: Group[];
  render: (model: ModelInfo, byProvider: boolean) => ReactNode;
}) {
  // content-visibility skips layout, but building 200 buttons still blocked
  // the tap that opened the sheet. Mount a screenful across all groups in
  // the portal, then let React finish the same list at lower priority.
  const complete = useDeferredValue(true, false);
  let remaining = 16;
  return groups.map((group) => {
    if (!complete && remaining === 0) return null;
    const shown = complete ? group.models : group.models.slice(0, remaining);
    remaining -= shown.length;
    return (
      <RowGroup
        plain
        key={group.key}
        title={
          // The count is drawn, not text: the heading stays the group's name.
          group.key !== "current" && group.models.length > 1 ? (
            <span
              data-count={String(group.models.length)}
              className="flex items-center justify-between gap-2 after:text-meta after:font-normal after:tabular-nums after:text-tertiary after:content-[attr(data-count)]"
            >
              {group.title}
            </span>
          ) : group.title
        }
        className={STICKY_TITLE}
        testId={`model-group-${group.key}`}
      >
        {shown.map((model) => render(model, group.byProvider))}
      </RowGroup>
    );
  });
}

function ModelSheet({
  open,
  onOpenChange,
  models,
  recent,
  native,
  warm,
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
  /** First paint and browsing order for this visit. Searches use omp's matches once available. */
  warm?: NativeModelPicker;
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
  usage?: { percent: number; windowTokens?: number; usedTokens?: number };
  trailingFooter?: ReactNode;
}) {
  const [details, setDetails] = useState<string | null>(null);
  const [draftQuery, setDraftQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [sort, setSort] = useState<ModelSort>("default");
  useEffect(() => {
    if (open) {
      setDetails(null);
      setDraftQuery("");
      setProviderFilter(null);
      setSort("default");
    }
  }, [open]);
  // For the recording: whoever searches for a model and leaves without one did not find it.
  const visit = useRef({ query: "", rows: 0, chosen: "" });
  useEffect(() => {
    if (!open) return;
    const seen = visit.current = { query: "", rows: 0, chosen: "" };
    const opened = performance.now();
    return () => track("picker", { ...seen, ms: Math.round(performance.now() - opened) });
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

  const picker = native ?? warm;
  const nativeRows = useMemo(() => picker && !quickRoles ? new Map(picker.rows.map((row) => [row.model, row])) : undefined, [picker, quickRoles]);
  const groups = useMemo(() => {
    if (!picker || (!native && searching)) return groupModels(models, recent, selected, query, activeProviderFilter, activeSort);
    if (quickRoles) return [];
    // Refresh the actual choices and their checkmarks, but don't replace
    // Recent under a resting finger with another agent's order.
    const order = warm ?? picker;
    const recentKeys = searching ? [] : order.rows.slice(0, order.recent).map((row) => modelKey(row.model));
    const current = picker.rows.find((row) => row.current)?.model;
    // Without a hint, the current model can already lead Recent. Splitting
    // it off under a new heading moves every button below it down one row.
    const alreadyFirst = current && warm && activeSort === "default" && recentKeys[0] === modelKey(current)
      && !warm.rows.some((row) => row.current);
    // omp already matched the query, including its provider/ search syntax.
    return groupModels(models, recentKeys, alreadyFirst ? undefined : current, "", activeProviderFilter, activeSort);
  }, [native, picker, warm, models, recent, selected, query, quickRoles, searching, activeProviderFilter, activeSort]);
  useEffect(() => {
    if (!searching) return;
    visit.current.query = query.trim().slice(0, 60);
    visit.current.rows = quickRoles ? native.rows.length : groups.reduce((total, group) => total + group.models.length, 0);
  }, [searching, query, quickRoles, native, groups]);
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
    const detailKey = row?.role ?? key;
    const expanded = details === detailKey;
    const subtitleItems = [
      byProvider ? null : <span key="provider" data-testid="model-provider"><HighlightedText text={providerLabel(model.provider)} query={query} /></span>,
      ambiguous.has(modelLabelKey(model)) ? <span key="id" data-testid="model-exact-id" className="[overflow-wrap:anywhere]">{model.id}</span> : null,
      row?.roles?.length ? <span key="roles">{row.roles.map((role) => `${role.label}${role.auto ? " (auto)" : ""}`).join(", ")}</span> : null,
      row?.thinkingLevel ? <span key="level">{thinkingButtonLabel(row.thinkingLevel)}</span> : null,
      row?.overContext ? <span key="over" className="text-warning">This chat is too long for it</span> : null,
    ].filter((item) => item !== null);
    const subtitle = subtitleItems.length ? (
      <span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
        {subtitleItems}
      </span>
    ) : undefined;
    // Separate buttons: inspecting a price must never switch the session model.
    return (
      <div key={detailKey} className="[content-visibility:auto] [contain-intrinsic-block-size:auto_56px]">
        <div className="flex items-center pr-2.5">
          <Row
            testId="model-item"
            data-model={key}
            data-role={row?.role}
            data-current={checked ? "true" : undefined}
            aria-pressed={checked}
            aria-label={row?.role ? `@${row.role} · ${name} · ${key}` : `${name} · ${key}`}
            disabled={disabled}
            className="min-w-0 flex-1"
            onClick={() => {
              haptic("selection");
              visit.current.chosen = key;
              onSelectModel(model, row);
            }}
            // Show the maker rather than the host (one provider can mix makers).
            leading={
              <ProviderLogo model={model.id} provider={model.provider} className="size-[22px]" />
            }
            title={
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                <span data-testid="model-name" className="min-w-0 truncate">
                  {row?.role ? `@${row.role} · ` : null}
                  <HighlightedText text={name} query={query} />
                </span>
                {vision ? <EyeIcon aria-hidden className="size-3 shrink-0 text-tertiary" /> : null}
              </span>
            }
            subtitle={subtitle}
            // A late check mark used to take a line from the model's roles,
            // pushing the next button 18px down under the user's finger.
            trailing={
              <span aria-hidden className="size-5">
                {checked && <CheckIcon data-testid="model-current-check" className="size-full text-primary-text" />}
              </span>
            }
          />
          <IconAction
            Icon={InfoIcon}
            label={`Details for ${name}, ${providerLabel(model.provider)}`}
            data-testid="model-info"
            aria-expanded={expanded}
            className="aria-expanded:text-primary-text"
            onClick={() => setDetails(expanded ? null : detailKey)}
          />
        </div>
        {expanded ? (
          <div data-testid="model-metrics" className="mx-4 mb-2 space-y-1 rounded-xl bg-card px-4 py-3 text-note tabular-nums text-muted-foreground">
            <div className="break-all">{key}</div>
            {context ? <div>Context {context}</div> : null}
            {price ? <div>{price}{price.includes("/") ? " per million tokens, in / out" : ""}</div> : null}
            {hasTps ? <div>{Math.round(model.tps!)} tokens a second</div> : null}
            {hasIntel ? <div>Intelligence {Math.round(model.int!)}</div> : null}
            {vision ? <div>Reads images</div> : null}
          </div>
        ) : null}
      </div>
    );
  };

  let body: ReactNode;
  if (loading && stalled) {
    // A stuck catalogue gets words and a way out.
    body = (
      <Notice tone="info" action={{ label: "Retry", icon: RotateCwIcon, onClick: onRetry }} testId="model-load-failed">
        Taking longer than usual
      </Notice>
    );
  } else if (loading) {
    body = <RowGroup plain>{[0, 1, 2, 3].map((index) => <RowSkeleton key={index} leading />)}</RowGroup>;
  } else if (models.length === 0 && (!native || !searching)) {
    body = empty;
  } else if ((quickRoles ? native.rows.length : groups.length) === 0) {
    body = (
      <EmptyState
        icon={<SearchIcon />}
        title="No results"
        action={activeProviderFilter ? { label: "All providers", onClick: () => setProviderFilter(null) } : undefined}
      />
    );
  } else {
    body = <>
      {quickRoles ? (
        <RowGroup plain title="Roles" className={STICKY_TITLE}>
          {native.rows.map((row) => renderModel(row.model, false, row))}
        </RowGroup>
      ) : (
        <ModelGroups groups={groups} render={(model, byProvider) => renderModel(model, byProvider, nativeRows?.get(model))} />
      )}
      {native && native.total > native.rows.length ? (
        <p className="px-4 text-note text-tertiary">{native.rows.length} of {native.total}</p>
      ) : null}
    </>;
  }

  const selectedContext = formatContextWindow(selected?.contextWindow);
  const windowTokens = usage?.windowTokens ?? selected?.contextWindow;
  const usedTokens = usage?.usedTokens ?? (usage && windowTokens ? Math.round((usage.percent / 100) * windowTokens) : undefined);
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
      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-card pl-1.5 pr-3 text-meta tabular-nums"
    >
      <ContextRing percent={usageRounded} compact className="size-5" />
      <span className={contextTone.tier ? `font-medium ${contextTone.tone}` : "text-foreground"}>
        {usageUsedLabel && usageTotalLabel ? `${usageUsedLabel}/${usageTotalLabel}` : `${usageRounded}%`}
      </span>
    </span>
  ) : selectedContext ? (
    <span
      data-testid="model-facts"
      className="inline-flex h-8 items-center rounded-full bg-card px-3 text-meta tabular-nums text-muted-foreground"
    >
      {selectedContext}
    </span>
  ) : undefined;

  const hasFooterContent = levels.length > 0 || (selected && levels.length === 0) || Boolean(trailingFooter);
  const footer = hasFooterContent ? (
    <div className="space-y-1.5">
      {levels.length > 0 ? (
        <>
          {/* Keep the rail at the bottom. A note below it used to move
              every tap target by half its height when Auto answered. */}
          {selected?.thinking?.requiresEffort ? (
            <p className="text-note text-tertiary">This model always thinks. Off is its least.</p>
          ) : null}
          <EffortGaugeSlider
            testId="model-thinking"
            optionTestId="model-thinking-option"
            choices={levels}
            value={thinkingLevel && levels.includes(thinkingLevel) ? thinkingLevel : ""}
            disabled={disabled}
            headerTrailing={thinkingLevel === "auto" && effectiveThinkingLevel ? (
              <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2">
                <span data-testid="model-auto-effort" className="text-note text-tertiary">Now {thinkingButtonLabel(effectiveThinkingLevel).toLowerCase()}</span>
                {trailingFooter}
              </div>
            ) : trailingFooter}
            onSelect={onSelectLevel}
          />
        </>
      ) : (
        <div className="flex min-h-8 items-center justify-between gap-3">
          {selected ? (
            <p data-testid="model-no-thinking" className="min-w-0 truncate text-note text-tertiary">
              This model has no thinking levels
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
      keepRowsOnExit
      testId="model-picker"
      title="Model"
      headerActions={headerActions}
      subHeader={models.length > 0 || native && searching ? (
        <div className="space-y-2 px-4 pb-2.5">
          <SheetSearch
            value={query}
            onChange={setQuery}
            placeholder="Search"
            testId="model-search"
            className="min-h-10 [&_input]:min-h-10 [&_label]:min-h-10"
          />
          {showControlsRow ? (
            <div className="flex min-h-11 flex-wrap items-center justify-between gap-2">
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
                              : `${FILTER_CHIP} max-w-[11rem] bg-card text-foreground`
                          }
                        />
                      }
                    >
                      {activeProvider ? (
                        <ProviderLogo model="" provider={activeProvider.id} className="size-4 shrink-0" />
                      ) : null}
                      <span className="truncate">{activeProvider ? activeProvider.label : "All"}</span>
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
                        <BoxIcon aria-hidden strokeWidth={1.75} />
                        <span className="flex-1">All providers</span>
                        <span className="text-meta tabular-nums text-tertiary">{models.length}</span>
                        {!quickRoles && activeProviderFilter === null ? <CheckIcon aria-hidden className="text-primary-text" /> : null}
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
                            <ProviderLogo model="" provider={provider.id} className="size-5" />
                            <span className="min-w-0 flex-1 truncate">{provider.label}</span>
                            <span className="text-meta tabular-nums text-tertiary">{provider.count}</span>
                            {selectedProvider ? <CheckIcon aria-hidden className="text-primary-text" /> : null}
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
                        : `${FILTER_CHIP} bg-card text-foreground`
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
                            ? `${FILTER_CHIP} bg-primary-tint text-primary-text`
                            : `${FILTER_CHIP} bg-card text-foreground`
                        }
                      />
                    }
                  >
                    <ArrowUpDownIcon aria-hidden className="size-3.5 shrink-0" />
                    <span>{MODEL_SORT_LABELS[activeSort]}</span>
                    <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 opacity-70" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" side="bottom" sideOffset={6} className="w-44">
                    {sorts.map((option) => {
                      const Icon = SORT_ICON[option];
                      return (
                        <DropdownMenuItem
                          key={option}
                          data-testid={`model-sort-${option}`}
                          onClick={() => setSort(option)}
                        >
                          <Icon aria-hidden strokeWidth={1.75} />
                          <span className="flex-1">{MODEL_SORT_LABELS[option]}</span>
                          {activeSort === option ? <CheckIcon aria-hidden className="text-primary-text" /> : null}
                        </DropdownMenuItem>
                      );
                    })}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : undefined}
      footer={footer}
    >
      <div ref={listRef} className="space-y-6" aria-label="Available models" style={heldHeight !== null ? { minHeight: heldHeight } : undefined}>
        {notice}
        {body}
        {!loading && models.length > 0 ? (
          <RowGroup plain>
            <Row
              leading={<PlusIcon aria-hidden />}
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
    sessionSpeeds?: boolean;
    value: DraftModelChoice | null;
    onChange: (choice: DraftModelChoice) => void;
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
    ? "Sign in to a provider first"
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
      No models
    </Notice>
  );
}

function DraftModelPicker({
  open,
  onOpenChange,
  catalogue,
  sessionSpeeds,
  value,
  onChange,
}: { open: boolean; onOpenChange: (open: boolean) => void } & DraftProps["draft"]) {
  const selectedKey = value ? modelKey(value.model) : null;
  const selected = useMemo(() => catalogue.models.find((model) => modelKey(model) === selectedKey), [catalogue.models, selectedKey]);
  const choices = sessionSpeeds ? readModelSpeedChoices(selected?.speedChoices) : undefined;
  const speed = compatibleDraftSpeed(selected, value?.speed) ?? null;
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
        const speed = sessionSpeeds ? compatibleDraftSpeed(model, value?.speed) : undefined;
        onChange({ model, thinkingLevel: levelAfterModelSwitch(model, value?.thinkingLevel), speed });
        if (!sessionSpeeds || !readModelSpeedChoices(model.speedChoices)?.some((choice) => choice !== "std")) onOpenChange(false);
      }}
      onSelectLevel={(level) => { if (selected) onChange({ model: selected, thinkingLevel: level, speed: speed ?? undefined }); }}
      trailingFooter={selected && value && choices?.some((choice) => choice !== "std") ? (
        <ModelSpeedMenu
          state={{ provider: selected.provider, modelId: selected.id, choices, active: speed, configured: speed }}
          disabled={false}
          unsetLabel="Speed"
          onSelect={(change) => {
            if ("speed" in change) {
              haptic("selection");
              onChange({ model: selected, thinkingLevel: value.thinkingLevel, speed: change.speed });
            }
          }}
        />
      ) : null}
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

function useNativePicker(sessionPath: string | null, open: boolean, token: string, hint: SessionModel) {
  const enabled = open && use(ScreenActivityContext);
  const visit = useMemo(() => ({ sessionPath, token, enabled }), [sessionPath, token, enabled]);
  // The first list belongs to this opening. A background read (even one
  // still waiting for prices) replaces the shared cache for the next one.
  const opening = useMemo(() => {
    if (!visit.enabled) return;
    return warmPicker(visit.token, hint);
  }, [visit]);
  const [search, setSearch] = useState<{ visit: PickerVisit; value: string }>();
  const [revision, refresh] = useState(0);
  const [read, setRead] = useState<PickerRead>();
  const catalogue = useRef<{ visit: PickerVisit; models: Promise<ModelInfo[] | null>; byKey?: ReadonlyMap<string, ModelInfo> } | null>(null);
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
      if (!requested) seedResource(visit.token, resourceKeys.modelPicker(), data, { persist: true });
      // One catalogue metadata read per visit, shared by every search in it.
      // It is not tied to this request's signal: a keystroke that supersedes
      // this read must reuse it, not start another. It starts only after the
      // native picker answered, so a daemon without one (where
      // useModelCatalogue reads the catalogue) is not asked twice.
      if (catalogue.current?.visit !== visit) {
        const models = api.getAvailableModels(path).then((list) => {
          if (list.length > 0 && readPairingToken() === visit.token) {
            rememberContextWindows(list);
            seedResource(visit.token, resourceKeys.models(), list, { persist: true });
          }
          return list;
        }, () => null);
        catalogue.current = { visit, models };
      }
      const shared = catalogue.current;
      if (!shared.byKey) {
        const models = (await shared.models) ?? (await api.getAvailableModels(path, controller.signal));
        if (!currentRequest()) return data;
        shared.byKey ??= new Map(models.map((model) => [modelKey(model), model]));
      }
      const { byKey } = shared;
      const rows = data.rows.map((row) => {
        const model = byKey.get(modelKey(row.model));
        return model ? { ...row, model } : row;
      });
      // A recent model in the last chat can fall beyond this chat's first
      // 200. Dropping its button during a press selects the model below it.
      // Keep only choices confirmed by this project's full catalogue, not
      // the previous owner's roles or context warnings. Searches stand alone.
      if (!requested && opening && rows.length < data.total) {
        const included = new Set(rows.map((row) => modelKey(row.model)));
        for (const row of opening.rows.slice(0, opening.recent)) {
          if (rows.length === data.total) break;
          const key = modelKey(row.model);
          const model = byKey.get(key);
          if (!model || included.has(key)) continue;
          rows.push({ model, current: false, overContext: false });
          included.add(key);
        }
      }
      return { ...data, rows };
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
  }, [visit, requested, revision, unsupported, opening]);

  return {
    visit,
    warm: unsupported ? undefined : opening,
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

/**
 * What the sheet shows until the chat's own omp answers: the last answer any
 * chat got, marked with this chat's model, or the plain catalogue when there
 * has been none.
 *
 * Two running chats can have different recent lists. The first paint sets
 * the order for this visit, not which models are available or checked.
 */
function warmPicker(token: string, hint: SessionModel): NativeModelPicker | undefined {
  const catalogue = peekResource<ModelInfo[]>(token, resourceKeys.models())?.data ?? EMPTY_CATALOGUE.models;
  const last = peekResource<NativeModelPicker>(token, resourceKeys.modelPicker())?.data;
  let rows: readonly ModelPickerRow[];
  let recent: number;
  if (last) {
    const byKey = new Map(catalogue.map((model) => [modelKey(model), model]));
    rows = last.rows.map((row) => ({ ...row, model: byKey.get(modelKey(row.model)) ?? row.model }));
    recent = last.recent;
  } else {
    const used = peekResource<string[]>(token, resourceKeys.recentModels())?.data ?? recentKeys();
    const rank = new Map(used.map((key, index) => [key, index]));
    const [first, rest]: [ModelInfo[], ModelInfo[]] = [[], []];
    for (const model of catalogue) (rank.has(modelKey(model)) ? first : rest).push(model);
    first.sort((a, b) => rank.get(modelKey(a))! - rank.get(modelKey(b))!);
    rows = [...first, ...rest].map((model) => ({ model, overContext: false, current: false }));
    recent = first.length;
  }
  if (rows.length === 0) return undefined;
  const id = hint.model?.slice(hint.model.lastIndexOf("/") + 1);
  const matches = rows.filter((row) => isCurrent(row.model, hint));
  const current = matches.find((row) => row.model.id === id) ?? matches[0];
  return {
    // Reasoning and window warnings belong to the chat that asked last time.
    rows: rows.map((row) => ({ ...row, thinkingLevel: undefined, overContext: false, current: row === current })),
    recent,
    total: last?.total ?? rows.length,
  };
}

function SessionModelPicker({ open, onOpenChange, sessionPath, currentModelHint, sessionModelHint, onStateChanged, onChanged }: { open: boolean; onOpenChange: (open: boolean) => void } & SessionProps) {
  const token = readPairingToken();
  const native = useNativePicker(sessionPath, open, token, { model: currentModelHint ?? undefined, ...sessionModelHint });
  const { warm } = native;
  const catalogue = useModelCatalogue(sessionPath, open && native.unsupported);
  const load = native.unsupported ? catalogue : native;
  const nativeModels = useMemo(() => native.data?.rows.map((row) => row.model), [native.data]);
  const warmModels = useMemo(() => warm?.rows.map((row) => row.model), [warm]);
  const models = nativeModels ?? (native.unsupported ? catalogue.models : warmModels ?? EMPTY_CATALOGUE.models);
  const recent = native.unsupported ? catalogue.recent : EMPTY_CATALOGUE.recent;
  const sheetLoading = load.loading && models.length === 0;
  const [current, setCurrent] = useState<SessionModel>({});
  const [ownerLevels, setOwnerLevels] = useState<ModelLevels>();
  const [ownerSpeed, setOwnerSpeed] = useState<{ visit: PickerVisit; state: ModelSpeedState }>();
  const [busy, setBusy] = useState<"model" | "speed" | null>(null);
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
    setBusy(null);
  }, []);
  useLayoutEffect(() => {
    cancelMutation();
    return cancelMutation;
  }, [open, native.visit, cancelMutation]);

  // Start every opening from what the chat already shows. Doing this only once
  // omp had answered also erased the error of a choice made before then.
  useLayoutEffect(() => {
    if (!open || !sessionPath) return;
    const hint = propsRef.current;
    setCurrent({ model: hint.currentModelHint ?? undefined, ...hint.sessionModelHint });
    setError(null);
    setOwnedByState(false);
    setOwnerLevels(undefined);
    setOwnerSpeed(undefined);
  }, [open, sessionPath, token, native.visit]);

  useEffect(() => {
    if (!open || !sessionPath || !native.ready) return;
    let cancelled = false;
    // A change made from this sheet is newer than a read still in flight.
    const epoch = mutationEpoch.current;
    const api = new DaemonApi(token);
    void api.getState(sessionPath, { peek: true }).then((state) => {
      if (cancelled || mutationEpoch.current !== epoch || token !== readPairingToken()) return;
      const parsed = parsePassiveSessionModel(state, propsRef.current.sessionModelHint ?? undefined);
      setOwnerLevels(modelLevels(state, parsed));
      const speed = reportedModelSpeed(state);
      if (speed) setOwnerSpeed({ visit: native.visit, state: speed });
      setCurrent((previous) => ({
        ...previous,
        ...(parsed.ctxPercent !== undefined ? { measuredContext: undefined } : {}),
        ...parsed,
      }));
      // A file snapshot stays file-owned in the store, so it never freezes a
      // value as live that a later file read (or the owner) should still refresh.
      propsRef.current.onStateChanged?.(parsed, state.source === "file" ? "file" : "live");
    }).catch((e: unknown) => {
      if (!cancelled && mutationEpoch.current === epoch && isOwnershipError(e)) setOwnedByState(true);
    });
    return () => { cancelled = true; };
    // An explicit native picker request can wake a cold child; wait for that
    // before reading the owner's selectors, so a file peek cannot hide Auto.
  }, [open, sessionPath, token, native.ready, native.visit]);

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
    if (warm) return warm.rows.find((row) => row.current)?.model;
    const models = catalogue.models;
    const exact = models.find((model) => !!current.model && isCurrent(model, current) && model.id.toLowerCase() === current.model.slice(current.model.lastIndexOf("/") + 1).toLowerCase());
    return exact ?? models.find((model) => isCurrent(model, current));
  }, [catalogue.models, current, native.data, warm]);
  const liveLevels = ownerLevels?.model === current.model && ownerLevels?.provider === current.provider
    ? ownerLevels?.levels : undefined;
  const currentRow = native.data?.rows.find((row) => row.current && !row.role);
  const owned = ownedByState || isOwnershipError(load.error);
  const unavailable = busy === "model" || sheetLoading || owned || !sessionPath || Boolean(native.data && load.error);
  const speed = ownerSpeed?.visit === native.visit &&
    ownerSpeed.state.provider === current.provider && ownerSpeed.state.modelId === current.model
    ? ownerSpeed.state : undefined;

  // `proven` is what the acknowledgement alone establishes. The level omp ended
  // up with (it can clear or clamp the one asked for) is its own to report, so
  // the result written is the owner's answer over `proven` (settleSessionChange).
  async function mutate(action: (api: DaemonApi, path: string) => Promise<void | ModelSpeedState>, proven: Partial<SessionModel> | null, what: string): Promise<void> {
    if (!sessionPath || !propsRef.current.open || unavailable || mutationPending.current) return;
    const path = sessionPath;
    mutationPending.current = true;
    const epoch = ++mutationEpoch.current;
    const isCurrentMutation = () => mutationEpoch.current === epoch && propsRef.current.open &&
      propsRef.current.sessionPath === path && token === readPairingToken();
    const api = new DaemonApi(token);
    setBusy(proven ? "model" : "speed");
    setError(null);
    try {
      const acknowledgedSpeed = await action(api, path);
      // An old chat or a closed/reopened picker cannot own this completion.
      if (!isCurrentMutation()) return;
      if (!proven) {
        // Only the speed RPC (the one mutation without a proven model state)
        // returns the owner's confirmed state. Reading a new snapshot and
        // invalidating the catalogue here collapsed the search results even
        // though neither the model nor its thinking changed.
        if (acknowledgedSpeed) setOwnerSpeed({ visit: native.visit, state: acknowledgedSpeed });
        return;
      }
      let observed: SessionState | undefined;
      const settled = await settleSessionChange({
        getState: async (path, options) => {
          observed = await api.getState(path, options);
          return observed;
        },
      }, path, proven, propsRef.current.sessionModelHint);
      if (!isCurrentMutation()) return;
      setOwnerLevels(modelLevels(observed, { ...current, ...settled }));
      const speed = observed?.source !== "file" ? reportedModelSpeed(observed) : undefined;
      setOwnerSpeed(speed ? { visit: native.visit, state: speed } : undefined);
      if (native.data) native.retry();
      setCurrent((previous) => ({
        ...previous,
        ...(proven.model ? { ctxPercent: undefined, contextWindow: undefined, measuredContext: undefined } : {}),
        ...settled,
      }));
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
      if (isCurrentMutation()) { mutationPending.current = false; setBusy(null); }
    }
  }

  const catalogueError = load.error !== null && !owned ? humanizeDaemonError(load.error) : null;
  const fallback = current.modelFallback;
  const notice = (
    <>
      {owned ? (
        <Notice tone="info" action={errorRecoveryAction("session_owned_by_terminal")}>Open on your computer</Notice>
      ) : error || catalogueError && models.length > 0 ? (
        <Notice tone="danger" title={catalogueError && !error ? "Couldn’t load models" : `Couldn’t change the ${errorWhat}`} action={errorRecoveryAction(error ?? load.error) ?? (catalogueError ? { label: "Retry", icon: RotateCwIcon, onClick: load.retry } : undefined)}>{error ? humanizeDaemonError(error) : catalogueError}</Notice>
      ) : null}
      {fallback ? (
        <Notice tone="info" title="Using another model" testId="model-fallback">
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
      recent={recent}
      native={native.data}
      warm={warm}
      // From the first keystroke: a search typed before omp answered used to
      // sit in a separate field that its answer then replaced with a blank one.
      search={native.unsupported ? undefined : native}
      loading={sheetLoading}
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
      usage={current.ctxPercent == null ? undefined : {
        percent: current.ctxPercent,
        windowTokens: current.measuredContext?.window ?? current.contextWindow,
        usedTokens: current.measuredContext?.used,
      }}
      trailingFooter={speed ? (
        <ModelSpeedMenu state={speed} disabled={unavailable} pending={busy === "speed"} onSelect={(change) => {
          haptic("selection");
          void mutate((api, path) => api.setModelSpeed(path, speed, change), null, "model speed");
        }} />
      ) : null}
    />
  );
}
