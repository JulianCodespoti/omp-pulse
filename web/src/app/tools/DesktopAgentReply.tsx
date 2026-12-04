import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import { Composer } from "@/app/composer/Composer";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi, type DesktopAgentFollowUpTarget } from "@/runtime/rpc-client";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { ErrorNotice } from "@/app/ui/ErrorNotice";
import type { AgentRunReadout } from "./AgentConversation";

type Phase = "checking" | "ready" | "unavailable" | "sending" | "handoff" | "uncertain";

const NOOP = (): void => undefined;

/**
 * The reply box for one captured native desktop agent. It is the main chat's
 * own composer (mic, context ring, model chip, plus menu) addressed to the
 * agent: the model and context are a read-only readout, photos and commands
 * are off, and the draft is the agent's, not the main chat's.
 *
 * INVARIANT: a refused or unconfirmed delivery throws out of `onSend`, so the
 * composer keeps the draft. Returning normally is what clears it.
 */
export function DesktopAgentReply({ sessionPath, target, name, isCurrent, onBackToAgents, readout }: {
  sessionPath: string;
  target: DesktopAgentFollowUpTarget;
  name: string;
  isCurrent: () => boolean;
  onBackToAgents?: () => void;
  readout: AgentRunReadout | null;
}): JSX.Element | null {
  const credential = readPairingToken();
  const [phase, setPhase] = useState<Phase>("checking");
  const [reason, setReason] = useState<string | null>(null);
  // A refusal after the user wrote something keeps the composer (and their draft) up.
  const [attempted, setAttempted] = useState(false);
  const sending = useRef(false);
  const operation = useRef<object | null>(null);
  const alive = useRef(false);
  const currentGuard = useRef(isCurrent);
  currentGuard.current = isCurrent;
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const request = new AbortController();
    operation.current = null;
    sending.current = false;
    setPhase("checking");
    setReason(null);
    setAttempted(false);
    void new DaemonApi(credential).getDesktopAgentFollowUp(sessionPath, target, request.signal).then(result => {
      if (request.signal.aborted || !alive.current || !currentGuard.current() || readPairingToken() !== credential) return;
      setPhase(result.available ? "ready" : "unavailable");
      setReason(result.reason ?? null);
    }, error => {
      if (request.signal.aborted || !alive.current || !currentGuard.current() || readPairingToken() !== credential) return;
      setPhase("unavailable");
      setReason(humanizeDaemonError(error));
    });
    return () => request.abort();
  }, [credential, sessionPath, target]);

  const agent = useMemo(() => ({
    // One draft per agent on this connection, never the main chat's slot.
    draftKey: `${sessionPath}#agent:${target.expectedConnectionId}:${target.agentId}`,
    model: readout?.modelId ?? null,
    level: readout?.reasoning ? readout.reasoning : null,
    placeholder: `Message ${name}`,
  }), [sessionPath, target.expectedConnectionId, target.agentId, readout?.modelId, readout?.reasoning, name]);

  async function send(text: string): Promise<void> {
    const stale = (): boolean => !alive.current || !currentGuard.current() || readPairingToken() !== credential;
    if (phase !== "ready" && phase !== "handoff") throw new Error("This agent can’t take a reply right now.");
    if (sending.current || stale()) throw new Error("The agent changed. Open it again and try again.");
    sending.current = true; // React state cannot fence two taps in one turn.
    const ticket = {};
    operation.current = ticket;
    setAttempted(true);
    setPhase("sending");
    setReason(null);
    try {
      await new DaemonApi(credential).sendDesktopAgentFollowUp(sessionPath, target, text);
      if (operation.current === ticket && !stale()) setPhase("handoff");
    } catch (error: unknown) {
      if (operation.current === ticket && !stale()) {
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
        const refused = typeof status === "number" && status < 500;
        setPhase(refused ? "unavailable" : "uncertain");
        setReason(humanizeDaemonError(error));
      }
      throw error;
    } finally {
      if (operation.current === ticket) sending.current = false;
    }
  }

  // Never answerable and nothing written: no composer, just the reason (or nothing for a plain stop).
  if (phase === "unavailable" && !attempted) {
    return (
      <div data-testid="desktop-agent-reply">
        <ErrorNotice
          message={reason ?? "Direct reply is unavailable for this connection."}
          action={errorRecoveryAction(reason) ?? (onBackToAgents ? { label: "Back to agents", onClick: onBackToAgents } : undefined)}
        />
      </div>
    );
  }

  const blocked = phase === "uncertain"
    ? `Delivery is unconfirmed. Your follow-up is kept; check the desktop before sending again.${reason ? ` ${reason}` : ""}`
    : phase === "unavailable" ? reason ?? "Direct reply is unavailable for this connection."
    : phase === "checking" ? "Checking direct reply availability…"
    : null;

  return (
    <div data-testid="desktop-agent-reply">
      {phase === "handoff" ? (
        <p role="status" className="px-4 pb-1 text-meta text-muted-foreground">Handed to the desktop connection.</p>
      ) : null}
      <Composer
        agent={agent}
        sessionPath={sessionPath}
        busy={false}
        sendAllowed={phase === "ready" || phase === "handoff"}
        sendBlockedReason={blocked}
        contextPercent={readout?.percent ?? null}
        onSend={(text, _images, _path, _onSaved) => send(text)}
        onStop={NOOP}
      />
    </div>
  );
}
