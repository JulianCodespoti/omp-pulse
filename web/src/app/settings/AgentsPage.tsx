import { BotIcon, BrainIcon, SparklesIcon } from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import { fetchOmpAgentsConditional, type OmpAgent, type OmpRole, type OmpScope } from "../../runtime/omp-admin";
import { peekResource, resourceKeys, useCachedResource, type ResourceDevice } from "../../runtime/resource-cache";
import { DaemonApi } from "../../runtime/rpc-client";
import { ScreenActivityContext } from "../nav/screen-activity";
import { shortModel } from "../session-format";
import { thinkingButtonLabel } from "../sessions/thinking-levels";
import { Chip } from "../ui/Chip";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { ProviderLogo } from "../ui/ProviderLogo";
import { Row, RowGroup, RowSkeleton } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { ChoiceChip } from "../ui/SelectRow";
import { AgentEditor, type AgentSettingTarget } from "./agents/AgentEditor";

const DEFINITION_SOURCE: Record<OmpAgent["source"], string> = {
  bundled: "Bundled",
  user: "User",
  project: "Project",
  plugin: "Plugin",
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
        <p className="px-4 text-note text-tertiary" data-testid="agents-read-only">
          Only an admin device can change these.
        </p>
      ) : null}
      {access.state === "error" ? (
        <Notice tone="danger" action={{ label: "Retry", onClick: onRetryAccess }}>{access.message}</Notice>
      ) : access.state === "loading" || (canRead && load.state === "loading") ? (
        <RowGroup aria-label="Loading agents and model roles" aria-busy="true">
          <RowSkeleton leading subtitle />
          <RowSkeleton leading subtitle />
          <RowSkeleton leading subtitle />
        </RowGroup>
      ) : !canRead ? (
        <Notice tone="info">Only a Control or Admin device can see these.</Notice>
      ) : load.state === "error" ? (
        <Notice tone="danger" action={{ label: "Retry", onClick: reload }}>{load.message}</Notice>
      ) : null}

      {data && tab === "agents" ? (
        <RowGroup
          footer={canManage && scope === "project" && data.agents.some((agent) => !canEdit(agent))
            ? "Change these under All projects."
            : undefined}
        >
          {data.agents.length === 0 ? <Row title="No agents found" /> : data.agents.map((agent) => {
            const info = resolveAgentDisplay(agent, roleModels);
            const editable = canEdit(agent);
            return (
              <Row
                key={agent.name}
                testId={`agent-setting-${agent.name}`}
                className={agent.disabled ? "opacity-60" : undefined}
                leading={info.resolved ? <ProviderLogo model={info.resolved.modelId} provider={info.resolved.provider} className="size-[22px]" /> : <BotIcon />}
                title={
                  <span className="inline-flex max-w-full items-center gap-2">
                    <span className="truncate">{agent.name}</span>
                    {agent.source === "bundled" ? null : <Chip>{DEFINITION_SOURCE[agent.source]}</Chip>}
                    {agent.disabled ? <Chip>Off</Chip> : null}
                  </span>
                }
                subtitle={info.modelText}
                trailing={info.custom || info.thinking ? (
                  <>
                    {info.custom ? <span role="img" aria-label="Custom" title="Custom" className="mr-1 size-1.5 shrink-0 rounded-full bg-primary-text" /> : null}
                    {info.thinking ? <Chip leading={<BrainIcon aria-hidden />}>{thinkingButtonLabel(info.thinking)}</Chip> : null}
                  </>
                ) : undefined}
                chevron={editable}
                onClick={editable ? () => setEditing({ kind: "agent", agent }) : undefined}
              />
            );
          })}
        </RowGroup>
      ) : null}

      {data && tab === "roles" ? (
        <RowGroup>
          {data.roles.length === 0 ? <Row title="No roles found" /> : data.roles.map((item) => {
            const resolved = splitSelector(item.model);
            const editable = canEdit(item);
            return (
              <Row
                key={item.role}
                testId={`role-setting-${item.role}`}
                leading={resolved ? <ProviderLogo model={resolved.modelId} provider={resolved.provider} className="size-[22px]" /> : <SparklesIcon />}
                title={
                  <span className="inline-flex max-w-full items-center gap-2">
                    <span className="truncate">{item.label}</span>
                    {item.source === "project" ? <Chip>This project</Chip> : null}
                  </span>
                }
                trailing={<span className="truncate">{item.model ? formatSelectorShort(item.model) : "Automatic"}</span>}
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
