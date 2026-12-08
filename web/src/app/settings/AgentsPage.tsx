import { BotIcon, SparklesIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import { fetchOmpAgentsConditional, type OmpAgent, type OmpRole, type OmpScope } from "../../runtime/omp-admin";
import { peekResource, resourceKeys, useCachedResource, type ResourceDevice } from "../../runtime/resource-cache";
import { DaemonApi } from "../../runtime/rpc-client";
import { EffortGaugeIcon } from "../composer/EffortGaugeSlider";
import { ScreenActivityContext } from "../nav/screen-activity";
import { shortModel } from "../session-format";
import { thinkingButtonLabel } from "../sessions/thinking-levels";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { ProviderLogo } from "../ui/ProviderLogo";
import { Row, RowGroup, RowSkeleton, RowTile } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { ChoiceChip } from "../ui/SelectRow";
import { AgentEditor, type AgentSettingTarget } from "./agents/AgentEditor";

const DEFINITION_SOURCE: Record<OmpAgent["source"], string> = {
  bundled: "Bundled",
  user: "User",
  project: "Project",
  plugin: "Plugin",
};

const EFFORT_RATIO: Record<string, number> = {
  off: 0,
  minimal: 0.18,
  low: 0.34,
  medium: 0.56,
  high: 0.78,
  xhigh: 0.9,
  max: 1,
  auto: 0.5,
};

type Tab = "agents" | "roles";
type Settings = { agents: OmpAgent[]; roles: OmpRole[] };
type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; data: Settings };
type Access =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; role: "admin" | "control" | "read" | null };

function splitSelector(selector: string | undefined): { provider: string; modelId: string } | null {
  if (!selector || selector.startsWith("@")) return null;
  const first = selector.split(",")[0]?.trim() ?? "";
  const slash = first.indexOf("/");
  if (slash <= 0) return null;
  return { provider: first.slice(0, slash), modelId: first.slice(slash + 1) };
}

function formatSelectorShort(selector: string): string {
  const parts = splitSelector(selector);
  return parts ? shortModel(parts.modelId) : selector;
}

function resolveAgentDisplay(agent: OmpAgent, roleModels: ReadonlyMap<string, string | undefined>): {
  modelText: string;
  resolved: { provider: string; modelId: string } | null;
  thinking: string | null;
  custom: boolean;
} {
  const selector = agent.override?.model ?? agent.definitionModel;
  const thinking = agent.override?.thinking ?? agent.definitionThinking ?? null;
  const custom = Boolean(agent.override?.model || agent.override?.thinking);
  if (!selector || (!agent.override?.model && selector === "@default")) {
    return { modelText: "Parent’s model", resolved: null, thinking, custom };
  }
  if (selector.startsWith("@")) {
    const assigned = roleModels.get(selector.slice(1));
    const resolved = splitSelector(assigned);
    const modelText = assigned && assigned !== selector ? `${selector} · ${formatSelectorShort(assigned)}` : selector;
    return { modelText, resolved, thinking, custom };
  }
  return {
    modelText: formatSelectorShort(selector),
    resolved: splitSelector(selector),
    thinking,
    custom,
  };
}

