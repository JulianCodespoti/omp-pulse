import { useCallback, useId, useMemo, useRef, useState } from "react";
import { ChevronRightIcon, ChevronsUpDownIcon, PlusIcon, RotateCcwIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuChoice, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { readPairingToken } from "../../platform/browser-storage";
import { haptic } from "../../platform/haptic";
import { fetchOmpConfigConditional, writeOmpConfig, type OmpJson, type OmpSetting } from "../../runtime/omp-admin";
import { mutateResourceOptimistic, resourceKeys } from "../../runtime/resource-cache";
import { thinkingButtonLabel } from "../sessions/thinking-levels";
import { EmptyState } from "../ui/EmptyState";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup } from "../ui/Row";
import { SearchField } from "../ui/SearchField";
import { BottomSheet, SheetFooter } from "../ui/Sheet";
import { OmpReadOnly, OmpSettingsState, useCachedOmpSettingsData, type OmpSettingsPageProps } from "./omp-settings-data";

/** Settings owned by dedicated Pulse screens (Compaction sheet, Agents & roles). */
const DEDICATED_SURFACE_KEYS = new Set(["compaction.enabled", "modelRoles"]);

type TabId =
  | "model"
  | "interaction"
  | "context"
  | "memory"
  | "files"
  | "shell"
  | "tools"
  | "tasks"
  | "providers"
  | "appearance";

type ActiveTab = "modified" | TabId;

interface TabMeta {
  id: TabId;
  label: string;
  desktopNote?: string;
}

const TABS: readonly TabMeta[] = [
  { id: "model", label: "Model" },
  { id: "interaction", label: "Interaction" },
  { id: "context", label: "Context" },
  { id: "memory", label: "Memory" },
  { id: "files", label: "Files" },
  { id: "shell", label: "Shell" },
  { id: "tools", label: "Tools" },
  { id: "tasks", label: "Tasks" },
  { id: "providers", label: "Providers" },
  {
    id: "appearance",
    label: "TUI",
    desktopNote: "Terminal theme, composer and status line for desktop omp / Tern.",
  },
];

const TAB_BY_ID = new Map<string, TabMeta>(TABS.map((tab) => [tab.id, tab]));

const COMPACT_GROUPS = [
  { title: "Defaults", matches: (key: string) => key === "defaultThinkingLevel" || key === "session.warnCost" || key === "session.maxCost", includesCompaction: true },
  { title: "Models & providers", matches: (key: string) => key === "enabledModels" || key.startsWith("providers.") || key.startsWith("tier."), includesCompaction: false },
  { title: "Behaviour", matches: (key: string) => key.startsWith("retry.") || key.startsWith("edit."), includesCompaction: false },
];

const MAX_SEARCH_RESULTS = 80;

const ENUM_LABELS: Record<string, string> = {
  off: "Off",
  on: "On",
  none: "None",
  auto: "Auto",
  default: "Default",
  inherit: "Inherit",
  unset: "Ask",
  yes: "Yes",
  no: "No",
  streaming: "Streaming",
  idle: "Idle",
  keepalive: "Keep alive",
  compact: "Compact",
  flex: "Flex",
  scale: "Scale",
  priority: "Priority",
  ultrafast: "Ultrafast",
  replace: "Replace",
  patch: "Patch",
  hashline: "Hashline",
  apply_patch: "Apply patch",
  sloppy: "Sloppy",
  magic: "Magic",
  full: "Full",
  reduced: "Reduced",
  minimal: "Minimal",
  custom: "Custom",
  detailed: "Detailed",
  concise: "Concise",
  hidden: "Hidden",
  embedded: "Embedded",
  annotated: "Annotated",
  percentage: "Percentage",
  pipe: "Pipe",
  slash: "Slash",
  block: "Block",
  ascii: "ASCII",
  unicode: "Unicode",
  nerd: "Nerd Font",
};

function inferTab(setting: OmpSetting): TabId {
  if (setting.schema.tab && TAB_BY_ID.has(setting.schema.tab)) {
    return setting.schema.tab as TabId;
  }
  const { key } = setting;
  if (key.startsWith("compaction.") || key.startsWith("branchSummary.")) return "context";
  if (key.startsWith("providers.") || key.startsWith("tier.") || key.startsWith("usage.") || key.startsWith("speech.") || key.startsWith("tts.")) return "providers";
  if (key.startsWith("edit.") || key.startsWith("read.") || key.startsWith("lsp.") || key.startsWith("git.") || key.startsWith("images.")) return "files";
  if (key.startsWith("bash.") || key.startsWith("eval.") || key.startsWith("shellMinimizer.")) return "shell";
  if (key.startsWith("memories.") || key.startsWith("mnemopi.") || key.startsWith("hindsight.") || key.startsWith("sharpshooter.")) return "memory";
  if (key.startsWith("task.") || key.startsWith("worktree.")) return "tasks";
  if (key.startsWith("tools.") || key.startsWith("skills.") || key.startsWith("mcp.") || key.startsWith("browser.") || key.startsWith("searxng.") || key.startsWith("todo.") || key.startsWith("ttsr.") || key.startsWith("commit.") || key === "disabledExtensions") return "tools";
  if (key.startsWith("theme.") || key.startsWith("statusLine.") || key.startsWith("composer.") || key.startsWith("tui.") || key.startsWith("display.") || key === "symbolPreset" || key === "colorBlindMode") return "appearance";
  if (key.startsWith("input.") || key.startsWith("magicKeywords.") || key.startsWith("startup.") || key.startsWith("stt.") || key.startsWith("spotlight.")) return "interaction";
  return "model";
}

