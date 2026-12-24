/** Where the open chat runs: opening it on the computer, closing it there, and which of the two the header offers. */
import { useCallback, useEffect, useMemo, useState } from "react";

import { readPairingToken } from "../../platform/browser-storage";
import { isPhoneMode } from "../../platform/local-mode";
import { DaemonApi } from "../../runtime/rpc-client";
import { CloseOnLaptopDialog } from "../CloseOnLaptopDialog";
import { showErrorToast, showToast } from "../Notices";
import { isOnLaptop, laptopOpenedText, LAPTOP_OPEN_QUEUED, projectLabel, sessionTitle } from "../session-format";
import type { LaptopOpenAttempt, OpenChat } from "./open-chat";

export const HANDOFF_CHILD_EXIT = "agent process terminated (session adopted by a terminal)";

export type LaptopHandoff = ReturnType<typeof useLaptopHandoff>;

export function useLaptopHandoff({ controller, store, sessionPath, summary, ownerKind, captureVisit, laptopOpenRequest }: OpenChat) {
  const [laptopOpenAttempt, setLaptopOpenAttempt] = useState<LaptopOpenAttempt | null>(null);
  const openingOnLaptop = laptopOpenAttempt?.current() === true;
  const [closeOnLaptopOpen, setCloseOnLaptopOpen] = useState(false);
  const [closedOnLaptop, setClosedOnLaptop] = useState<string | null>(null);
  // The session listing can still describe the old owner after a successful move.
  const [movedToLaptop, setMovedToLaptop] = useState<string | null>(null);
  const reportedOnLaptop = ownerKind === undefined
    ? summary !== null && isOnLaptop(summary)
    : ownerKind === "bridge" || ownerKind === "foreign";
  const onLaptop = sessionPath !== null && closedOnLaptop !== sessionPath &&
    (reportedOnLaptop || movedToLaptop === sessionPath);
  useEffect(() => {
    if (movedToLaptop === sessionPath && reportedOnLaptop) setMovedToLaptop(null);
  }, [sessionPath, movedToLaptop, reportedOnLaptop]);
  useEffect(() => {
    if (closedOnLaptop === sessionPath && (summary || ownerKind) && !reportedOnLaptop) setClosedOnLaptop(null);
  }, [sessionPath, summary, ownerKind, closedOnLaptop, reportedOnLaptop]);

  const openOnLaptop = useCallback(async () => {
    if (!sessionPath || store.getState().sessionPath !== sessionPath || laptopOpenRequest.current?.current()) return;
    laptopOpenRequest.current?.poll.abort();
    const current = captureVisit();
    const request = { poll: new AbortController(), current };
    laptopOpenRequest.current = request;
    setLaptopOpenAttempt(request);
    try {
      const opened = await new DaemonApi(readPairingToken()).openOnLaptop(sessionPath, {
        signal: request.poll.signal,
        onQueued: () => { if (current()) showToast(LAPTOP_OPEN_QUEUED); },
      });
      if (!current()) return;
      if (store.getState().error === HANDOFF_CHILD_EXIT) store.getState().setError(null);
      showToast(laptopOpenedText(opened), "success");
      setClosedOnLaptop(null);
      setMovedToLaptop(sessionPath);
      void controller.loadSessions().catch(() => undefined);
    } catch (e: unknown) {
      if (current()) showErrorToast(e);
    } finally {
      if (laptopOpenRequest.current === request) {
        laptopOpenRequest.current = null;
        setLaptopOpenAttempt(null);
      }
    }
  }, [sessionPath, store, controller, captureVisit]);
  const handleOpenOnComputer = useMemo(
    () => (sessionPath && !isPhoneMode() ? () => { void openOnLaptop(); } : undefined),
    [sessionPath, openOnLaptop],
  );
  const handleCloseOnComputer = useMemo(
    () => (onLaptop ? () => setCloseOnLaptopOpen(true) : undefined),
    [onLaptop],
  );
  const dialog = sessionPath ? (
  <CloseOnLaptopDialog
    open={closeOnLaptopOpen}
    onOpenChange={setCloseOnLaptopOpen}
    sessionPath={sessionPath}
    title={summary ? sessionTitle(summary) : "Conversation"}
    project={summary ? projectLabel(summary) : null}
    onClosed={() => {
      setClosedOnLaptop(sessionPath);
      setMovedToLaptop(null);
      void controller.loadSessions().catch(() => undefined);
      void controller.reloadHistory("changed");
    }}
  />
  ) : null;
  return { opening: openingOnLaptop, open: handleOpenOnComputer, close: handleCloseOnComputer, dialog };
}