/** Agent defaults and role assignments on the paired omp host. Pass cwd to enable the project scope. */
export function AgentsPage({ cwd }: { cwd?: string }) {
  const active = useContext(ScreenActivityContext);
  const token = readPairingToken();
  const api = useMemo(() => new DaemonApi(token), [token]);
  const [tab, setTab] = useState<Tab>("agents");
  const [requestedScope, setScope] = useState<OmpScope>("global");
  const [access, setAccess] = useState<Access>(() => {
    const cached = peekResource<ResourceDevice>(token, resourceKeys.device())?.data;
    return cached?.role ? { state: "ready", role: cached.role } : { state: "loading" };
  });
  const [accessAttempt, retryAccess] = useState(0);
  const [saving, setSaving] = useState(false);
  const scope = cwd ? requestedScope : "global";
  const projectPath = scope === "project" ? cwd : undefined;

  useEffect(() => {
    if (!active) return;
    let current = true;
    void api.deviceRole().then(
      (role) => { if (current) setAccess({ state: "ready", role }); },
      (error: unknown) => { if (current) setAccess({ state: "error", message: humanizeDaemonError(error) }); },
    );
    return () => { current = false; };
  }, [api, active, accessAttempt]);

  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="agents-page">
      <div className="flex items-center gap-2">
        <Segmented
          aria-label="Agents or roles"
          testId="agents-tabs"
          className="min-w-0 flex-1"
          value={tab}
          options={[
            { value: "agents", label: "Agents" },
            { value: "roles", label: "Roles" },
          ]}
          onChange={setTab}
        />
        {cwd ? (
          <ChoiceChip
            ariaLabel="Settings scope"
            testId="agents-scope"
            optionTestIdPrefix="agents-scope"
            align="end"
            value={scope}
            disabled={saving}
            options={[
              { value: "global", label: "All projects" },
              { value: "project", label: "This project" },
            ]}
            onChange={setScope}
          />
        ) : null}
      </div>
      <AgentSettings
        key={projectPath ?? "global"}
        tab={tab}
        api={api}
        access={access}
        target={{ scope, cwd: projectPath }}
        onBusyChange={setSaving}
        onRetryAccess={() => { setAccess({ state: "loading" }); retryAccess((n) => n + 1); }}
      />
    </div>
  );
}