function formatEnumLabel(key: string, value: string): string {
  if (key === "defaultThinkingLevel" || key === "task.maxEffort") return thinkingButtonLabel(value);
  return ENUM_LABELS[value] ?? value.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function formatSettingSummary(setting: OmpSetting): string {
  const { key, value, schema } = setting;
  if (value === null || value === undefined) return "Not set";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (schema.type === "enum" && typeof value === "string") return formatEnumLabel(key, value);
  if (schema.type === "number" && typeof value === "number") {
    if (schema.unit === "USD") {
      return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
    }
    if (schema.unit === "%") return `${value}%`;
    if (schema.unit === "ms") {
      if (value === 0) return "No limit";
      return value >= 1000 && value % 1000 === 0 ? `${value / 1000}s` : `${value} ms`;
    }
    if (schema.unit === "attempts") return value === 0 ? "Off" : `${value}`;
    return schema.unit ? `${value} ${schema.unit}` : String(value);
  }
  if (schema.type === "string[]" && Array.isArray(value)) {
    if (value.length === 0) return key === "enabledModels" ? "All" : "None";
    return value.length === 1 ? String(value[0]) : `${value.length} items`;
  }
  if (schema.type === "record" && typeof value === "object" && !Array.isArray(value)) {
    const count = Object.keys(value).length;
    return count === 0 ? "None" : count === 1 ? "1 entry" : `${count} entries`;
  }
  return String(value) || "Not set";
}

function draftText(setting: OmpSetting): string {
  const { value, schema } = setting;
  if (value === null || value === undefined) return "";
  if (schema.type === "record") return JSON.stringify(value, null, 2);
  if (Array.isArray(value)) return value.join("\n");
  return String(value);
}

type ParsedDraft = { value: OmpJson } | { error: string };

function parseDraft(draft: string, schema: OmpSetting["schema"]): ParsedDraft {
  switch (schema.type) {
    case "enum":
      return schema.enum?.includes(draft) ? { value: draft } : { error: "Choose one of the available options." };
    case "string":
      return { value: draft };
    case "number": {
      const value = Number(draft);
      return draft.trim() && Number.isFinite(value) && (schema.min === undefined || value >= schema.min)
        && (schema.max === undefined || value <= schema.max)
        ? { value }
        : { error: "Enter a number within the allowed range." };
    }
    case "string[]":
      return { value: draft.split("\n").map((item) => item.trim()).filter(Boolean) };
    case "record": {
      try {
        const value: OmpJson = JSON.parse(draft);
        if (value !== null && typeof value === "object" && !Array.isArray(value)) return { value };
      } catch {
        // Partly edited JSON is not valid yet.
      }
      return { error: "Enter a JSON object." };
    }
    case "boolean":
      return { value: draft === "true" };
  }
}

function groupBySection(items: readonly OmpSetting[]): { title: string; items: OmpSetting[] }[] {
  const groups = new Map<string, OmpSetting[]>();
  for (const item of items) {
    const title = item.schema.group?.trim() || "General";
    const list = groups.get(title);
    if (list) list.push(item);
    else groups.set(title, [item]);
  }
  return Array.from(groups, ([title, grouped]) => ({ title, items: grouped }));
}

function matchesQuery(setting: OmpSetting, tokens: readonly string[]): boolean {
  const haystack = `${setting.schema.label} ${setting.key} ${setting.schema.group ?? ""} ${setting.schema.tab ?? ""} ${setting.schema.description}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

/**
 * Clean, single-screen omp settings with a sticky top tab bar, uniform
 * single-line rows (zero inline paragraph walls), crisp white value emphasis
 * for customised overrides, and one-tap revert. Tapping a setting opens its
 * description and editor sheet.
 */
export function OmpSettingsPage({ api, cwd, canManage, onCompaction, onAgents }: OmpSettingsPageProps & {
  onCompaction: () => void;
  onAgents?: () => void;
}) {
  const token = readPairingToken();
  const cacheKey = resourceKeys.ompConfig(cwd);
  const read = useCallback(
    (signal: AbortSignal, etag?: string) => fetchOmpConfigConditional(api, cwd, signal, etag),
    [api, cwd],
  );
  const { load, reload } = useCachedOmpSettingsData(cacheKey, read, { persist: !cwd });
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [activeTab, setActiveTab] = useState<ActiveTab>("model");
  const topRef = useRef<HTMLDivElement | null>(null);

  const selectTab = useCallback((tab: ActiveTab) => {
    haptic("selection");
    setActiveTab(tab);
    const scroller = topRef.current?.closest(".overflow-y-auto");
    if (scroller && scroller.scrollTop > 0) {
      scroller.scrollTop = 0;
    }
  }, []);

  const applySetting = useCallback(async (key: string, change: { value: OmpJson } | { reset: true }): Promise<OmpSetting> => {
    setPendingKey(key);
    setInlineError(null);
    try {
      const saved = await mutateResourceOptimistic<{ ok: true; settings: OmpSetting[] }, { ok: true; setting: OmpSetting }>(
        token,
        cacheKey,
        (current) => ({
          ...current,
          settings: current.settings.map((item) => {
            if (item.key !== key) return item;
            if ("value" in change) {
              return { ...item, value: change.value, source: "global" as const };
            }
            return { ...item, source: "default" as const };
          }),
        }),
        () => writeOmpConfig(api, { key, scope: "global", ...change }),
        {
          persist: !cwd,
          onSuccess: (current, result) => ({
            ...current,
            settings: current.settings.map((item) => (item.key === key ? result.setting : item)),
          }),
        },
      );
      return saved.setting;
    } finally {
      setPendingKey(null);
    }
  }, [api, cacheKey, cwd, token]);

  const inlineChange = useCallback((key: string, change: { value: OmpJson } | { reset: true }) => {
    void applySetting(key, change).catch((cause: unknown) => {
      setInlineError(humanizeDaemonError(cause));
    });
  }, [applySetting]);

  return (
    <div ref={topRef} className="flex min-w-0 flex-col gap-5" data-testid="omp-settings-page">
      {!canManage ? <OmpReadOnly subject="omp settings" /> : null}
      {inlineError ? <Notice tone="danger" onDismiss={() => setInlineError(null)}>{inlineError}</Notice> : null}
      <OmpSettingsState load={load} reload={reload} loadingLabel="Loading omp settings">
        {({ settings }) => (
          <OmpSettingsContent
            settings={settings}
            canManage={canManage}
            pendingKey={pendingKey}
            editingKey={editingKey}
            query={query}
            activeTab={activeTab}
            onQueryChange={setQuery}
            onSelectTab={selectTab}
            onInlineChange={inlineChange}
            onEdit={setEditingKey}
            onSave={applySetting}
            onCompaction={onCompaction}
            onAgents={onAgents}
          />
        )}
      </OmpSettingsState>
    </div>
  );
}

function OmpSettingsContent({
  settings,
  canManage,
  pendingKey,
  editingKey,
  query,
  activeTab,
  onQueryChange,
  onSelectTab,
  onInlineChange,
  onEdit,
  onSave,
  onCompaction,
  onAgents,
}: {
  settings: OmpSetting[];
  canManage: boolean;
  pendingKey: string | null;
  editingKey: string | null;
  query: string;
  activeTab: ActiveTab;
  onQueryChange: (value: string) => void;
  onSelectTab: (tab: ActiveTab) => void;
  onInlineChange: (key: string, change: { value: OmpJson } | { reset: true }) => void;
  onEdit: (key: string | null) => void;
  onSave: (key: string, change: { value: OmpJson } | { reset: true }) => Promise<OmpSetting>;
  onCompaction: () => void;
  onAgents?: () => void;
}) {
  const visibleSettings = useMemo(
    () => settings.filter((item) => !DEDICATED_SURFACE_KEYS.has(item.key)),
    [settings],
  );
  const fullCatalog = visibleSettings.length > 25;

  const byTab = useMemo(() => {
    const map = new Map<TabId, OmpSetting[]>();
    for (const tab of TABS) map.set(tab.id, []);
    for (const item of visibleSettings) {
      map.get(inferTab(item))!.push(item);
    }
    return map;
  }, [visibleSettings]);

  const modifiedSettings = useMemo(
    () => visibleSettings.filter((item) => item.source !== "default"),
    [visibleSettings],
  );

  const searchTokens = useMemo(
    () => query.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [query],
  );
  const searching = searchTokens.length > 0;

  const searchMatches = useMemo(() => {
    if (!searching) return [];
    return visibleSettings.filter((item) => matchesQuery(item, searchTokens));
  }, [searching, visibleSettings, searchTokens]);

  const editing = editingKey ? settings.find((item) => item.key === editingKey) ?? null : null;

  // Compact mode for small/minimal settings payloads (older omp or focused unit test fixtures).
  if (!fullCatalog && !searching) {
    const compactRows = COMPACT_GROUPS.map(({ title, matches, includesCompaction }) => ({
      title,
      includesCompaction,
      rows: visibleSettings.filter(({ key }) => matches(key)),
    })).filter(({ rows, includesCompaction }) => rows.length > 0 || includesCompaction);
    const matchedKeys = new Set(compactRows.flatMap((g) => g.rows.map((r) => r.key)));
    const otherRows = visibleSettings.filter((item) => !matchedKeys.has(item.key));

    return (
      <>
        {visibleSettings.length > 6 ? (
          <SearchField
            value={query}
            onChange={onQueryChange}
            placeholder="Search settings"
            ariaLabel="Search omp settings"
            testId="omp-settings-search"
          />
        ) : null}
        {compactRows.map(({ title, rows, includesCompaction }) => (
          <RowGroup inset key={title} title={title}>
            {rows.map((setting) => (
              <SettingRow
                key={setting.key}
                setting={setting}
                canManage={canManage}
                busy={pendingKey === setting.key}
                onInlineChange={(change) => onInlineChange(setting.key, change)}
                onEdit={() => onEdit(setting.key)}
              />
            ))}
            {includesCompaction ? (
              <Row
                title="Compaction"
                chevron
                onClick={onCompaction}
                testId="omp-settings-compaction"
              />
            ) : null}
          </RowGroup>
        ))}
        {otherRows.length > 0 ? (
          <RowGroup inset title="More">
            {otherRows.map((setting) => (
              <SettingRow
                key={setting.key}
                setting={setting}
                canManage={canManage}
                busy={pendingKey === setting.key}
                onInlineChange={(change) => onInlineChange(setting.key, change)}
                onEdit={() => onEdit(setting.key)}
              />
            ))}
          </RowGroup>
        ) : null}
        {editing ? (
          <SettingEditSheet
            key={editing.key}
            setting={editing}
            canManage={canManage}
            onSave={(change) => onSave(editing.key, change)}
            onClose={() => onEdit(null)}
          />
        ) : null}
      </>
    );
  }

  const resolvedTab: ActiveTab =
    activeTab === "modified" && modifiedSettings.length === 0
      ? "model"
      : activeTab !== "modified" && (byTab.get(activeTab)?.length ?? 0) === 0
        ? (TABS.find((t) => (byTab.get(t.id)?.length ?? 0) > 0)?.id ?? "model")
        : activeTab;
  const currentTabMeta = resolvedTab === "modified" ? null : TAB_BY_ID.get(resolvedTab) ?? null;

  return (
    <>
      {/* Sticky header: quiet search field + clean underline tab bar */}
      <div className="sticky top-0 z-10 -mx-4 -mt-2 flex flex-col gap-1.5 bg-background/95 pt-2 backdrop-blur-md">
        <div className="px-4">
          <SearchField
            value={query}
            onChange={onQueryChange}
            placeholder="Search settings"
            ariaLabel="Search omp settings"
            testId="omp-settings-search"
          />
        </div>

        {!searching ? (
          <div className="relative border-b border-border-subtle">
            <div
              role="tablist"
              aria-label="omp setting sections"
              data-testid="omp-settings-tabs"
              className="no-scrollbar flex items-center gap-1 overflow-x-auto pl-3 pr-8"
            >
              {modifiedSettings.length > 0 ? (
                <TabButton
                  label="Customised"
                  count={modifiedSettings.length}
                  selected={resolvedTab === "modified"}
                  testId="omp-settings-tab-modified"
                  onClick={() => onSelectTab("modified")}
                />
              ) : null}
              {TABS.map((tab) => {
                const list = byTab.get(tab.id) ?? [];
                if (list.length === 0) return null;
                return (
                  <TabButton
                    key={tab.id}
                    label={tab.label}
                    selected={resolvedTab === tab.id}
                    testId={`omp-settings-tab-${tab.id}`}
                    onClick={() => onSelectTab(tab.id)}
                  />
                );
              })}
            </div>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-background to-transparent"
            />
          </div>
        ) : null}
      </div>

      {searching ? (
        searchMatches.length === 0 ? (
          <EmptyState
            icon={<SlidersHorizontalIcon aria-hidden />}
            title="No matching settings"
            description={`Nothing matched “${query.trim()}”.`}
          />
        ) : (
          <div className="flex min-w-0 flex-col gap-5" data-testid="omp-settings-search-results">
            <p className="px-1 text-meta text-muted-foreground tabular-nums">
              {searchMatches.length > MAX_SEARCH_RESULTS
                ? `Showing ${MAX_SEARCH_RESULTS} of ${searchMatches.length} matches`
                : `${searchMatches.length} ${searchMatches.length === 1 ? "match" : "matches"}`}
            </p>
            {TABS.map((tab) => {
              const items = searchMatches.slice(0, MAX_SEARCH_RESULTS).filter((item) => inferTab(item) === tab.id);
              if (items.length === 0) return null;
              return (
                <RowGroup inset key={tab.id} title={tab.label}>
                  {items.map((setting) => (
                    <SettingRow
                      key={setting.key}
                      setting={setting}
                      canManage={canManage}
                      busy={pendingKey === setting.key}
                      onInlineChange={(change) => onInlineChange(setting.key, change)}
                      onEdit={() => onEdit(setting.key)}
                    />
                  ))}
                </RowGroup>
              );
            })}
          </div>
        )
      ) : resolvedTab === "modified" ? (
        <div className="flex min-w-0 flex-col gap-5" data-testid="omp-settings-section-modified">
          {TABS.map((tab) => {
            const items = modifiedSettings.filter((item) => inferTab(item) === tab.id);
            if (items.length === 0) return null;
            return (
              <RowGroup inset key={tab.id} title={tab.label}>
                {items.map((setting) => (
                  <SettingRow
                    key={setting.key}
                    setting={setting}
                    canManage={canManage}
                    busy={pendingKey === setting.key}
                    onInlineChange={(change) => onInlineChange(setting.key, change)}
                    onEdit={() => onEdit(setting.key)}
                  />
                ))}
              </RowGroup>
            );
          })}
        </div>
      ) : currentTabMeta ? (
        <div className="flex min-w-0 flex-col gap-5" data-testid={`omp-settings-section-${currentTabMeta.id}`}>
          {currentTabMeta.desktopNote ? (
            <p className="px-1 text-meta text-muted-foreground">{currentTabMeta.desktopNote}</p>
          ) : null}

          {currentTabMeta.id === "context" ? (
            <RowGroup inset title="Presets">
              <Row
                title="Compaction"
                chevron
                onClick={onCompaction}
                testId="omp-settings-compaction"
              />
            </RowGroup>
          ) : null}

          {currentTabMeta.id === "model" && onAgents ? (
            <RowGroup inset title="Roles">
              <Row
                title="Agents & model roles"
                chevron
                onClick={onAgents}
                testId="omp-settings-agents"
              />
            </RowGroup>
          ) : null}

          {groupBySection(byTab.get(currentTabMeta.id) ?? []).map(({ title, items }) => (
            <RowGroup inset key={title} title={title}>
              {items.map((setting) => (
                <SettingRow
                  key={setting.key}
                  setting={setting}
                  canManage={canManage}
                  busy={pendingKey === setting.key}
                  onInlineChange={(change) => onInlineChange(setting.key, change)}
                  onEdit={() => onEdit(setting.key)}
                />
              ))}
            </RowGroup>
          ))}
        </div>
      ) : null}

      {editing ? (
        <SettingEditSheet
          key={editing.key}
          setting={editing}
          canManage={canManage}
          onSave={(change) => onSave(editing.key, change)}
          onClose={() => onEdit(null)}
        />
      ) : null}
    </>
  );
}

function TabButton({
  label,
  count,
  selected,
  testId,
  onClick,
}: {
  label: string;
  count?: number;
  selected: boolean;
  testId: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "relative inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap px-2.5 text-ui outline-none transition-colors [-webkit-tap-highlight-color:transparent] focus-visible:text-foreground",
        selected ? "font-medium text-foreground" : "text-muted-foreground active:text-foreground",
      )}
    >
      <span>{label}</span>
      {count !== undefined ? (
        <span
          className={cn(
            "text-meta tabular-nums",
            selected ? "text-foreground/75" : "text-tertiary",
          )}
        >
          {count}
        </span>
      ) : null}
      {selected ? (
        <span
          aria-hidden
          className="absolute inset-x-2 bottom-0 h-[2px] rounded-full bg-foreground"
        />
      ) : null}
    </button>
  );
}

function InlineResetButton({
  label,
  settingKey,
  disabled,
  onReset,
}: {
  label: string;
  settingKey: string;
  disabled: boolean;
  onReset: () => void;
}) {
  return (
    <span className="flex shrink-0 items-center pr-2">
      <span aria-hidden className="mr-1 h-4 w-px bg-border-subtle" />
      <button
        type="button"
        data-testid={`omp-setting-reset-${settingKey}`}
        aria-label={`Reset ${label} to default`}
        title="Reset to default"
        disabled={disabled}
        onClick={onReset}
        className="relative flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors after:absolute after:-inset-1.5 after:content-[''] active:bg-surface-2 active:text-foreground disabled:opacity-45"
      >
        <RotateCcwIcon aria-hidden className="size-3.5" />
      </button>
    </span>
  );
}

/**
 * Uniform single-line setting row.
 *
 * - Default values whisper in muted-foreground; customised values sit in crisp
 *   foreground with a quiet inline revert icon (`↺`) on the far right.
 * - No inline paragraphs: tap any setting label to inspect its description,
 *   exact `omp` key, and editor in a focused sheet.
 */
function SettingRow({
  setting,
  canManage,
  busy,
  onInlineChange,
  onEdit,
}: {
  setting: OmpSetting;
  canManage: boolean;
  busy: boolean;
  onInlineChange: (change: { value: OmpJson } | { reset: true }) => void;
  onEdit: () => void;
}) {
  const { key, value, source, schema } = setting;
  const editable = canManage && source !== "project";
  const modified = source === "global";

  // Read-only or project-overridden row: single static Row.
  if (!editable) {
    return (
      <Row
        testId={`omp-setting-${key}`}
        title={schema.label}
        subtitle={source === "project" ? "Set by this project" : undefined}
        trailing={
          <span className={cn("tabular-nums", source !== "default" && "font-medium text-foreground")}>
            {formatSettingSummary(setting)}
          </span>
        }
      />
    );
  }

  // Boolean switch: left label opens description sheet; right switch toggles inline.
  if (schema.type === "boolean") {
    return (
      <div
        data-slot="row"
        data-testid={`omp-setting-${key}`}
        aria-disabled={busy || undefined}
        className={cn("flex min-h-[48px] w-full min-w-0 items-center pl-4", busy && "opacity-50")}
      >
        <div
          data-slot="row-body"
          className="flex min-h-[48px] min-w-0 flex-1 items-center border-border-subtle"
        >
          <button
            type="button"
            onClick={onEdit}
            className="pressable flex min-h-[48px] min-w-0 flex-1 items-center py-2.5 pr-3 text-left outline-none [-webkit-tap-highlight-color:transparent] focus-visible:text-foreground"
          >
            <span className="truncate text-ui text-foreground">{schema.label}</span>
          </button>
          <span className={cn("flex shrink-0 items-center", modified ? "pr-1.5" : "pr-3.5")}>
            <Switch
              checked={value === true}
              disabled={busy}
              aria-label={schema.label}
              onCheckedChange={(checked) => onInlineChange({ value: checked })}
            />
          </span>
          {modified ? (
            <InlineResetButton
              label={schema.label}
              settingKey={key}
              disabled={busy}
              onReset={() => onInlineChange({ reset: true })}
            />
          ) : null}
        </div>
      </div>
    );
  }

  // Enum selector: floating DropdownMenu + quiet inline revert when customised.
  if (schema.type === "enum" && schema.enum?.length) {
    const current = typeof value === "string" ? value : "";
    const display = current ? formatEnumLabel(key, current) : "Choose";
    return (
      <div
        data-slot="row"
        aria-disabled={busy || undefined}
        className={cn("flex min-h-[48px] w-full min-w-0 items-center pl-4", busy && "opacity-50")}
      >
        <div
          data-slot="row-body"
          className="flex min-h-[48px] min-w-0 flex-1 items-center border-border-subtle"
        >
          <DropdownMenu>
            <DropdownMenuTrigger
              disabled={busy}
              render={
                <button
                  type="button"
                  data-testid={`omp-setting-${key}`}
                  disabled={busy}
                  className={cn(
                    "pressable flex min-h-[48px] min-w-0 flex-1 items-center justify-between gap-3 py-2.5 text-left outline-none [-webkit-tap-highlight-color:transparent] focus-visible:bg-surface-2",
                    modified ? "pr-2" : "pr-3.5",
                  )}
                >
                  <span className="min-w-0 truncate text-ui text-foreground">{schema.label}</span>
                  <span className="inline-flex max-w-[48%] shrink-0 items-center gap-1 text-ui">
                    <span
                      className={cn(
                        "truncate",
                        modified ? "font-medium text-foreground" : "text-muted-foreground",
                      )}
                      data-slot="choice-value"
                      data-choice={current}
                    >
                      {display}
                    </span>
                    <ChevronsUpDownIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" />
                  </span>
                </button>
              }
            />
            <DropdownMenuContent align="end" sideOffset={6} className="min-w-52">
              {schema.enum.map((opt) => (
                <DropdownMenuChoice
                  key={opt}
                  data-testid={`omp-option-${key}-${opt}`}
                  data-value={opt}
                  title={formatEnumLabel(key, opt)}
                  selected={opt === current}
                  disabled={busy}
                  onClick={() => {
                    if (opt !== current) onInlineChange({ value: opt });
                  }}
                />
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {modified ? (
            <InlineResetButton
              label={schema.label}
              settingKey={key}
              disabled={busy}
              onReset={() => onInlineChange({ reset: true })}
            />
          ) : null}
        </div>
      </div>
    );
  }

  // Number / string / string[] / record: opens focused edit sheet + quiet inline revert.
  return (
    <div
      data-slot="row"
      aria-disabled={busy || undefined}
      className={cn("flex min-h-[48px] w-full min-w-0 items-center pl-4", busy && "opacity-50")}
    >
      <div
        data-slot="row-body"
        className="flex min-h-[48px] min-w-0 flex-1 items-center border-border-subtle"
      >
        <button
          type="button"
          data-testid={`omp-setting-${key}`}
          disabled={busy}
          onClick={onEdit}
          className={cn(
            "pressable flex min-h-[48px] min-w-0 flex-1 items-center justify-between gap-3 py-2.5 text-left outline-none [-webkit-tap-highlight-color:transparent] focus-visible:bg-surface-2",
            modified ? "pr-2" : "pr-3.5",
          )}
        >
          <span className="min-w-0 truncate text-ui text-foreground">{schema.label}</span>
          <span className="inline-flex max-w-[48%] shrink-0 items-center gap-1 text-ui tabular-nums">
            <span
              className={cn(
                "truncate",
                modified ? "font-medium text-foreground" : "text-muted-foreground",
              )}
            >
              {formatSettingSummary(setting)}
            </span>
            <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-tertiary" />
          </span>
        </button>
        {modified ? (
          <InlineResetButton
            label={schema.label}
            settingKey={key}
            disabled={busy}
            onReset={() => onInlineChange({ reset: true })}
          />
        ) : null}
      </div>
    </div>
  );
}

function SettingEditSheet({
  setting,
  canManage,
  onSave,
  onClose,
}: {
  setting: OmpSetting;
  canManage: boolean;
  onSave: (change: { value: OmpJson } | { reset: true }) => Promise<OmpSetting>;
  onClose: () => void;
}) {
  const id = useId();
  const { key, value, source, schema } = setting;
  const [draft, setDraft] = useState(() => draftText(setting));
  const [patterns, setPatterns] = useState<string[]>(() => (Array.isArray(value) ? value.map(String) : []));
  const [newPattern, setNewPattern] = useState("");
  const [pending, setPending] = useState<"save" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isBoolean = schema.type === "boolean";
  const isList = schema.type === "string[]";
  const numeric = schema.type === "number";
  const effectiveDraft = isList ? patterns.join("\n") : draft;
  const dirty = effectiveDraft !== draftText(setting);

  const rangeHint = useMemo(() => {
    if (!numeric) return null;
    const parts: string[] = [];
    if (schema.min !== undefined) parts.push(`Min ${schema.min}`);
    if (schema.max !== undefined) parts.push(`Max ${schema.max}`);
    if (parts.length === 0) return null;
    return schema.unit ? `${parts.join(" · ")} ${schema.unit}` : parts.join(" · ");
  }, [numeric, schema.min, schema.max, schema.unit]);

  async function submit(change: { value: OmpJson } | { reset: true }) {
    if (pending) return;
    setPending("reset" in change ? "reset" : "save");
    setError(null);
    try {
      await onSave(change);
      onClose();
    } catch (cause: unknown) {
      setError(humanizeDaemonError(cause));
    } finally {
      setPending(null);
    }
  }

  function handleSave() {
    const raw = isList
      ? [...patterns, ...(newPattern.trim() ? [newPattern.trim()] : [])].join("\n")
      : draft;
    const parsed = parseDraft(raw, schema);
    if ("error" in parsed) {
      setError(parsed.error);
      return;
    }
    void submit(parsed);
  }

  function addPattern() {
    const trimmed = newPattern.trim();
    if (!trimmed) return;
    if (!patterns.includes(trimmed)) setPatterns((prev) => [...prev, trimmed]);
    setNewPattern("");
    setError(null);
  }

  return (
    <BottomSheet
      open
      onOpenChange={(open) => { if (!open && !pending) onClose(); }}
      title={schema.label}
      description={key}
      testId="omp-setting-sheet"
      headerActions={
        canManage && source === "global" ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            data-testid="omp-setting-reset"
            aria-label="Reset to default"
            title="Reset to default"
            disabled={pending !== null}
            onClick={() => void submit({ reset: true })}
            className="size-[44px] text-muted-foreground hover:text-foreground"
          >
            <RotateCcwIcon aria-hidden className="size-4.5" strokeWidth={1.6} />
          </Button>
        ) : undefined
      }
      footer={
        isBoolean ? undefined : (
          <SheetFooter>
            <Button
              type="button"
              variant="primary"
              data-testid="omp-setting-save"
              disabled={pending !== null || (!dirty && !(isList && newPattern.trim()))}
              onClick={handleSave}
            >
              {pending === "save" ? "Saving…" : "Save"}
            </Button>
          </SheetFooter>
        )
      }
    >
      <div className="flex flex-col gap-3.5" aria-busy={pending !== null}>
        {schema.description ? (
          <p className="text-ui text-muted-foreground">{schema.description}</p>
        ) : null}
        {error ? <Notice tone="danger" testId="omp-setting-error">{error}</Notice> : null}

        {isBoolean ? (
          <RowGroup inset="sheet">
            <Row
              title="Enabled"
              trailing={
                <Switch
                  checked={value === true}
                  disabled={!canManage || pending !== null}
                  aria-label={schema.label}
                  onCheckedChange={(checked) => void submit({ value: checked })}
                />
              }
            />
          </RowGroup>
        ) : isList ? (
          <>
            <RowGroup inset="sheet" testId="omp-pattern-chips">
              {patterns.length > 0 ? (
                patterns.map((item) => (
                  <Row
                    key={item}
                    title={<span className="font-mono text-ui">{item}</span>}
                    trailing={
                      <button
                        type="button"
                        aria-label={`Remove ${item}`}
                        disabled={pending !== null}
                        onClick={() => setPatterns((prev) => prev.filter((p) => p !== item))}
                        className="relative flex size-7 items-center justify-center rounded-full bg-surface-3/80 text-muted-foreground transition-colors after:absolute after:-inset-2 after:content-[''] hover:bg-surface-3 hover:text-foreground active:scale-[0.92] disabled:opacity-45"
                      >
                        <XIcon className="size-3.5" aria-hidden />
                      </button>
                    }
                  />
                ))
              ) : (
                <Row title={<span className="text-muted-foreground">{key === "enabledModels" ? "All models" : "None"}</span>} />
              )}
            </RowGroup>
            <form
              className="flex items-center gap-2 rounded-full border border-border-subtle bg-surface-2 py-1.5 pl-4 pr-1.5 transition-colors focus-within:border-control"
              onSubmit={(event) => {
                event.preventDefault();
                addPattern();
              }}
            >
              <input
                id={id}
                type="text"
                aria-label={`Add ${schema.label.toLowerCase()}`}
                placeholder={key === "enabledModels" ? "anthropic/*" : "Add…"}
                value={newPattern}
                spellCheck={false}
                autoCapitalize="none"
                disabled={pending !== null}
                onChange={(event) => setNewPattern(event.currentTarget.value)}
                className="min-h-8 min-w-0 flex-1 bg-transparent font-mono text-body text-foreground placeholder:font-sans placeholder:text-tertiary outline-none"
              />
              <button
                type="submit"
                aria-label="Add"
                disabled={!newPattern.trim() || pending !== null}
                className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground text-background transition-[transform,opacity,background-color] active:scale-[0.92] disabled:bg-surface-3 disabled:text-tertiary"
              >
                <PlusIcon className="size-4" strokeWidth={2.2} aria-hidden />
              </button>
            </form>
          </>
        ) : schema.type === "record" ? (
          <RowGroup inset="sheet">
            <div className="p-3">
              <Textarea
                id={id}
                aria-label={schema.label}
                rows={4}
                spellCheck={false}
                value={draft}
                disabled={pending !== null}
                onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }}
                className="resize-none rounded-lg border-transparent bg-transparent font-mono text-code"
              />
            </div>
          </RowGroup>
        ) : (
          <div className="flex flex-col gap-1.5">
            <form
              className="flex items-center gap-2 rounded-full border border-border-subtle bg-surface-2 px-4 py-1.5 transition-colors focus-within:border-control"
              onSubmit={(event) => {
                event.preventDefault();
                handleSave();
              }}
            >
              <Input
                id={id}
                aria-label={schema.label}
                type={numeric ? "number" : "text"}
                inputMode={numeric ? "decimal" : "text"}
                min={schema.min}
                max={schema.max}
                step={numeric ? "any" : undefined}
                placeholder="—"
                value={draft}
                disabled={pending !== null}
                autoFocus
                onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }}
                className="h-9 min-w-0 flex-1 border-0 bg-transparent px-0 shadow-none focus-visible:ring-0"
              />
              {schema.unit ? (
                <span className="shrink-0 text-meta text-muted-foreground">{schema.unit}</span>
              ) : null}
            </form>
            {rangeHint ? (
              <p className="px-2 text-meta text-tertiary tabular-nums">{rangeHint}</p>
            ) : null}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
