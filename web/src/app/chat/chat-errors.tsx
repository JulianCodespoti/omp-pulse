/**
 * What the chat says at its top when something is wrong: the error the daemon reported, or a spending cap. Also decides whether
 * the agent's process is gone, which the rest of the screen asks.
 */
import { useEffect, useMemo, useState } from "react";

import type { LinkIndicator } from "../../runtime/link-indicator";
import { errorRecoveryAction } from "../ui/error-recovery";
import { Notice } from "../ui/Notice";
import { daemonErrorCause, humanizeDaemonError } from "../ui/OwnedBySession";
import { HANDOFF_CHILD_EXIT } from "./laptop-handoff";
import type { OpenChat } from "./open-chat";
import type { PendingSends } from "./pending-sends";

// The daemon names a dead agent process "agent process <why>" (exited, open
// failure, terminated…). That is the one signal the child is gone, whatever
// the turn state still says.
const CHILD_DIED = "agent process ";

export function useChatErrors(
  { controller, messages, sessionPath, error }: OpenChat,
  outbox: PendingSends["outbox"],
  openingOnLaptop: boolean,
  link: LinkIndicator,
  openSpending: () => void,
  openModelPicker: () => void,
) {
  const capFailure = useMemo(() => {
    const latestReceipt = outbox.findLast((entry) => entry.sessionPath === sessionPath);
    if (latestReceipt?.receipt?.code === "cost_cap") {
      return { key: latestReceipt.id, text: humanizeDaemonError({ code: "cost_cap", error: latestReceipt.receipt.error }) };
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role === "user") break;
      if (message.role === "assistant") {
        const reason = message.errorMessage;
        if (reason && daemonErrorCause(reason) === "cost-cap") return { key: message.id, text: humanizeDaemonError(reason) };
        break;
      }
    }
    return null;
  }, [messages, outbox, sessionPath]);
  const [dismissedCap, setDismissedCap] = useState<string | null>(null);
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  useEffect(() => {
    if (error === null) setDismissedError(null);
  }, [error]);
  // Older daemons report the deliberate retirement as an error. Suppress only
  // that notice, only during the originating visit; a real child crash still shows.
  const handoffNotice = openingOnLaptop && error === HANDOFF_CHILD_EXIT;
  // A dead child outranks whatever turn state was last reported: no footer
  // or strip may go on saying the agent is working.
  const childDied = !handoffNotice && error !== null && (error.startsWith(CHILD_DIED) || error.includes(`(${CHILD_DIED}terminated)`));
  // While the link is known down, a timeout or "can't reach" error is the
  // connection pill's to say; the red notice repeated it beside it.
  const linkDown = link.kind !== "ok";
  const visibleError = error && dismissedError !== error && !handoffNotice && !(linkDown && daemonErrorCause(error) === "connection") ? error : null;
  // The banner is where a REFUSED SEND lands (the store carries the daemon's
  // receipt text), so it goes through the same humanizer as the toasts: the raw
  // refusal names a pid and a command line, and the half worth reading is the
  // reason automatic sharing failed, not the boilerplate that says "open it on
  // your computer" to someone who just did.
  const visibleErrorText = visibleError ? humanizeDaemonError(visibleError) : null;
  const notices = (
    <>
      {capFailure && capFailure.key !== dismissedCap ? (
        <div className="pointer-events-auto w-full rounded-xl shadow-[var(--shadow-float)]">
          <Notice tone="warning" testId="chat-cost-cap" action={{ label: "Spending caps", onClick: openSpending }}
            onDismiss={() => setDismissedCap(capFailure.key)}>{capFailure.text}</Notice>
        </div>
      ) : null}
      {visibleErrorText && !(capFailure && daemonErrorCause(visibleError) === "cost-cap") ? (
        <div className="pointer-events-auto w-full rounded-xl shadow-[var(--shadow-float)] motion-safe:animate-[fade-in_var(--dur-slow)_var(--ease-smooth)]">
          <Notice
            tone="danger"
            testId="chat-error"
            // Setup and access failures need their exact destination, not a
            // history reload that cannot repair credentials or select a model.
            action={daemonErrorCause(visibleError) === "cost-cap" ? { label: "Spending caps", onClick: openSpending } : errorRecoveryAction(visibleError, openModelPicker) ?? {
              label: "Reload",
              onClick: () => {
                setDismissedError(visibleError);
                void controller.reloadHistory();
              },
            }}
            onDismiss={() => setDismissedError(visibleError)}
          >
            {visibleErrorText}
          </Notice>
        </div>
      ) : null}
    </>
  );
  return { capFailure, childDied, notices };
}
