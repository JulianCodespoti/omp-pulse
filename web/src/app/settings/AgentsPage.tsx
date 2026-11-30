import { useContext, useEffect, useMemo, useState } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import { listOmpAgents, type OmpAgent, type OmpRole, type OmpScope } from "../../runtime/omp-admin";
import { DaemonApi } from "../../runtime/rpc-client";
import { ScreenActivityContext } from "../nav/screen-activity";
import { thinkingButtonLabel } from "../sessions/thinking-levels";
import { Notice } from "../ui/Notice";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import { Row, RowGroup, RowSkeleton } from "../ui/Row";
import { Segmented } from "../ui/Segmented";
import { AgentEditor, scopeLabel, type AgentSettingTarget } from "./agents/AgentEditor";

const DEFINITION_SOURCE = { bundled: "Bundled", user: "User", project: "Project", plugin: "Plugin" };
type Settings = { agents: OmpAgent[]; roles: OmpRole[] };
type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; data: Settings };
type Access =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; role: "admin" | "control" | "read" | null };

function agentModelLabel(agent: OmpAgent, roleModels: ReadonlyMap<string, string | undefined>): string {
  const selector = agent.override?.model ?? agent.definitionModel;
  // A plain @default on the agent definition inherits the parent's model.
  if (!selector || !agent.override?.model && selector === "@default") return "Parent’s model";
  const assigned = selector.startsWith("@") ? roleModels.get(selector.slice(1)) : undefined;
  return assigned && assigned !== selector ? `${selector} → ${assigned}` : selector;
}

/** Agent defaults and role assignments on the paired omp host. Pass cwd to enable the project scope. */
export function AgentsPage({ cwd }: { cwd?: string }) {
  const active = useContext(ScreenActivityContext);
  const token = readPairingToken();
  const api = useMemo(() => new DaemonApi(token), [token]);
  const [requestedScope, setScope] = useState<OmpScope>("global");
  const [access, setAccess] = useState<Access>({ state: "loading" });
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
      <Segmented
        aria-label="Settings scope"
        testId="agents-scope"
        value={scope}
        options={[
          { value: "global", label: "All projects", disabled: saving },
          { value: "project", label: "This project", disabled: saving || !cwd },
        ]}
        onChange={setScope}
      />
      {!cwd ? <p className="text-meta text-muted-foreground">Open Agents &amp; roles from a conversation to edit its project settings.</p> : null}
      <AgentSettings
        key={projectPath ?? "global"}
        api={api}
        access={access}
        target={{ scope, cwd: projectPath }}
        onBusyChange={setSaving}
        onRetryAccess={() => { setAccess({ state: "loading" }); retryAccess((n) => n + 1); }}
      />
    </div>
  );
}

function AgentSettings({ api, access, target, onBusyChange, onRetryAccess }: {
  api: DaemonApi;
  access: Access;
  target: { scope: OmpScope; cwd: string | undefined };
  onBusyChange: (busy: boolean) => void;
  onRetryAccess: () => void;
}) {
  const { cwd, scope } = target;
  const active = useContext(ScreenActivityContext);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, refresh] = useState(0);
  const [editing, setEditing] = useState<AgentSettingTarget | null>(null);
  const role = access.state === "ready" ? access.role : null;
  const canManage = role === "admin";
  const canRead = canManage || role === "control";

  useEffect(() => {
    if (!active || !canRead) return;
    const request = new AbortController();
    void listOmpAgents(api, cwd, request.signal).then(
      (data) => { if (!request.signal.aborted) setLoad({ state: "ready", data }); },
      (error: unknown) => { if (!request.signal.aborted) setLoad({ state: "error", message: humanizeDaemonError(error) }); },
    );
    return () => request.abort();
  }, [active, api, canRead, cwd, attempt]);

  function reload(): void {
    setLoad({ state: "loading" });
    refresh((n) => n + 1);
  }

  const data = canRead && load.state === "ready" ? load.data : undefined;
  const roleModels = useMemo(() => new Map(data?.roles.map((role) => [role.role, role.model])), [data]);
  const canEdit = (item: OmpAgent | OmpRole) => canManage && (scope === "global" || item.projectScope);
  return (
    <>
      {access.state === "ready" && !canManage ? (
        <p className="text-meta text-muted-foreground" data-testid="agents-read-only">Only an admin device can change agents and model roles.</p>
      ) : null}
      {access.state === "error" ? (
        <Notice tone="danger" action={{ label: "Try again", onClick: onRetryAccess }}>{access.message}</Notice>
      ) : access.state === "loading" || canRead && load.state === "loading" ? (
        <RowGroup inset aria-label="Loading agents and model roles" aria-busy="true"><RowSkeleton subtitle /><RowSkeleton subtitle /></RowGroup>
      ) : !canRead ? (
        <Notice tone="info">A Control or Admin device is needed to view this computer’s agents and model roles.</Notice>
      ) : load.state === "error" ? (
        <Notice tone="danger" action={{ label: "Try again", onClick: reload }}>{load.message}</Notice>
      ) : null}
      {data ? (
        <>
          <RowGroup
            inset
            title="Agents"
            footer={canManage && scope === "project" && data.agents.some((agent) => !canEdit(agent))
              ? "omp saves agent settings for all projects. Switch to All projects to change them."
              : undefined}
          >
            {data.agents.length === 0 ? <Row title="No agents found" /> : data.agents.map((agent) => (
              <Row
                key={agent.name}
                testId={`agent-setting-${agent.name}`}
                title={agent.name}
                className="[&_[data-slot=row-body]>span>span:last-child]:line-clamp-none"
                subtitle={(
                  <>
                    {agent.description ? <span className="block">{agent.description}</span> : null}
                    <span className="block">{agentModelLabel(agent, roleModels)} · {scopeLabel(agent.override?.model ? agent.override.source : "default")}</span>
                    <span className="block">Thinking: {agent.override?.thinking || agent.definitionThinking ? thinkingButtonLabel(agent.override?.thinking ?? agent.definitionThinking ?? "") : "Automatic"} · {scopeLabel(agent.override?.thinking ? agent.override.source : "default")}</span>
                    {agent.disabled || agent.disabledSource ? <span className={agent.disabled ? "block text-warning" : "block"}>{agent.disabled ? "Off" : "On"} · {scopeLabel(agent.disabledSource ?? "default")}</span> : null}
                  </>
                )}
                trailing={<span className="rounded-full bg-surface-2 px-2 py-0.5 text-caption">{DEFINITION_SOURCE[agent.source]}</span>}
                chevron={canEdit(agent)}
                onClick={canEdit(agent) ? () => setEditing({ kind: "agent", agent }) : undefined}
              />
            ))}
          </RowGroup>
          <RowGroup inset title="Roles">
            {data.roles.length === 0 ? <Row title="No roles found" /> : data.roles.map((role) => (
              <Row
                key={role.role}
                testId={`role-setting-${role.role}`}
                title={<>{role.label} <span className="text-meta text-muted-foreground">@{role.role}</span></>}
                subtitle={`${role.model ?? "Automatic"} · ${scopeLabel(role.source)}`}
                chevron={canEdit(role)}
                onClick={canEdit(role) ? () => setEditing({ kind: "role", role }) : undefined}
              />
            ))}
          </RowGroup>
        </>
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
