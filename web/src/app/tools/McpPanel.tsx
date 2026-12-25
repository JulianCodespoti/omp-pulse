import { ActivityIcon, GlobeIcon, PlugIcon, RefreshCwIcon, SquareTerminalIcon } from "lucide-react";
import { useCallback, useState } from "react";

import { Chip, type ChipTone } from "@/app/ui/Chip";
import { EmptyState } from "@/app/ui/EmptyState";
import { Notice } from "@/app/ui/Notice";
import { Row, RowGroup } from "@/app/ui/Row";
import { SheetLoading } from "@/app/ui/Sheet";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { readPairingToken } from "@/platform/browser-storage";
import { listOmpMcp, writeOmpMcp, type OmpMcpServer, type OmpMcpWrite } from "@/runtime/omp-admin";
import { DaemonApi, isOwnershipError } from "@/runtime/rpc-client";
import { OpsFeedback } from "./ops/OpsFeedback";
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
      <Notice tone="warning" title="Change these on your computer">
        This chat is open there.
      </Notice>
    );
  }

  const feedbackName = operation.kind === "idle" ? undefined : operation.request.name;
  const feedbackHasRow = state.kind === "ready" && state.value.some((server) => server.name === feedbackName);
  const feedback = operation.kind === "pending" ? (
    <OpsFeedback tone="info" inRow={feedbackHasRow} title={feedbackHasRow ? undefined : feedbackName}>{ACTION_PROGRESS[operation.request.action]}</OpsFeedback>
  ) : operation.kind === "failed" ? (
    <OpsFeedback tone="danger" inRow={feedbackHasRow} title={`Couldn’t do that${feedbackName ? ` for ${feedbackName}` : ""}`}>{opsErrorText(operation.error)}</OpsFeedback>
  ) : operation.kind === "done" ? (
    <div role="status">
      {operation.reply.output ? (
        <pre
          tabIndex={0}
          aria-label="MCP command output"
          className={cn(
            "max-h-56 overflow-auto whitespace-pre-wrap font-mono text-code text-muted-foreground [overflow-wrap:anywhere]",
            // Under its server it already stands on the servers' card.
            !feedbackHasRow && "rounded-xl bg-card px-4 py-3",
          )}
        >
          {operation.reply.output}
        </pre>
      ) : <p className="text-note text-tertiary">Done</p>}
    </div>
  ) : null;

  return (
    <div className="min-w-0 space-y-6">
      {feedbackHasRow ? null : feedback}
      {state.kind === "loading" ? <SheetLoading label="Loading MCP servers…" />
        : state.kind === "failed" ? (
          <Notice tone="danger" title="Couldn’t load MCP servers" action={list.refreshing ? undefined : { label: "Retry", onClick: list.refresh }}>
            {opsErrorText(state.error)}
          </Notice>
        ) : (
          <>
            {state.value.length === 0 ? <EmptyState icon={<PlugIcon />} title="No MCP servers" /> : (
              <RowGroup aria-label="MCP servers">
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
            <RowGroup>
              <Row leading={<RefreshCwIcon aria-hidden />} title="Reload" disabled={pending} onClick={() => void run({ sessionPath, action: "reload" })} />
            </RowGroup>
          </>
        )}
    </div>
  );
}

/** omp says how a server is in its own words; only the plain ones have a colour. */
function statusTone(server: OmpMcpServer): ChipTone | undefined {
  if (!server.enabled) return undefined;
  if (server.error || /fail|error/i.test(server.status)) return "danger";
  if (/^(?:connected|ready|running)$/i.test(server.status)) return "success";
  return /connecting|starting|pending/i.test(server.status) ? "running" : undefined;
}

function ServerRow({ server, locked, run }: { server: OmpMcpServer; locked: boolean; run: (action: ServerAction) => void }) {
  const status = /^(?:enabled|disabled)$/i.test(server.status) ? undefined : server.status;
  const tone = statusTone(server);
  const details = [
    server.transport,
    server.toolCount === undefined ? undefined : `${server.toolCount} ${server.toolCount === 1 ? "tool" : "tools"}`,
    server.scope,
  ].filter(Boolean).join(" · ");
  const Icon = /http|sse/i.test(server.transport ?? "") ? GlobeIcon : server.transport === "stdio" ? SquareTerminalIcon : PlugIcon;
  return (
    <div role="group" aria-label={`${server.name} actions`}>
      <Row
        leading={<Icon aria-hidden />}
        title={
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate">{server.name}</span>
            {/* A neutral chip is the grey of a sheet's card. */}
            {status ? <Chip tone={tone} className={tone ? undefined : "bg-surface-3"}>{status}</Chip> : null}
          </span>
        }
        subtitle={details || undefined}
        trailing={<Switch checked={server.enabled} disabled={locked} aria-label={server.name} onCheckedChange={(on) => run(on ? "enable" : "disable")} />}
      />
      {server.error ? <p className="px-4 pb-3 text-note text-danger [overflow-wrap:anywhere]">{server.error}</p> : null}
      {server.enabled ? (
        <div className="flex flex-wrap gap-3 px-4 pb-3">
          <Button type="button" size="sm" aria-label={`Test ${server.name}`} disabled={locked} onClick={() => run("test")}>
            <ActivityIcon aria-hidden />
            Test
          </Button>
          <Button type="button" size="sm" aria-label={`Reconnect ${server.name}`} disabled={locked} onClick={() => run("reauth")}>
            <RefreshCwIcon aria-hidden />
            Reconnect
          </Button>
        </div>
      ) : null}
    </div>
  );
}