function AgentSettings({ tab, api, access, target, onBusyChange, onRetryAccess }: {
  tab: Tab;
  api: DaemonApi;
  access: Access;
  target: { scope: OmpScope; cwd: string | undefined };
  onBusyChange: (busy: boolean) => void;
  onRetryAccess: () => void;
}) {
  const { cwd, scope } = target;
  const token = readPairingToken();
  const [editing, setEditing] = useState<AgentSettingTarget | null>(null);
  const role = access.state === "ready" ? access.role : null;
  const canManage = role === "admin";
  const canRead = canManage || role === "control";
  const fetcher = useCallback(
    (signal: AbortSignal, etag?: string) => fetchOmpAgentsConditional(api, cwd, signal, etag),
    [api, cwd],
  );
  const { data: cached, error: rawError, reload } = useCachedResource<{ ok: true; agents: OmpAgent[]; roles: OmpRole[] }>(
    token,
    resourceKeys.ompAgents(cwd),
    fetcher,
    { enabled: canRead, persist: !cwd, staleMs: 0 },
  );
  const load: Load =
    cached !== undefined
      ? { state: "ready", data: { agents: cached.agents, roles: cached.roles } }
      : rawError !== undefined
        ? { state: "error", message: humanizeDaemonError(rawError) }
        : { state: "loading" };

  const data = canRead && load.state === "ready" ? load.data : undefined;
  const roleModels = useMemo(() => new Map(data?.roles.map((item) => [item.role, item.model])), [data]);
  const canEdit = (item: OmpAgent | OmpRole) => canManage && (scope === "global" || item.projectScope);

  return (
    <>
      {access.state === "ready" && !canManage ? (
        <p className="px-1 text-meta text-muted-foreground" data-testid="agents-read-only">
          Only an admin device can change agents and model roles.
        </p>
      ) : null}
      {access.state === "error" ? (
        <Notice tone="danger" action={{ label: "Try again", onClick: onRetryAccess }}>{access.message}</Notice>
      ) : access.state === "loading" || (canRead && load.state === "loading") ? (
        <RowGroup inset aria-label="Loading agents and model roles" aria-busy="true">
          <RowSkeleton leading="tile" subtitle />
          <RowSkeleton leading="tile" subtitle />
          <RowSkeleton leading="tile" subtitle />
        </RowGroup>
      ) : !canRead ? (
        <Notice tone="info">A Control or Admin device is needed to view this computer’s agents and model roles.</Notice>
      ) : load.state === "error" ? (
        <Notice tone="danger" action={{ label: "Try again", onClick: reload }}>{load.message}</Notice>
      ) : null}

      {data && tab === "agents" ? (
        <RowGroup
          inset
          footer={canManage && scope === "project" && data.agents.some((agent) => !canEdit(agent))
            ? "Agent settings apply across all projects. Switch scope to All projects to edit them."
            : undefined}
        >
          {data.agents.length === 0 ? <Row title="No agents found" /> : data.agents.map((agent) => {
            const info = resolveAgentDisplay(agent, roleModels);
            const editable = canEdit(agent);
            return (
              <Row
                key={agent.name}
                testId={`agent-setting-${agent.name}`}
                leadingSize="sm-tile"
                leading={
                  <RowTile tone="page" className={agent.disabled ? "opacity-50" : undefined}>
                    {info.resolved ? (
                      <ProviderLogo model={info.resolved.modelId} provider={info.resolved.provider} className="size-4.5" />
                    ) : (
                      <BotIcon aria-hidden className="size-4 text-muted-foreground" />
                    )}
                  </RowTile>
                }
                title={
                  <span className="inline-flex max-w-full items-center gap-1.5">
                    <span className={agent.disabled ? "truncate font-medium text-muted-foreground" : "truncate font-medium"}>
                      {agent.name}
                    </span>
                    {agent.source !== "bundled" ? (
                      <span className="shrink-0 rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                        {DEFINITION_SOURCE[agent.source]}
                      </span>
                    ) : null}
                    {agent.disabled ? (
                      <span className="shrink-0 rounded-full bg-warning-tint px-2 py-0.5 text-[11px] font-medium text-warning">
                        Off
                      </span>
                    ) : null}
                  </span>
                }
                subtitle={
                  <span className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="truncate">{info.modelText}</span>
                    {info.thinking ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-muted-foreground">
                        <EffortGaugeIcon ratio={EFFORT_RATIO[info.thinking] ?? 0.5} size={13} />
                        <span>{thinkingButtonLabel(info.thinking)}</span>
                      </span>
                    ) : null}
                    {info.custom ? (
                      <span
                        aria-label="Custom"
                        title="Custom"
                        className="size-1.5 shrink-0 rounded-full bg-primary"
                      />
                    ) : null}
                  </span>
                }
                chevron={editable}
                onClick={editable ? () => setEditing({ kind: "agent", agent }) : undefined}
              />
            );
          })}
        </RowGroup>
      ) : null}

      {data && tab === "roles" ? (
        <RowGroup inset>
          {data.roles.length === 0 ? <Row title="No roles found" /> : data.roles.map((item) => {
            const resolved = splitSelector(item.model);
            const editable = canEdit(item);
            return (
              <Row
                key={item.role}
                testId={`role-setting-${item.role}`}
                leadingSize="sm-tile"
                leading={
                  <RowTile tone="page">
                    {resolved ? (
                      <ProviderLogo model={resolved.modelId} provider={resolved.provider} className="size-4.5" />
                    ) : (
                      <SparklesIcon aria-hidden className="size-4 text-muted-foreground" />
                    )}
                  </RowTile>
                }
                title={
                  <span className="inline-flex max-w-full items-baseline gap-1.5">
                    <span className="truncate font-medium">{item.label}</span>
                    <span className="shrink-0 font-mono text-code text-tertiary">@{item.role}</span>
                  </span>
                }
                subtitle={
                  <span className="inline-flex max-w-full items-center gap-2">
                    <span className="truncate">{item.model ? formatSelectorShort(item.model) : "Automatic"}</span>
                    {item.source === "project" ? <span className="shrink-0 text-primary-text">This project</span> : null}
                  </span>
                }
                chevron={editable}
                onClick={editable ? () => setEditing({ kind: "role", role: item }) : undefined}
              />
            );
          })}
        </RowGroup>
      ) : null}

      {canManage && editing ? (
        <AgentEditor
          api={api}
          target={target}
          editing={editing}
          onBusyChange={onBusyChange}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); reload(); }}
        />
      ) : null}
    </>
  );
}
