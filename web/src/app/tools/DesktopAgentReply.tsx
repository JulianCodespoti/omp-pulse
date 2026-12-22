import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { JSX, ReactNode } from "react";
import { Composer } from "@/app/composer/Composer";
import { getDraftNamespace } from "@/app/composer/use-draft";
import { Notice } from "@/app/ui/Notice";
import { readPairingToken } from "@/platform/browser-storage";
import { DaemonApi, type DesktopAgentFollowUpTarget } from "@/runtime/rpc-client";
import { humanizeDaemonError } from "@/app/ui/OwnedBySession";
import { errorRecoveryAction } from "@/app/ui/error-recovery";
import { ErrorNotice } from "@/app/ui/ErrorNotice";
import type { AgentRunReadout } from "./AgentConversation";

type Phase = "checking" | "ready" | "unavailable" | "handoff";

// Availability answers "can it take a reply?", never "did it get my last
// reply?". Keep that distinction even if the sheet closes during delivery.
// The guard contains no message text. Its identity fences a late response.
type Delivery = { state: "sending" | "uncertain" };
const deliveries = new Map<string, Delivery>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
function updateDelivery(key: string, next?: Delivery): void {
  if (next) deliveries.set(key, next);
  else deliveries.delete(key);
  for (const listener of listeners) listener();
}
if (typeof window !== "undefined") window.addEventListener("app:drafts-cleared", event => {
  const prefix = `${(event as CustomEvent<string>).detail}:`;
  for (const key of deliveries.keys()) if (key.startsWith(prefix)) updateDelivery(key);
});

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
export function DesktopAgentReply({ sessionPath, target, name, isCurrent, onBackToAgents, readout, above }: {
  sessionPath: string;
  target: DesktopAgentFollowUpTarget;
  name: string;
  isCurrent: () => boolean;
  onBackToAgents?: () => void;
  readout: AgentRunReadout | null;
  /** Content the caller puts over the field (the composer's `above` slot), or over the reason when no field shows. */
  above?: ReactNode;
}): JSX.Element | null {
  const credential = readPairingToken();
  const [phase, setPhase] = useState<Phase>("checking");
  const [reason, setReason] = useState<string | null>(null);
  // A refusal after the user wrote something keeps the composer (and their draft) up.
  const [attempted, setAttempted] = useState(false);
  const operation = useRef<object | null>(null);
  const alive = useRef(false);
  const currentGuard = useRef(isCurrent);
  currentGuard.current = isCurrent;
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    const request = new AbortController();
    operation.current = null;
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
    // One draft per agent creation on this connection, never the main chat's
    // slot. An id alone is reused by a later agent, and a draft written for the
    // earlier one must not reach it. A JSON tuple keeps a free-form id from
    // blurring into the fields beside it.
    draftKey: `${sessionPath}#agent:${JSON.stringify([target.expectedConnectionId, target.expectedCreatedAt, target.agentId])}`,
    model: readout?.modelId ?? null,
    level: readout?.reasoning ? readout.reasoning : null,
    placeholder: `Message ${name}`,
  }), [sessionPath, target.expectedConnectionId, target.expectedCreatedAt, target.agentId, readout?.modelId, readout?.reasoning, name]);
  const key = `${getDraftNamespace()}:${agent.draftKey}`;
  const snapshot = () => deliveries.get(key);
  const delivery = useSyncExternalStore(subscribe, snapshot, snapshot);

  async function send(text: string): Promise<void> {
    const stale = (): boolean => !alive.current || !currentGuard.current() || readPairingToken() !== credential;
    if (phase !== "ready" && phase !== "handoff") throw new Error("This agent can’t take a reply right now.");
    if (deliveries.has(key) || stale()) throw new Error("The agent changed. Open it again and try again.");
    const ticket: Delivery = { state: "sending" };
    updateDelivery(key, ticket);
    operation.current = ticket;
    setAttempted(true);
    setReason(null);
    try {
      await new DaemonApi(credential).sendDesktopAgentFollowUp(sessionPath, target, text);
      if (deliveries.get(key) !== ticket) throw new Error("The connection changed during delivery.");
      updateDelivery(key);
      if (operation.current === ticket && !stale()) setPhase("handoff");
    } catch (error: unknown) {
      const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
      const refused = typeof status === "number" && status >= 400 && status < 500 && status !== 408;
      if (deliveries.get(key) === ticket) updateDelivery(key, refused ? undefined : { state: "uncertain" });
      if (refused && operation.current === ticket && !stale()) {
        setPhase("unavailable");
        setReason(humanizeDaemonError(error));
      }
      throw error;
    }
  }

  // Never answerable and nothing written: no composer, just the reason (or nothing for a plain stop).
  if (phase === "unavailable" && !attempted && !delivery) {
    return (
      <div data-testid="desktop-agent-reply" className="flex flex-col gap-2">
        {above}
        <ErrorNotice
          message={reason ?? "Direct reply is unavailable for this connection."}
          action={errorRecoveryAction(reason) ?? (onBackToAgents ? { label: "Back to agents", onClick: onBackToAgents } : undefined)}
        />
      </div>
    );
  }

  const blocked = phase === "unavailable" ? reason ?? "Direct reply is unavailable for this connection."
    : phase === "checking" ? "Checking direct reply availability…"
      : null;

  return (
    <div data-testid="desktop-agent-reply">
      {delivery?.state === "uncertain" ? (
        <Notice tone="warning" className="mx-3 mb-2" testId="agent-reply-uncertain"
          action={{
            label: "I've checked the desktop", onClick: () => {
              if (deliveries.get(key) === delivery) updateDelivery(key);
            }
          }}>
          Delivery is unconfirmed. Check the desktop before sending this reply again.
        </Notice>
      ) : null}
      {!delivery && phase === "handoff" ? (
        <p role="status" className="px-4 pb-1 text-meta text-muted-foreground">Handed to the desktop connection.</p>
      ) : null}
      <Composer
        agent={agent}
        sessionPath={sessionPath}
        busy={false}
        sendAllowed={!delivery && (phase === "ready" || phase === "handoff")}
        sendBlockedReason={blocked}
        contextPercent={readout?.percent ?? null}
        above={above}
        onSend={(text, _images, _path, _onSaved) => send(text)}
        onStop={NOOP}
      />
    </div>
  );
}
