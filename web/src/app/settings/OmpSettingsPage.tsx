import { useCallback, useId, useMemo, useRef, useState } from "react";
import { ChevronsUpDownIcon, Minimize2Icon, PlusIcon, RotateCcwIcon, SlidersHorizontalIcon, UsersRoundIcon, XIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuChoice, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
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
import { IconAction } from "../ui/IconAction";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { ProviderLogo } from "../ui/ProviderLogo";
import { Row, RowGroup } from "../ui/Row";
import { SearchField } from "../ui/SearchField";
import { BottomSheet, SheetFooter } from "../ui/Sheet";
import { OmpReadOnly, OmpSettingsState, useCachedOmpSettingsData, type OmpSettingsPageProps } from "./omp-settings-data";
import { settingIcon } from "./setting-icons";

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
  { id: "appearance", label: "Terminal" },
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
    <div ref={topRef} className="flex min-w-0 flex-col gap-6" data-testid="omp-settings-page">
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
            placeholder="Search"
            ariaLabel="Search omp settings"
            testId="omp-settings-search"
          />
        ) : null}
        {compactRows.map(({ title, rows, includesCompaction }) => (
          <RowGroup key={title} title={title}>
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
                leading={<Minimize2Icon />}
                title="Compaction"
                chevron
                onClick={onCompaction}
                testId="omp-settings-compaction"
              />
            ) : null}
          </RowGroup>
        ))}
        {otherRows.length > 0 ? (
          <RowGroup title="More">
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
      <div className="sticky top-0 z-10 -mx-4 -mt-2 flex flex-col gap-1.5 bg-background/95 pt-2 backdrop-blur-md">
        <div className="px-4">
          <SearchField
            value={query}
            onChange={onQueryChange}
            placeholder="Search"
            ariaLabel="Search omp settings"
            testId="omp-settings-search"
          />
        </div>

        {!searching ? (
          <div className="relative">
            <div
              role="tablist"
              aria-label="omp setting sections"
              data-testid="omp-settings-tabs"
              className="no-scrollbar flex items-center gap-1 overflow-x-auto py-1 pl-4 pr-8"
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
            title="No results"
          />
        ) : (
          <div className="flex min-w-0 flex-col gap-6" data-testid="omp-settings-search-results">
            {searchMatches.length > MAX_SEARCH_RESULTS ? (
              <p className="px-4 text-note text-tertiary tabular-nums">First {MAX_SEARCH_RESULTS} of {searchMatches.length}</p>
            ) : null}
            {TABS.map((tab) => {
              const items = searchMatches.slice(0, MAX_SEARCH_RESULTS).filter((item) => inferTab(item) === tab.id);
              if (items.length === 0) return null;
              return (
                <RowGroup key={tab.id} title={tab.label}>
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
        <div className="flex min-w-0 flex-col gap-6" data-testid="omp-settings-section-modified">
          {TABS.map((tab) => {
            const items = modifiedSettings.filter((item) => inferTab(item) === tab.id);
            if (items.length === 0) return null;
            return (
              <RowGroup key={tab.id} title={tab.label}>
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
        <div className="flex min-w-0 flex-col gap-6" data-testid={`omp-settings-section-${currentTabMeta.id}`}>
          {currentTabMeta.id === "context" ? (
            <RowGroup>
              <Row
                leading={<Minimize2Icon />}
                title="Compaction"
                chevron
                onClick={onCompaction}
                testId="omp-settings-compaction"
              />
            </RowGroup>
          ) : null}

          {currentTabMeta.id === "model" && onAgents ? (
            <RowGroup>
              <Row
                leading={<UsersRoundIcon />}
                title="Agents & model roles"
                chevron
                onClick={onAgents}
                testId="omp-settings-agents"
              />
            </RowGroup>
          ) : null}

          {groupBySection(byTab.get(currentTabMeta.id) ?? []).map(({ title, items }) => (
            <RowGroup key={title} title={title}>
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
        "relative inline-flex h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-3.5 text-ui outline-none transition-colors after:absolute after:inset-x-0 after:-inset-y-1 after:content-[''] [-webkit-tap-highlight-color:transparent] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "bg-card font-medium text-foreground" : "text-muted-foreground active:text-foreground",
      )}
    >
      <span>{label}</span>
      {count !== undefined ? (
        <span
          className="text-meta tabular-nums text-tertiary"
        >
          {count}
        </span>
      ) : null}
    </button>
  );
}

/**
 * One setting on one line. The label and value open what changes it, where its
 * undo is too; a value that is not the default stands in the foreground. What a
 * setting does is in its sheet, not on the page.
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
  const modified = source === "global";
  const testId = `omp-setting-${key}`;
  const leading = settingIcon(key, inferTab(setting));
  const shown = (text: string) => <span className={cn("truncate", source !== "default" && "text-foreground")}>{text}</span>;

  if (!canManage || source === "project") {
    return (
      <Row
        testId={testId}
        leading={leading}
        title={schema.label}
        subtitle={source === "project" ? "Set by this project" : undefined}
        trailing={shown(formatSettingSummary(setting))}
      />
    );
  }

  if (schema.type === "boolean") {
    return (
      <Row
        testId={testId}
        leading={leading}
        title={schema.label}
        onClick={onEdit}
        disabled={busy}
        actions={<Switch checked={value === true} disabled={busy} aria-label={schema.label} onCheckedChange={(checked) => onInlineChange({ value: checked })} />}
      />
    );
  }

  if (schema.type === "enum" && schema.enum?.length) {
    const current = typeof value === "string" ? value : "";
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={busy}
          render={
            <Row
              testId={testId}
              leading={leading}
              title={schema.label}
              trailing={
                <>
                  <span data-slot="choice-value" data-choice={current} className="min-w-0 truncate">{shown(current ? formatEnumLabel(key, current) : "Choose")}</span>
                  <ChevronsUpDownIcon aria-hidden className="size-4 shrink-0" strokeWidth={1.75} />
                </>
              }
              // The trigger opens the menu; this makes the row a button.
              onClick={() => { }}
            />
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
          {modified ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem data-testid={`omp-setting-reset-${key}`} disabled={busy} onClick={() => onInlineChange({ reset: true })}>
                <RotateCcwIcon aria-hidden />
                Reset to default
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return <Row testId={testId} leading={leading} title={schema.label} chevron disabled={busy} onClick={onEdit} trailing={shown(formatSettingSummary(setting))} />;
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
    if (schema.min) parts.push(`Min ${schema.min}`);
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
          <IconAction Icon={RotateCcwIcon} label="Reset to default" data-testid="omp-setting-reset" disabled={pending !== null} onClick={() => void submit({ reset: true })} />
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
              {pending === "save" ? "Saving" : "Save"}
            </Button>
          </SheetFooter>
        )
      }
    >
      <div className="flex flex-col gap-4" aria-busy={pending !== null}>
        {schema.description ? (
          <p className="text-ui text-muted-foreground">{schema.description}</p>
        ) : null}
        {error ? <Notice tone="danger" testId="omp-setting-error">{error}</Notice> : null}

        {isBoolean ? (
          <RowGroup>
            <Row
              leading={settingIcon(key, inferTab(setting))}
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
            <RowGroup testId="omp-pattern-chips">
              {patterns.length > 0 ? (
                patterns.map((item) => (
                  <Row
                    key={item}
                    leading={key === "enabledModels" ? <ProviderLogo model={item} className="size-[22px]" /> : settingIcon(key, inferTab(setting))}
                    title={item}
                    trailing={
                      <IconAction Icon={XIcon} label={`Remove ${item}`} disabled={pending !== null} onClick={() => setPatterns((prev) => prev.filter((p) => p !== item))} />
                    }
                  />
                ))
              ) : (
                <Row leading={settingIcon(key, inferTab(setting))} title={<span className="text-tertiary">{key === "enabledModels" ? "All models" : "None"}</span>} />
              )}
            </RowGroup>
            <form
              className="flex items-center rounded-full border border-transparent bg-card pr-2 transition-colors focus-within:border-foreground/25"
              onSubmit={(event) => {
                event.preventDefault();
                addPattern();
              }}
            >
              <Input
                id={id}
                aria-label={`Add ${schema.label.toLowerCase()}`}
                placeholder={key === "enabledModels" ? "anthropic/*" : "Add"}
                value={newPattern}
                spellCheck={false}
                autoCapitalize="none"
                disabled={pending !== null}
                onChange={(event) => setNewPattern(event.currentTarget.value)}
                className="flex-1 bg-transparent focus-visible:border-transparent"
              />
              <IconAction type="submit" Icon={PlusIcon} label="Add" tone="accent" disabled={!newPattern.trim() || pending !== null} />
            </form>
          </>
        ) : schema.type === "record" ? (
          <Textarea
            id={id}
            aria-label={schema.label}
            rows={4}
            spellCheck={false}
            value={draft}
            disabled={pending !== null}
            onChange={(event) => { setDraft(event.currentTarget.value); setError(null); }}
            className="resize-none font-mono text-code"
          />
        ) : (
          <div className="flex flex-col gap-2">
            <form
              className="flex items-center rounded-full border border-transparent bg-card transition-colors focus-within:border-foreground/25"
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
                className="min-w-0 flex-1 bg-transparent focus-visible:border-transparent"
              />
              {schema.unit ? (
                <span className="shrink-0 pr-4 text-row text-tertiary">{schema.unit}</span>
              ) : null}
            </form>
            {rangeHint ? (
              <p className="px-4 text-note text-tertiary tabular-nums">{rangeHint}</p>
            ) : null}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
