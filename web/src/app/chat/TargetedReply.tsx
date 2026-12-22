import { useEffect, useState, type ReactNode } from "react";
import { desktopAgentsFromSnapshot } from "@/domain/desktop-agents";
import { readPairingToken } from "@/platform/browser-storage";
import { selectSessionAuthority, type OmpStore, type OmpStoreApi } from "@/runtime/omp-store";
import { DaemonApi, type DesktopAgentFollowUpTarget } from "@/runtime/rpc-client";
import { useStoreValue } from "../store-hooks";
import { DesktopAgentReply } from "../tools/DesktopAgentReply";
import { humanizeDaemonError } from "../ui/OwnedBySession";
import type { ComposerSubagentTarget } from "./ActiveAgentsPill";

function containsAgent(rows: unknown, agent: ComposerSubagentTarget): boolean {
  return desktopAgentsFromSnapshot(rows).some(row => row.id === agent.id && row.createdAt === agent.createdAt &&
    row.hasSessionFile !== false && (row.status === "running" || row.status === "idle" || row.status === "parked"));
}

/** The registry event has no connection id. Bind it once on selection, then
 * use exactly the same preflight, delivery and draft as the Agents tab. */
export function TargetedReply({ store, sessionPath, agent, above }: {
  store: OmpStoreApi;
  sessionPath: string;
  agent: ComposerSubagentTarget;
  above: ReactNode;
}) {
  const [binding] = useState(() => selectSessionAuthority(store.getState(), sessionPath));
  const [token] = useState(readPairingToken);
  const [target, setTarget] = useState<DesktopAgentFollowUpTarget | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const currentOwner = (state: OmpStore) => {
    const owner = selectSessionAuthority(state, sessionPath);
    return state.sessionPath === sessionPath && !state.authRejected && state.connection === "open" &&
      owner?.owner.kind === "bridge" && owner.connection === "connected" && owner.confidence === "confirmed" &&
      owner.bindingEpoch === binding?.bindingEpoch && owner.daemonInstanceId === binding.daemonInstanceId;
  };
  const present = useStoreValue(store, currentOwner);
  const roster = useStoreValue(store, state => state.liveAgents);
  const isCurrent = () => {
    const state = store.getState();
    return currentOwner(state) && containsAgent(state.liveAgents, agent) && token === readPairingToken();
  };
  const changed = "This agent or its connection changed. Close the reply and select the agent again.";
  const available = present && containsAgent(roster, agent);
  useEffect(() => {
    if (!available || !binding) {
      setFailure(changed);
      return;
    }
    const request = new AbortController();
    void new DaemonApi(token).getDesktopAgentRoster(sessionPath, request.signal).then(result => {
      if (request.signal.aborted) return;
      if (!result.ok || !result.connectionId || !containsAgent(result.agents, agent)) {
        setFailure(changed);
        return;
      }
      setTarget({
        agentId: agent.id,
        expectedCreatedAt: agent.createdAt,
        expectedConnectionId: result.connectionId,
        daemonInstanceId: binding.daemonInstanceId,
        bindingEpoch: binding.bindingEpoch,
      });
    }, error => { if (!request.signal.aborted) setFailure(humanizeDaemonError(error)); });
    return () => request.abort();
  }, [available, binding, agent, sessionPath, token]);

  if (!available || failure || !target) {
    return <>{above}<p role="status" className="px-4 pb-3 text-meta text-muted-foreground">{failure ?? (available ? "Checking the desktop connection…" : changed)}</p></>;
  }
  return <DesktopAgentReply above={above} sessionPath={sessionPath} name={agent.name} target={target} isCurrent={isCurrent} readout={null} />;
}
