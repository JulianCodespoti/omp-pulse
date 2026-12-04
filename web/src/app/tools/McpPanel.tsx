import { PlugIcon } from "lucide-react";
import { useCallback, useState } from "react";

import { EmptyState } from "@/app/ui/EmptyState";
import { Notice } from "@/app/ui/Notice";
import { Row, RowGroup } from "@/app/ui/Row";
import { SheetLoading } from "@/app/ui/Sheet";
import { Button } from "@/components/ui/button";
import { readPairingToken } from "@/platform/browser-storage";
import { listOmpMcp, writeOmpMcp, type OmpMcpServer, type OmpMcpWrite } from "@/runtime/omp-admin";
import { DaemonApi, isOwnershipError } from "@/runtime/rpc-client";
import { opsErrorText, useOpsAction, useOpsRead } from "./ops/requests";

const ACTION_PROGRESS: Record<OmpMcpWrite["action"], string> = {
  disable: "Disabling server…",
  enable: "Enabling server…",
  test: "Testing connection…",
  reauth: "Opening sign-in on your computer…",
  reload: "Reloading MCP servers…",
};

type McpPanelProps = { sessionPath: string };
type ServerAction = Exclude<OmpMcpWrite["action"], "reload">;

/** Manage MCP servers through the open chat's omp session. */
export function McpPanel({ sessionPath }: McpPanelProps) {
  return <SessionMcp key={sessionPath} sessionPath={sessionPath} />;
}

function SessionMcp({ sessionPath }: McpPanelProps) {
  const [api] = useState(() => new DaemonApi(readPairingToken()));
  const load = useCallback(async (signal: AbortSignal) => (await listOmpMcp(api, sessionPath, signal)).servers, [api, sessionPath]);
  const list = useOpsRead(load);
  const { state: operation, run } = useOpsAction((request: OmpMcpWrite) => writeOmpMcp(api, request), list.refresh);
  const pending = operation.kind === "pending" || list.refreshing;
  const state = list.state;

  if ((state.kind === "failed" && isOwnershipError(state.error)) || (operation.kind === "failed" && isOwnershipError(operation.error))) {
    return (
      <Notice tone="warning" title="MCP servers are managed on your computer">
        This chat is open in a terminal on your computer. Manage MCP servers there.
      </Notice>
    );
  }

  const feedbackName = operation.kind === "idle" ? undefined : operation.request.name;
  const feedbackHasRow = state.kind === "ready" && state.value.some((server) => server.name === feedbackName);
  const feedback = operation.kind === "pending" ? (
    <Notice tone="info" title={feedbackName}>{ACTION_PROGRESS[operation.request.action]}</Notice>
  ) : operation.kind === "failed" ? (
    <Notice tone="danger" title={`MCP action failed${feedbackName ? `: ${feedbackName}` : ""}`}>{opsErrorText(operation.error)}</Notice>
  ) : operation.kind === "done" ? (
    <div role="status">
      {operation.reply.output ? (
        <pre tabIndex={0} aria-label="MCP command output" className="max-h-56 overflow-auto whitespace-pre-wrap rounded-xl bg-surface-2 p-3 text-meta [overflow-wrap:anywhere]">{operation.reply.output}</pre>
      ) : <p className="text-meta text-muted-foreground">omp didn’t return any output.</p>}
    </div>
  ) : null;

  return (
    <div className="min-w-0 space-y-3">
      {feedbackHasRow ? null : feedback}
      {state.kind === "loading" ? <SheetLoading label="Loading MCP servers…" />
        : state.kind === "failed" ? (
          <Notice tone="danger" title="MCP servers unavailable" action={list.refreshing ? undefined : { label: "Retry", onClick: list.refresh }}>
            {opsErrorText(state.error)}
          </Notice>
        ) : (
          <>
            <div className="flex justify-end">
              <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={() => void run({ sessionPath, action: "reload" })}>Reload</Button>
            </div>
            {state.value.length === 0 ? <EmptyState icon={<PlugIcon />} title="No MCP servers configured" /> : (
              <RowGroup inset="sheet" aria-label="MCP servers">
                {[...state.value]
                  .sort((a, b) => {
                    const rank = (s: OmpMcpServer) => (s.error ? 0 : s.enabled ? 1 : 2);
                    const diff = rank(a) - rank(b);
                    return diff !== 0 ? diff : a.name.localeCompare(b.name);
                  })
                  .map((server) => (
                  <div key={server.name}>
                    <ServerRow server={server} locked={pending} run={(action) => void run({ sessionPath, action, name: server.name })} />
                    {server.name === feedbackName ? <div className="px-4 pb-3">{feedback}</div> : null}
                  </div>
                ))}
              </RowGroup>
            )}
          </>
        )}
    </div>
  );
}

function ServerRow({ server, locked, run }: { server: OmpMcpServer; locked: boolean; run: (action: ServerAction) => void }) {
  const enabled = server.enabled ? "Enabled" : "Disabled";
  const details = [
    enabled,
    server.status.toLowerCase() === enabled.toLowerCase() ? undefined : server.status,
    server.transport,
    server.toolCount === undefined ? undefined : `${server.toolCount} ${server.toolCount === 1 ? "tool" : "tools"}`,
    server.scope,
  ].filter(Boolean).join(" · ");
  return (
    <div>
      <Row title={server.name} subtitle={details} />
      {server.error ? <p className="mb-2 px-4 text-meta text-danger [overflow-wrap:anywhere]">{server.error}</p> : null}
      <div role="group" aria-label={`${server.name} actions`} className="flex flex-wrap items-center gap-x-2 gap-y-2 px-4 pb-3">
        <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => run(server.enabled ? "disable" : "enable")}>
          {server.enabled ? "Disable" : "Enable"}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={locked || !server.enabled} onClick={() => run("test")}>Test</Button>
        <Button type="button" variant="ghost" size="sm" disabled={locked || !server.enabled} onClick={() => run("reauth")}>Reconnect</Button>
      </div>
    </div>
  );
}
